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

describe('TokenBucketPacer.penalize', () => {
  it('waits out an account cooldown before taking a token', async () => {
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
    pacer.penalize('acc-1', 5_000)
    await pacer.acquire('acc-1')
    // Cooldown 5000ms, then the bucket refilled during the wait.
    expect(sleeps).toEqual([5_000])
  })

  it('scopes cooldowns per account and ignores non-positive durations', async () => {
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
    pacer.penalize('acc-1', 3_000)
    pacer.penalize('acc-2', 0)
    pacer.penalize('acc-2', -50)
    await pacer.acquire('acc-2')
    expect(sleeps).toEqual([])
    await pacer.acquire('acc-1')
    expect(sleeps).toEqual([3_000])
  })

  it('keeps the longer cooldown when penalized twice', async () => {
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
    pacer.penalize('acc-1', 10_000)
    pacer.penalize('acc-1', 2_000)
    await pacer.acquire('acc-1')
    expect(sleeps).toEqual([10_000])
  })
})
