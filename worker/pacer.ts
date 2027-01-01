/**
 * Per-account token-bucket pacer for queued outbound sends.
 *
 * Conservative defaults (1 message/sec, burst 3) keep automated sends
 * human-paced; the worker's outbound queue waits on `acquire(accountId)`
 * before each send. Configurable through WHATSAPP_SEND_RATE_PER_SEC and
 * WHATSAPP_SEND_BURST.
 */

export interface TokenBucketPacerOptions {
  ratePerSec: number
  burst: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

interface Bucket {
  tokens: number
  updatedAtMs: number
}

export class TokenBucketPacer {
  private readonly ratePerSec: number
  private readonly burst: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly buckets = new Map<string, Bucket>()
  private readonly cooldowns = new Map<string, number>()

  constructor(options: TokenBucketPacerOptions) {
    this.ratePerSec = Math.max(0.1, options.ratePerSec)
    this.burst = Math.max(1, options.burst)
    this.now = options.now ?? (() => Date.now())
    this.sleep =
      options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  }

  private refill(key: string): Bucket {
    const nowMs = this.now()
    const existing = this.buckets.get(key)
    if (!existing) {
      const fresh = { tokens: this.burst, updatedAtMs: nowMs }
      this.buckets.set(key, fresh)
      return fresh
    }
    const elapsedSec = Math.max(0, (nowMs - existing.updatedAtMs) / 1000)
    existing.tokens = Math.min(this.burst, existing.tokens + elapsedSec * this.ratePerSec)
    existing.updatedAtMs = nowMs
    return existing
  }

  /**
   * Pause an account for `ms` (rate limits / server backoff). The next
   * `acquire` waits out the cooldown before taking a token.
   */
  penalize(key: string, ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return
    const until = this.now() + ms
    if (until > (this.cooldowns.get(key) ?? 0)) {
      this.cooldowns.set(key, until)
    }
  }

  async acquire(key: string): Promise<void> {
    const cooldownUntil = this.cooldowns.get(key)
    if (cooldownUntil !== undefined) {
      const waitMs = cooldownUntil - this.now()
      if (waitMs > 0) await this.sleep(waitMs)
      this.cooldowns.delete(key)
    }
    // Bounded retries in case the injected clock does not advance while
    // sleeping (tests) — each iteration waits the computed time once.
    for (let guard = 0; guard < 10; guard++) {
      const bucket = this.refill(key)
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1
        return
      }
      const waitMs = Math.max(1, Math.ceil(((1 - bucket.tokens) / this.ratePerSec) * 1000))
      await this.sleep(waitMs)
    }
  }
}
