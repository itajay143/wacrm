import { describe, expect, it, vi } from 'vitest'
import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import {
  createDirectEventSink,
  createHttpEventSink,
} from './event-forwarder'
import { createLogger } from './logger'

function loggerWithSink() {
  const lines: string[] = []
  const logger = createLogger('test', { sink: (l) => lines.push(l), level: 'debug' })
  return { logger, lines }
}

function event(id: string): NormalizedInboundEvent {
  return {
    kind: 'message',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: id,
    timestamp: 1_700_000_000,
    rawType: 'text',
    contentType: 'text',
    identity: { phone: '15551230000', waUserId: null, waParentUserId: null, waUsername: null, name: 'A' },
    contentText: 'hi',
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
  }
}

describe('createHttpEventSink', () => {
  it('POSTs batches to the app with the worker secret', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const { logger } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 'shared-secret',
      logger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })

    sink.enqueue([event('M1'), event('M2')])
    await sink.flush()

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://app:3000/api/internal/whatsapp/events')
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer shared-secret')
    const body = JSON.parse(String(calls[0].init.body))
    expect(body.events.map((e: { providerMessageId: string }) => e.providerMessageId)).toEqual([
      'M1',
      'M2',
    ])
  })

  it('retries with backoff on 5xx then succeeds', async () => {
    const sleeps: number[] = []
    let attempt = 0
    const fetchImpl = vi.fn(async () => {
      attempt += 1
      if (attempt < 3) return new Response('nope', { status: 503 })
      return new Response('{"ok":true}', { status: 200 })
    })
    const { logger, lines } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      maxAttempts: 4,
      baseDelayMs: 100,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    sink.enqueue([event('M1')])
    await sink.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(sleeps).toEqual([100, 200])
    expect(lines.join('\n')).not.toContain('M1')
  })

  it('drops undelivered events after exhausting attempts', async () => {
    const fetchImpl = vi.fn(async () => new Response('down', { status: 500 }))
    const { logger, lines } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      maxAttempts: 2,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })
    sink.enqueue([event('M1')])
    await sink.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(lines.join('\n')).toContain('dropping undelivered events')
  })

  it('retries network failures', async () => {
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      if (calls === 1) throw new Error('ECONNREFUSED')
      return new Response('{"ok":true}', { status: 200 })
    })
    const { logger } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      maxAttempts: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })
    sink.enqueue([event('M1')])
    await sink.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})

describe('createHttpEventSink reliability', () => {
  it('retries only the event indexes the app reports as failed', async () => {
    const bodies: Array<Array<{ providerMessageId: string }>> = []
    let call = 0
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)).events)
      call += 1
      if (call === 1) {
        return new Response(
          JSON.stringify({ ok: true, processed: 2, failed: [{ index: 1 }] }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ ok: true, processed: 1 }), { status: 200 })
    })
    const { logger, lines } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      maxAttempts: 3,
      baseDelayMs: 10,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })
    sink.enqueue([event('M1'), event('M2'), event('M3')])
    await sink.flush()
    expect(bodies.map((batch) => batch.map((e) => e.providerMessageId))).toEqual([
      ['M1', 'M2', 'M3'],
      ['M2'],
    ])
    expect(lines.join('\n')).not.toContain('dead-lettered')
  })

  it('isolates a poison event rejected with 400 and delivers the rest', async () => {
    const delivered: string[] = []
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const events = JSON.parse(String(init?.body)).events as Array<{ providerMessageId: string }>
      if (events.length > 1) {
        return new Response(JSON.stringify({ error: 'batch invalid' }), { status: 400 })
      }
      if (events[0].providerMessageId === 'BAD') {
        return new Response(JSON.stringify({ error: 'events[0]: invalid' }), { status: 400 })
      }
      delivered.push(events[0].providerMessageId)
      return new Response(JSON.stringify({ ok: true, processed: 1 }), { status: 200 })
    })
    const { logger, lines } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      maxAttempts: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })
    sink.enqueue([event('M1'), event('BAD'), event('M3')])
    await sink.flush()
    expect(delivered).toEqual(['M1', 'M3'])
    expect(lines.join('\n')).toContain('dead-lettered')
    expect(lines.join('\n')).not.toContain('M1')
    expect(lines.join('\n')).not.toContain('M3')
  })

  it('flushes queued events during stop before resolving', async () => {
    let release!: () => void
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(new Response('{"ok":true}', { status: 200 }))
        })
    )
    const { logger, lines } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      flushOnStopMs: 500,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })
    sink.enqueue([event('M1')])
    const stopping = sink.stop()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    release()
    await stopping
    expect(lines.join('\n')).not.toContain('stop deadline reached')
  })

  it('bounds stop() with its deadline and reports remaining events', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}))
    const { logger, lines } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      flushOnStopMs: 10,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })
    sink.enqueue([event('M1')])
    await sink.stop()
    expect(lines.join('\n')).toContain('stop deadline reached')
  })

  it('retains events above the soft queue limit instead of dropping the oldest', async () => {
    let release!: () => void
    const bodies: Array<Array<{ providerMessageId: string }>> = []
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)).events)
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return new Response('{"ok":true}', { status: 200 })
    })
    const { logger, lines } = loggerWithSink()
    const sink = createHttpEventSink({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      maxQueueLength: 2,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    })
    sink.enqueue([event('M1'), event('M2'), event('M3')])
    expect(lines.join('\n')).toContain('above soft limit')
    release()
    await sink.flush()
    expect(bodies[0].map((e) => e.providerMessageId)).toEqual(['M1', 'M2', 'M3'])
  })
})

describe('createDirectEventSink stop flush', () => {
  it('waits for in-flight events before resolving stop', async () => {
    let release!: () => void
    const processed: string[] = []
    const { logger } = loggerWithSink()
    const sink = createDirectEventSink({
      logger,
      flushOnStopMs: 500,
      processEvent: async (e) => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        processed.push(e.providerMessageId)
      },
    })
    sink.enqueue([event('M1')])
    let stopped = false
    const stopping = Promise.resolve(sink.stop()).then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(processed).toEqual(['M1'])
  })
})

describe('createDirectEventSink', () => {
  it('processes events in order and swallows handler errors', async () => {
    const processed: string[] = []
    const { logger, lines } = loggerWithSink()
    const sink = createDirectEventSink({
      logger,
      processEvent: async (e) => {
        processed.push(e.providerMessageId)
        if (e.providerMessageId === 'BAD') throw new Error('pipeline failed')
      },
    })
    sink.enqueue([event('M1'), event('BAD'), event('M2')])
    await sink.flush()
    expect(processed).toEqual(['M1', 'BAD', 'M2'])
    expect(lines.join('\n')).toContain('inbound event processing failed')
  })
})
