/**
 * Outbound queue consumer (worker side).
 *
 * Claims rows from `whatsapp_outbound_queue` with a lease
 * (`claim_whatsapp_outbound_queue` RPC, migration 078), paces sends per
 * account through `TokenBucketPacer` (with an account cooldown on
 * rate-limit failures), dispatches through the account's SessionManager,
 * and completes the row (`complete_whatsapp_outbound_queue`): `sent`
 * with the provider result, `queued` with exponential backoff for
 * retryable failures, or `failed` for terminal errors / exhausted
 * attempts.
 *
 * Broadcast rows (`kind = 'template'`, payload from
 * `BroadcastTemplateQueuePayload` in `src/lib/whatsapp/broadcast-queue.ts`)
 * are rendered locally by the session (`renderTemplate` → media/text/
 * interactive parts) and dispatched over the Baileys socket. After each
 * row the matching `broadcast_recipients` row is updated
 * (`status`/`sent_at`/`whatsapp_message_id`/`error_message`) and
 * `finalizeBroadcastStatus` flips the parent broadcast once no recipient
 * is left pending.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type {
  WorkerSendRequest,
  WorkerSendResult,
} from '../src/lib/whatsapp/worker-protocol'
import type { BroadcastTemplateQueuePayload } from '../src/lib/whatsapp/broadcast-queue'
import { finalizeBroadcastStatus } from '../src/lib/whatsapp/broadcast-core'
import { normalizeProviderMessageKey } from '../src/lib/whatsapp/message-keys'
import { resolveTemplateRow } from '../src/lib/whatsapp/template-body'
import { isMessageTemplate } from '../src/lib/whatsapp/template-row-guard'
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
  broadcast_id?: string | null
  recipient_id?: string | null
  result?: unknown
  error?: string | null
  sent_at?: string | null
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

function formatQueueError(err: unknown): string {
  if (err instanceof WorkerError && err.failure) {
    const { code, title, details } = err.failure
    return `[${code}] ${title}${details ? `: ${details}` : ''}`
  }
  return err instanceof Error ? err.message : 'Queued send failed'
}

function isRateLimitFailure(err: unknown): boolean {
  if (!(err instanceof WorkerError) || !err.failure) return false
  return err.failure.code === 429 || err.failure.code === 463
}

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

  private async buildTemplateRequest(
    row: OutboundQueueRow
  ): Promise<WorkerSendRequest> {
    const payload = row.payload ?? {}
    const typed = payload as Partial<BroadcastTemplateQueuePayload>
    const to =
      typeof typed.to === 'string'
        ? typed.to.trim()
        : typeof payload.to === 'string'
          ? payload.to.trim()
          : ''
    const templateName =
      typeof typed.templateName === 'string' ? typed.templateName.trim() : ''
    const templateLanguage =
      typeof typed.templateLanguage === 'string' && typed.templateLanguage.trim()
        ? typed.templateLanguage.trim()
        : undefined
    if (!to || !templateName) {
      throw new WorkerError(
        'bad_request',
        'Queued template row needs payload.to and payload.templateName'
      )
    }
    let template = typed.template ?? null
    if (template !== null && !isMessageTemplate(template)) {
      throw new WorkerError('bad_request', 'Queued template snapshot is malformed')
    }
    if (!template) {
      const resolved = await resolveTemplateRow(
        this.supabase,
        row.account_id,
        templateName,
        templateLanguage
      )
      if (resolved.malformed) {
        throw new WorkerError(
          'bad_request',
          `Template "${templateName}" is malformed locally`
        )
      }
      template = resolved.row
    }
    if (!template) {
      throw new WorkerError(
        'bad_request',
        `Template "${templateName}" is not available locally`
      )
    }
    const params = Array.isArray(typed.templateParams)
      ? typed.templateParams.filter((value): value is string => typeof value === 'string')
      : []
    const request: WorkerSendRequest = {
      accountId: row.account_id,
      kind: 'template',
      to,
      templateName,
      template,
      params,
    }
    if (templateLanguage) request.language = templateLanguage
    if (
      typed.messageParams &&
      typeof typed.messageParams === 'object' &&
      !Array.isArray(typed.messageParams)
    ) {
      request.messageParams = typed.messageParams
    }
    return request
  }

  private async buildRequest(row: OutboundQueueRow): Promise<WorkerSendRequest> {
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
      const contextKey = payload.contextKey
        ? normalizeProviderMessageKey(payload.contextKey)
        : null
      if (contextKey) request.contextKey = contextKey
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
      const request: WorkerSendRequest = {
        accountId,
        kind: 'reaction',
        to,
        targetMessageId,
        emoji,
      }
      const targetKey = payload.targetKey
        ? normalizeProviderMessageKey(payload.targetKey)
        : null
      if (targetKey) request.targetKey = targetKey
      return request
    }
    if (row.kind === 'template') {
      return this.buildTemplateRequest(row)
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

  private recipientIdFor(row: OutboundQueueRow): string | null {
    if (typeof row.recipient_id === 'string' && row.recipient_id) {
      return row.recipient_id
    }
    const payload = row.payload ?? {}
    return typeof payload.recipientId === 'string' && payload.recipientId
      ? payload.recipientId
      : null
  }

  private broadcastIdFor(row: OutboundQueueRow): string | null {
    if (typeof row.broadcast_id === 'string' && row.broadcast_id) {
      return row.broadcast_id
    }
    const payload = row.payload ?? {}
    return typeof payload.broadcastId === 'string' && payload.broadcastId
      ? payload.broadcastId
      : null
  }

  private async updateRecipient(
    row: OutboundQueueRow,
    outcome:
      | { status: 'sent'; result: WorkerSendResult }
      | { status: 'failed'; error: string }
  ): Promise<void> {
    const recipientId = this.recipientIdFor(row)
    if (!recipientId) return
    const patch =
      outcome.status === 'sent'
        ? {
            status: 'sent',
            sent_at: new Date(this.now()).toISOString(),
            whatsapp_message_id: outcome.result.providerMessageId || null,
            error_message: null,
          }
        : {
            status: 'failed',
            error_message: outcome.error,
          }
    const { error } = await this.supabase
      .from('broadcast_recipients')
      .update(patch)
      .eq('id', recipientId)
    if (error) {
      this.logger.warn('updating broadcast recipient failed', {
        rowId: row.id,
        recipientId,
        error: error.message,
      })
    }
  }

  private async finalizeBroadcastIfDrained(row: OutboundQueueRow): Promise<void> {
    const broadcastId = this.broadcastIdFor(row)
    if (!broadcastId) return
    try {
      await finalizeBroadcastStatus(this.supabase, broadcastId)
    } catch (err) {
      this.logger.warn('finalizing broadcast status failed', {
        rowId: row.id,
        broadcastId,
        error: err instanceof Error ? err.message : String(err),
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
        const request = await this.buildRequest(row)
        const result = await this.manager.send(row.account_id, request)
        await this.complete(row, 'sent', { result })
        await this.updateRecipient(row, { status: 'sent', result })
        await this.finalizeBroadcastIfDrained(row)
        processed += 1
      } catch (err) {
        const code = err instanceof WorkerError ? err.code : 'internal'
        const message = formatQueueError(err)
        const terminal =
          TERMINAL_ERROR_CODES.has(code) ||
          (err instanceof WorkerError && err.retryable === false) ||
          row.attempts >= row.max_attempts
        if (terminal) {
          await this.complete(row, 'failed', { error: message })
          await this.updateRecipient(row, { status: 'failed', error: message })
          await this.finalizeBroadcastIfDrained(row)
          this.logger.warn('outbound queue row failed permanently', {
            rowId: row.id,
            accountId: row.account_id,
            kind: row.kind,
            code,
          })
        } else {
          const delay = this.retryDelayMs(row.attempts)
          const retryAt = new Date(this.now() + delay).toISOString()
          await this.complete(row, 'queued', { error: message, retryAt })
          if (isRateLimitFailure(err)) {
            this.pacer.penalize(row.account_id, delay)
          }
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
