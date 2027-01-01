import { describe, expect, it } from 'vitest'
import { TokenBucketPacer } from './pacer'

describe('TokenBucketPacer', () => {
  it('allows a burst then waits for the refill', async () => {
    let now = 0
    const sleeps: number[] = []
    const pacer = new TokenBucketPacer({
      ratePerSec: 2,
      burst: 2,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
    })

    await pacer.acquire('acc-1')
    await pacer.acquire('acc-1')
    expect(sleeps).toEqual([])

    await pacer.acquire('acc-1')
    // 0 tokens left, rate 2/s → 500ms for the next token.
    expect(sleeps).toEqual([500])
  })

  it('refills over time up to the burst cap', async () => {
    let now = 0
    const sleeps: number[] = []
    const pacer = new TokenBucketPacer({
      ratePerSec: 1,
      burst: 2,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
    })
    await pacer.acquire('acc-1')
    await pacer.acquire('acc-1')
    now += 5_000 // enough for 5 tokens, capped at burst 2
    await pacer.acquire('acc-1')
    await pacer.acquire('acc-1')
    expect(sleeps).toEqual([])
  })

  it('paces each account independently', async () => {
    let now = 0
    const sleeps: number[] = []
    const pacer = new TokenBucketPacer({
      ratePerSec: 1,
      burst: 1,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
    })
    await pacer.acquire('acc-1')
    await pacer.acquire('acc-2')
    expect(sleeps).toEqual([])
    await pacer.acquire('acc-1')
    expect(sleeps).toEqual([1000])
  })
})
