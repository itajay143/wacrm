import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WorkerAuthStore } from './auth-store'
import type { EventSink } from './event-forwarder'
import { createWorkerRuntime } from './runtime'
import { createFakeSupabase, makeTestConfig, testLogger } from './test-helpers'

const SECRET = 'test-worker-secret-0123456789'
const runtimes: Array<{ stop(): Promise<void> }> = []

afterEach(async () => {
  while (runtimes.length) {
    const runtime = runtimes.pop()
    await runtime?.stop()
  }
})

function fakeAuthStore(): WorkerAuthStore {
  return {
    backend: 'postgres',
    open: vi.fn(async () => {
      throw new Error('not used')
    }),
    has: vi.fn(async () => false),
    clear: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

function fakeSink(): EventSink {
  return {
    enqueue: vi.fn(),
    flush: vi.fn(async () => {}),
    stop: vi.fn(),
  }
}

describe('createWorkerRuntime', () => {
  it('requires a direct sink in embedded mode', () => {
    const db = createFakeSupabase()
    const { logger } = testLogger('runtime-test')
    expect(() =>
      createWorkerRuntime({
        config: makeTestConfig({ embedded: true, appUrl: null }),
        logger,
        supabase: db.client,
        authStore: fakeAuthStore(),
      })
    ).toThrow(/Embedded worker requires a direct event sink/)
  })

  it('requires WHATSAPP_APP_URL for a dedicated worker without a custom sink', () => {
    const db = createFakeSupabase()
    const { logger } = testLogger('runtime-test')
    expect(() =>
      createWorkerRuntime({
        config: makeTestConfig({ embedded: false, appUrl: null }),
        logger,
        supabase: db.client,
        authStore: fakeAuthStore(),
      })
    ).toThrow(/WHATSAPP_APP_URL is required/)
  })

  it('wires runtime services, serves health and stops cleanly', async () => {
    const db = createFakeSupabase()
    const authStore = fakeAuthStore()
    const sink = fakeSink()
    const { logger, lines } = testLogger('runtime-test')
    const runtime = createWorkerRuntime({
      config: makeTestConfig({ port: 0, embedded: true, appUrl: null }),
      logger,
      supabase: db.client,
      authStore,
      eventSink: sink,
    })
    runtimes.push(runtime)
    expect(runtime.events).toBe(sink)
    expect(runtime.authStore).toBe(authStore)

    const resumeSpy = vi.spyOn(runtime.manager, 'resumeAll').mockResolvedValue(0)
    const address = await runtime.start()
    expect(address.host).toBe('127.0.0.1')
    expect(address.port).toBeGreaterThan(0)
    expect(resumeSpy).toHaveBeenCalledTimes(1)

    const res = await fetch(`http://127.0.0.1:${address.port}/health`, {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      ok: true,
      workerId: 'worker-test',
      authStore: 'postgres',
      embedded: true,
      sessions: 0,
      messageCache: {
        memoryHits: 0,
        memoryMisses: 0,
        persistedHits: 0,
        persistedMisses: 0,
        prunedOnWrite: 0,
        cleanupDeleted: 0,
      },
    })

    const startedLine = lines.find((line) => line.includes('worker started'))
    expect(startedLine).toContain('worker-test')
    expect(startedLine).not.toContain(SECRET)

    await runtime.stop()
    await runtime.stop()
    expect(authStore.close).toHaveBeenCalledTimes(1)
    expect(sink.stop).toHaveBeenCalledTimes(1)
    expect(lines.join('\n')).toContain('worker stopped')

    await expect(
      fetch(`http://127.0.0.1:${address.port}/health`, {
        headers: { authorization: `Bearer ${SECRET}` },
      })
    ).rejects.toThrow()
  })

  it('builds a durable HTTP event sink, message cache and periodic sweeps by default', async () => {
    const rpcCalls: string[] = []
    const db = createFakeSupabase({
      rpc: (name) => {
        rpcCalls.push(name)
        if (name === 'claim_whatsapp_inbound_events') return { data: [] }
        return { data: null }
      },
    })
    const { logger } = testLogger('runtime-test')
    const runtime = createWorkerRuntime({
      config: makeTestConfig({
        port: 0,
        embedded: false,
        appUrl: 'http://app.test',
      }),
      logger,
      supabase: db.client,
      authStore: fakeAuthStore(),
    })
    runtimes.push(runtime)
    vi.spyOn(runtime.manager, 'resumeAll').mockResolvedValue(0)
    const address = await runtime.start()
    expect(address.port).toBeGreaterThan(0)
    expect(runtime.events).toBeDefined()
    expect(runtime.messageCache).toBeDefined()
    for (let i = 0; i < 20 && !rpcCalls.includes('cleanup_whatsapp_message_cache'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    expect(rpcCalls).toContain('claim_whatsapp_inbound_events')
    expect(rpcCalls).toContain('cleanup_whatsapp_message_cache')
    for (let i = 0; i < 20; i++) {
      const health = await fetch(`http://127.0.0.1:${address.port}/health`, {
        headers: { authorization: `Bearer ${SECRET}` },
      })
      const body = (await health.json()) as {
        messageCache?: { cleanupDeleted?: number } | null
        pendingReactions?: { sweptAt?: string } | null
      }
      if (body.messageCache && body.pendingReactions) {
        expect(body.messageCache.cleanupDeleted).toBeGreaterThanOrEqual(0)
        expect(typeof body.pendingReactions.sweptAt).toBe('string')
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await runtime.stop()
  })

  it('does not overlap cache cleanup or reaction sweeps when a pass is slow', async () => {
    vi.useFakeTimers()
    let cleanupCalls = 0
    let sweepCalls = 0
    const pendingCleanups: Array<() => void> = []
    const pendingSweeps: Array<() => void> = []
    const db = createFakeSupabase({
      rpc: (name) => {
        if (name === 'cleanup_whatsapp_message_cache') {
          cleanupCalls += 1
          return new Promise((resolve) => {
            pendingCleanups.push(() => resolve({ data: 0 }))
          })
        }
        return { data: null }
      },
    })
    const originalFrom = db.client.from.bind(db.client)
    ;(db.client as unknown as { from: (table: string) => unknown }).from = (
      table: string,
    ) => {
      if (table !== 'whatsapp_pending_reactions') return originalFrom(table)
      sweepCalls += 1
      let release!: () => void
      const wait = new Promise((resolve) => {
        release = () => resolve({ data: [], error: null })
      })
      pendingSweeps.push(() => release())
      const chain = {
        select: () => chain,
        lte: () => chain,
        order: () => chain,
        limit: () => chain,
        then: (resolve: (value: unknown) => unknown) => wait.then(resolve),
      }
      return chain
    }
    const { logger } = testLogger('runtime-test')
    const runtime = createWorkerRuntime({
      config: makeTestConfig({
        port: 0,
        embedded: true,
        appUrl: null,
        messageCacheCleanupIntervalMs: 1000,
        pendingReactionSweepIntervalMs: 1000,
      }),
      logger,
      supabase: db.client,
      authStore: fakeAuthStore(),
      eventSink: fakeSink(),
    })
    runtimes.push(runtime)
    vi.spyOn(runtime.manager, 'resumeAll').mockResolvedValue(0)
    await runtime.start()
    expect(cleanupCalls).toBe(1)
    expect(sweepCalls).toBe(1)

    // Several ticks while both passes are still running: no overlap.
    await vi.advanceTimersByTimeAsync(5000)
    expect(cleanupCalls).toBe(1)
    expect(sweepCalls).toBe(1)

    pendingCleanups[0]()
    pendingSweeps[0]()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(cleanupCalls).toBe(2)
    expect(sweepCalls).toBe(2)

    pendingCleanups[1]?.()
    pendingSweeps[1]?.()
    await runtime.stop()
    vi.useRealTimers()
  })

  it('publishes inbound events through the configured sink', async () => {
    const db = createFakeSupabase()
    const sink = fakeSink()
    const { logger } = testLogger('runtime-test')
    const runtime = createWorkerRuntime({
      config: makeTestConfig({ port: 0, embedded: true, appUrl: null }),
      logger,
      supabase: db.client,
      authStore: fakeAuthStore(),
      eventSink: sink,
    })
    runtimes.push(runtime)
    const publish = (
      runtime.manager as unknown as {
        publishEvents(events: unknown[]): void
      }
    ).publishEvents
    publish([{ kind: 'message' }])
    expect(sink.enqueue).toHaveBeenCalledWith([{ kind: 'message' }])
  })
})
