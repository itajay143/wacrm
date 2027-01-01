import { describe, expect, it, vi } from 'vitest'

import {
  Semaphore,
  TimeoutError,
  mapWithConcurrency,
  withTimeout,
} from './concurrency'

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('Semaphore', () => {
  it('bounds concurrent holders and releases queued waiters', async () => {
    const sem = new Semaphore(2)
    let active = 0
    let maxActive = 0
    const releases: Array<() => void> = []
    const tasks = [1, 2, 3, 4].map(() =>
      sem.run(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise<void>((resolve) => releases.push(resolve))
        active -= 1
      })
    )
    await tick()
    expect(maxActive).toBe(2)
    expect(sem.activeCount).toBe(2)
    expect(sem.pendingCount).toBe(2)
    while (releases.length > 0) {
      releases.shift()!()
      await tick()
    }
    await Promise.all(tasks)
    expect(maxActive).toBe(2)
    expect(sem.activeCount).toBe(0)
    expect(sem.pendingCount).toBe(0)
  })

  it('rejects invalid limits', () => {
    expect(() => new Semaphore(0)).toThrow()
  })
})

describe('mapWithConcurrency', () => {
  it('preserves result order while running at most limit tasks at once', async () => {
    let active = 0
    let maxActive = 0
    const started: number[] = []
    const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item)
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, item === 1 ? 15 : 1))
      active -= 1
      return `r${item}`
    })
    expect(results).toEqual(['r1', 'r2', 'r3', 'r4', 'r5'])
    expect(maxActive).toBe(2)
    expect(started.slice(0, 2)).toEqual([1, 2])
  })

  it('handles empty input and clamps the limit to the item count', async () => {
    expect(await mapWithConcurrency([], 3, async () => 1)).toEqual([])
    const results = await mapWithConcurrency(['a', 'b'], 10, async (item) => item)
    expect(results).toEqual(['a', 'b'])
  })
})

describe('withTimeout', () => {
  it('resolves fast promises and rejects slow ones with TimeoutError', async () => {
    await expect(withTimeout(Promise.resolve(5), 50, 'work')).resolves.toBe(5)
    await expect(
      withTimeout(new Promise(() => {}), 5, 'media download')
    ).rejects.toBeInstanceOf(TimeoutError)
    await expect(
      withTimeout(new Promise(() => {}), 5, 'media download')
    ).rejects.toThrow(/media download timed out after 5ms/)
  })

  it('skips the timer when no timeout is configured', async () => {
    const spy = vi.spyOn(globalThis, 'setTimeout')
    await expect(withTimeout(Promise.resolve('ok'), 0)).resolves.toBe('ok')
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
