/**
 * In-memory pairing QR state.
 *
 * The QR string is short-lived and sensitive: it is kept only in this
 * object (never persisted, never logged) with an expiry. The worker
 * serves it through the authenticated internal status endpoint while
 * the session is pairing; the admin status route is the only caller.
 */

import type { WorkerQrSnapshot } from '../src/lib/whatsapp/worker-protocol'

export const DEFAULT_QR_TTL_MS = 60_000

interface QrEntry {
  value: string
  expiresAtMs: number
}

export class QrStore {
  private entry: QrEntry | null = null
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_QR_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  set(value: string, ttlMs = this.ttlMs): WorkerQrSnapshot {
    const expiresAtMs = this.now() + ttlMs
    this.entry = { value, expiresAtMs }
    return this.snapshot() as WorkerQrSnapshot
  }

  clear(): void {
    this.entry = null
  }

  has(): boolean {
    return this.snapshot() !== null
  }

  snapshot(): WorkerQrSnapshot | null {
    if (!this.entry) return null
    if (this.entry.expiresAtMs <= this.now()) {
      this.entry = null
      return null
    }
    return {
      value: this.entry.value,
      expiresAt: new Date(this.entry.expiresAtMs).toISOString(),
    }
  }
}
