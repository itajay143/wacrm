/**
 * Outbound queue consumer foundation (Phase 2).
 *
 * Claims rows from `whatsapp_outbound_queue` with a lease
 * (`claim_whatsapp_outbound_queue` RPC, migration 078), paces sends per
 * account through `TokenBucketPacer`, sends through the account's
 * SessionManager, and completes the row
 * (`complete_whatsapp_outbound_queue`): `sent` with the provider result,
 * `queued` with exponential backoff for retryable failures, or `failed`
 * for terminal errors / exhausted attempts.
 *
 * Text and reaction rows are executable in this phase; media, template
 * and interactive kinds are recorded as failed with an unsupported
 * message until their phases land. Broadcast enqueueing is Phase 4 —
 * the queue itself is ready and tested here.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type {
  WorkerSendRequest,
  WorkerSendResult,
} from '../src/lib/whatsapp/worker-protocol'
import { WorkerError } from './errors'
import type { WorkerLogger } from './logger'
import type { TokenBucketPacer } from './pacer'
import type { SessionManager } from './session-manager'

export interface OutboundQueueRow {
  id: string
  account_id: string
  kind: string
  payload: Record<string, unknown> | null
  attempts: number
  max_attempts: number
  status: string
}

export interface OutboundQueueConsumerDeps {
  supabase: SupabaseClient
  manager: SessionManager
  logger: WorkerLogger
  workerId: string
  pollIntervalMs: number
  pacer: TokenBucketPacer
  batchSize?: number
  leaseSeconds?: number
  now?: () => number
  retryBaseMs?: number
  retryMaxMs?: number
}

const TERMINAL_ERROR_CODES = new Set(['bad_request', 'unsupported', 'not_configured'])

export class OutboundQueueConsumer {
  private readonly supabase: SupabaseClient
  private readonly manager: SessionManager
  private readonly logger: WorkerLogger
  private readonly workerId: string
  private readonly pollIntervalMs: number
  private readonly pacer: TokenBucketPacer
  private readonly batchSize: number
  private readonly leaseSeconds: number
  private readonly now: () => number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private polling = false

  constructor(deps: OutboundQueueConsumerDeps) {
    this.supabase = deps.supabase
    this.manager = deps.manager
    this.logger = deps.logger
    this.workerId = deps.workerId
    this.pollIntervalMs = deps.pollIntervalMs
    this.pacer = deps.pacer
    this.batchSize = deps.batchSize ?? 5
    this.leaseSeconds = deps.leaseSeconds ?? 60
    this.now = deps.now ?? (() => Date.now())
    this.retryBaseMs = deps.retryBaseMs ?? 5_000
    this.retryMaxMs = deps.retryMaxMs ?? 300_000
  }

  private buildRequest(row: OutboundQueueRow): WorkerSendRequest {
    const payload = row.payload ?? {}
    const accountId = row.account_id
    if (row.kind === 'text') {
      const to = payload.to
      const text = payload.text
      if (typeof to !== 'string' || !to || typeof text !== 'string' || !text) {
        throw new WorkerError('bad_request', 'Queued text row needs payload.to and payload.text')
      }
      const request: WorkerSendRequest = { accountId, kind: 'text', to, text }
      if (typeof payload.contextMessageId === 'string' && payload.contextMessageId) {
        request.contextMessageId = payload.contextMessageId
      }
      return request
    }
    if (row.kind === 'reaction') {
      const to = payload.to
      const targetMessageId = payload.targetMessageId
      const emoji = payload.emoji
      if (
        typeof to !== 'string' ||
        !to ||
        typeof targetMessageId !== 'string' ||
        !targetMessageId ||
        typeof emoji !== 'string'
      ) {
        throw new WorkerError(
          'bad_request',
          'Queued reaction row needs payload.to, payload.targetMessageId and payload.emoji'
        )
      }
      return { accountId, kind: 'reaction', to, targetMessageId, emoji }
    }
    throw new WorkerError(
      'unsupported',
      `Queued ${row.kind} messages are not supported yet in this phase`
    )
  }

  private retryDelayMs(attempts: number): number {
    return Math.min(
      this.retryMaxMs,
      this.retryBaseMs * 2 ** Math.max(0, attempts - 1)
    )
  }

  private async complete(
    row: OutboundQueueRow,
    status: 'sent' | 'failed' | 'queued' | 'cancelled',
    args: {
      result?: WorkerSendResult | null
      error?: string | null
      retryAt?: string | null
    } = {}
  ): Promise<void> {
    const { error } = await this.supabase.rpc('complete_whatsapp_outbound_queue', {
      p_id: row.id,
      p_worker_id: this.workerId,
      p_status: status,
      p_result: args.result ?? null,
      p_error: args.error ?? null,
      p_retry_at: args.retryAt ?? null,
    })
    if (error) {
      this.logger.warn('completing outbound queue row failed', {
        rowId: row.id,
        error: error.message,
      })
    }
  }

  async pollOnce(): Promise<number> {
    const { data, error } = await this.supabase.rpc('claim_whatsapp_outbound_queue', {
      p_worker_id: this.workerId,
      p_limit: this.batchSize,
      p_lease_seconds: this.leaseSeconds,
    })
    if (error) {
      this.logger.warn('claiming outbound queue rows failed', { error: error.message })
      return 0
    }
    const rows = (data ?? []) as OutboundQueueRow[]
    let processed = 0
    for (const row of rows) {
      await this.pacer.acquire(row.account_id)
      try {
        const request = this.buildRequest(row)
        const result = await this.manager.send(row.account_id, request)
        await this.complete(row, 'sent', { result })
        processed += 1
      } catch (err) {
        const code = err instanceof WorkerError ? err.code : 'internal'
        const message = err instanceof Error ? err.message : 'Queued send failed'
        const terminal =
          TERMINAL_ERROR_CODES.has(code) || row.attempts >= row.max_attempts
        if (terminal) {
          await this.complete(row, 'failed', { error: message })
          this.logger.warn('outbound queue row failed permanently', {
            rowId: row.id,
            accountId: row.account_id,
            kind: row.kind,
            code,
          })
        } else {
          const retryAt = new Date(
            this.now() + this.retryDelayMs(row.attempts)
          ).toISOString()
          await this.complete(row, 'queued', { error: message, retryAt })
          this.logger.info('outbound queue row requeued', {
            rowId: row.id,
            accountId: row.account_id,
            kind: row.kind,
            attempts: row.attempts,
            retryAt,
          })
        }
      }
    }
    return processed
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.schedule()
  }

  private schedule(): void {
    if (!this.running) return
    this.timer = setTimeout(() => {
      void this.tick()
    }, this.pollIntervalMs)
    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref()
    }
  }

  private async tick(): Promise<void> {
    if (this.polling) {
      this.schedule()
      return
    }
    this.polling = true
    try {
      await this.pollOnce()
    } catch (err) {
      this.logger.warn('outbound queue poll failed', { error: err })
    } finally {
      this.polling = false
      this.schedule()
    }
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
