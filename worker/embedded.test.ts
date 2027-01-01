import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  installEmbeddedWorkerShutdownHooks,
  stopEmbeddedWorker,
  type ShutdownProcess,
} from './embedded'

interface EmbeddedGlobal {
  __wacrmEmbeddedWorker?: { stop(): Promise<void> }
  __wacrmEmbeddedWorkerStarting?: Promise<unknown>
}

const globalStore = globalThis as unknown as EmbeddedGlobal

class FakeProcess implements ShutdownProcess {
  listeners = new Map<'SIGINT' | 'SIGTERM', Array<() => void>>()
  exitCalls: Array<number | undefined> = []

  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): void {
    const list = this.listeners.get(signal) ?? []
    list.push(listener)
    this.listeners.set(signal, list)
  }

  listenerCount(signal: 'SIGINT' | 'SIGTERM'): number {
    return (this.listeners.get(signal) ?? []).length
  }

  exit = (code?: number): void => {
    this.exitCalls.push(code)
  }

  dispatch(signal: 'SIGINT' | 'SIGTERM'): void {
    const list = [...(this.listeners.get(signal) ?? [])]
    this.listeners.set(signal, [])
    for (const listener of list) listener()
  }
}

const tick = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

afterEach(() => {
  delete globalStore.__wacrmEmbeddedWorker
  delete globalStore.__wacrmEmbeddedWorkerStarting
})

describe('stopEmbeddedWorker', () => {
  it('stops the running runtime and clears the global handle', async () => {
    const order: string[] = []
    const runtime = {
      stop: vi.fn(async () => {
        order.push('stop')
      }),
    }
    globalStore.__wacrmEmbeddedWorker = runtime

    await stopEmbeddedWorker()
    await stopEmbeddedWorker()

    expect(runtime.stop).toHaveBeenCalledTimes(1)
    expect(globalStore.__wacrmEmbeddedWorker).toBeUndefined()
    expect(order).toEqual(['stop'])
  })

  it('is a no-op when the worker never started', async () => {
    await expect(stopEmbeddedWorker()).resolves.toBeUndefined()
  })

  it('waits for an in-flight start before stopping', async () => {
    const runtime = { stop: vi.fn(async () => {}) }
    let finishStart!: (value: unknown) => void
    globalStore.__wacrmEmbeddedWorkerStarting = new Promise((resolve) => {
      finishStart = resolve
    })

    const stopping = stopEmbeddedWorker()
    expect(runtime.stop).not.toHaveBeenCalled()
    globalStore.__wacrmEmbeddedWorker = runtime
    finishStart(runtime)
    await stopping
    expect(runtime.stop).toHaveBeenCalledTimes(1)
  })

  it('survives a failed in-flight start', async () => {
    let failStart!: (err: Error) => void
    globalStore.__wacrmEmbeddedWorkerStarting = new Promise((_, reject) => {
      failStart = reject
    })
    const stopping = stopEmbeddedWorker()
    failStart(new Error('missing secret'))
    await expect(stopping).resolves.toBeUndefined()
  })
})

describe('installEmbeddedWorkerShutdownHooks', () => {
  it('stops the worker then exits 143 on SIGTERM when no other handler exists', async () => {
    const order: string[] = []
    globalStore.__wacrmEmbeddedWorker = {
      stop: vi.fn(async () => {
        await Promise.resolve()
        order.push('stopped')
      }),
    }
    const proc = new FakeProcess()
    installEmbeddedWorkerShutdownHooks(proc)

    proc.dispatch('SIGTERM')
    expect(order).toEqual([])
    await tick()

    expect(order).toEqual(['stopped'])
    expect(proc.exitCalls).toEqual([143])
  })

  it('exits 130 on SIGINT', async () => {
    globalStore.__wacrmEmbeddedWorker = { stop: vi.fn(async () => {}) }
    const proc = new FakeProcess()
    installEmbeddedWorkerShutdownHooks(proc)

    proc.dispatch('SIGINT')
    await tick()

    expect(proc.exitCalls).toEqual([130])
  })

  it('defers a framework handler’s process.exit until the worker stopped', async () => {
    const order: string[] = []
    globalStore.__wacrmEmbeddedWorker = {
      stop: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push('worker stopped')
      }),
    }
    const proc = new FakeProcess()
    // Next.js start-server registers its handler before instrumentation runs
    // and calls process.exit(143) once its async cleanup finishes.
    proc.once('SIGTERM', () => {
      order.push('next cleanup')
      void Promise.resolve().then(() => {
        order.push('next exit')
        proc.exit(143)
      })
    })
    installEmbeddedWorkerShutdownHooks(proc)

    proc.dispatch('SIGTERM')
    await tick()
    expect(order).toContain('next exit')
    expect(proc.exitCalls).toEqual([])

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(['next cleanup', 'next exit', 'worker stopped'])
    expect(proc.exitCalls).toEqual([143])
  })

  it('installs only one hook per process', () => {
    const proc = new FakeProcess()
    installEmbeddedWorkerShutdownHooks(proc)
    installEmbeddedWorkerShutdownHooks(proc)
    expect(proc.listenerCount('SIGTERM')).toBe(1)
    expect(proc.listenerCount('SIGINT')).toBe(1)
  })
})
