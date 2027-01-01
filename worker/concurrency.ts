/**
 * Small concurrency/timeout helpers for the worker's inbound path.
 *
 * - `Semaphore` / `mapWithConcurrency` bound parallel media downloads
 *   (2–4 concurrent) while preserving result order.
 * - `withTimeout` keeps a hung download from blocking the inbound chain
 *   forever; the timeout rejects and the caller turns it into the
 *   existing media placeholder.
 */

export class Semaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(readonly max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error('Semaphore max must be a positive integer')
    }
  }

  get activeCount(): number {
    return this.active
  }

  get pendingCount(): number {
    return this.waiters.length
  }

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1
      return
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
  }

  release(): void {
    const next = this.waiters.shift()
    if (next) {
      next()
      return
    }
    if (this.active > 0) this.active -= 1
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await task()
    } finally {
      this.release()
    }
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const max = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners: Promise<void>[] = []
  for (let i = 0; i < max; i++) {
    runners.push(
      (async () => {
        while (true) {
          const index = nextIndex
          nextIndex += 1
          if (index >= items.length) return
          results[index] = await worker(items[index], index)
        }
      })()
    )
  }
  await Promise.all(runners)
  return results
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimeoutError'
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined | null,
  label = 'operation'
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new TimeoutError(`${label} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        if (timer && typeof timer === 'object' && 'unref' in timer) {
          timer.unref()
        }
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
