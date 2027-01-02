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
 * row the matching `broadcast_recipients` row is updated atomically in
 * the same RPC, scoped to `account_id` + `broadcast_id`, and the parent
 * broadcast is finalized (also account-scoped) once no recipient is left
 * pending.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type {
  WorkerQueueStats,
  WorkerSendRequest,
  WorkerSendResult,
} from '../src/lib/whatsapp/worker-protocol'
import type { BroadcastTemplateQueuePayload } from '../src/lib/whatsapp/broadcast-queue'
import { recordBroadcastMessage } from '../src/lib/whatsapp/broadcast-message'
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
  /** Set by the table; returned by claim_whatsapp_outbound_queue (q.*). */
  created_at?: string | null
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

/**
 * A row deferred with `not_connected` never consumes an attempt, so a
 * long disconnect can leave it pending silently. After this age the
 * worker logs a warning on every deferral (one per retry backoff) so the
 * stall is visible in worker logs; the UI's force-resume/cancel remains
 * the operator action.
 */
const STALLED_DISCONNECT_ALERT_MS = 15 * 60 * 1000

function formatQueueError(err: unknown): string {
  if (err instanceof WorkerError && err.failure) {
    const { code, title, details } = err.failure
    return `[${code}] ${title}${details ? `: ${details}` : ''}`
  }
  return err instanceof Error ? err.message : 'Queued send failed'
}

function isRateLimitFailure(err: unknown): boolean {
  if (!(err instanceof WorkerError) || !err.failure) return false
  // 429 is a transient rate limit; 463 (reachout timelock) is
  // non-retryable and already classified terminal by `retryable === false`.
  return err.failure.code === 429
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
    // Defensive fallback: migration 087 narrows the kind CHECK to
    // text/template/reaction (validated after migration 099), so a row
    // with any other kind cannot be enqueued on the current schema.
    throw new WorkerError('unsupported', `Unsupported queue kind: ${row.kind}`)
  }

  /**
   * Persist the sent broadcast template as an outbound `messages` row in
   * the contact's conversation (Phase 22.4). Best-effort: a failure is
   * logged and never fails the queue row (the send already happened).
   */
  private async recordBroadcastMessageFor(
    row: OutboundQueueRow,
    result: WorkerSendResult,
    request: WorkerSendRequest
  ): Promise<void> {
    const broadcastId = this.broadcastIdFor(row)
    const recipientId = this.recipientIdFor(row)
    if (!broadcastId || !recipientId) return
    try {
      const recorded = await recordBroadcastMessage(this.supabase, {
        accountId: row.account_id,
        broadcastId,
        recipientId,
        providerMessageId: result.providerMessageId,
        providerMessageKey:
          (result.key as Record<string, unknown> | undefined) ?? null,
        parts: result.parts ?? null,
        templateName: request.kind === 'template' ? request.templateName : '',
        content: result.content ?? null,
      })
      if (!recorded) {
        this.logger.warn('broadcast message row was not recorded', {
          rowId: row.id,
          broadcastId,
          recipientId,
        })
      }
    } catch (err) {
      this.logger.warn('recording broadcast message row failed', {
        rowId: row.id,
        broadcastId,
        recipientId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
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
      recipientStatus?: 'sent' | 'failed' | null
    } = {}
  ): Promise<boolean> {
    const broadcastId = this.broadcastIdFor(row)
    const recipientId = this.recipientIdFor(row)
    const usesBroadcastRpc = Boolean(broadcastId && recipientId)
    const rpcName = usesBroadcastRpc
      ? 'complete_whatsapp_outbound_queue_broadcast'
      : 'complete_whatsapp_outbound_queue'
    const params: Record<string, unknown> = {
      p_id: row.id,
      p_worker_id: this.workerId,
      p_status: status,
      p_result: args.result ?? null,
      p_error: args.error ?? null,
      p_retry_at: args.retryAt ?? null,
    }
    if (usesBroadcastRpc) {
      params.p_account_id = row.account_id
      params.p_broadcast_id = broadcastId
      params.p_recipient_id = recipientId
      params.p_recipient_status =
        status === 'sent' || status === 'failed'
          ? (args.recipientStatus ?? status)
          : null
    }
    const { data, error } = await this.supabase.rpc(rpcName, params)
    if (error) {
      this.logger.warn('completing outbound queue row failed', {
        rowId: row.id,
        error: error.message,
      })
      return false
    }
    if (data !== true) {
      this.logger.warn('outbound queue row completion rejected; lease may have been lost', {
        rowId: row.id,
        accountId: row.account_id,
      })
      return false
    }
    return true
  }

  private async defer(
    row: OutboundQueueRow,
    errorMessage: string,
    retryAt: string
  ): Promise<boolean> {
    const { data, error } = await this.supabase.rpc('defer_whatsapp_outbound_queue', {
      p_id: row.id,
      p_worker_id: this.workerId,
      p_error: errorMessage,
      p_retry_at: retryAt,
    })
    if (error) {
      this.logger.warn('deferring outbound queue row failed', {
        rowId: row.id,
        error: error.message,
      })
      return false
    }
    if (data !== true) {
      this.logger.warn('outbound queue defer rejected; lease may have been lost', {
        rowId: row.id,
        accountId: row.account_id,
      })
      return false
    }
    return true
  }

  private startLeaseRenewal(row: OutboundQueueRow): ReturnType<typeof setInterval> {
    const intervalMs = Math.max(1000, Math.floor((this.leaseSeconds * 1000) / 3))
    let inFlight = false
    const timer = setInterval(() => {
      // Never stack renewals for the same row when the RPC is slow.
      if (inFlight) return
      inFlight = true
      void this.renewLease(row).finally(() => {
        inFlight = false
      })
    }, intervalMs)
    if (typeof timer === 'object' && timer && 'unref' in timer) {
      timer.unref()
    }
    return timer
  }

  private async renewLease(row: OutboundQueueRow): Promise<void> {
    try {
      const { data, error } = await this.supabase.rpc(
        'renew_whatsapp_outbound_queue_lease',
        {
          p_id: row.id,
          p_worker_id: this.workerId,
          p_lease_seconds: this.leaseSeconds,
        }
      )
      if (error) {
        this.logger.warn('renewing outbound queue lease failed', {
          rowId: row.id,
          error: error.message,
        })
      } else if (data !== true) {
        this.logger.warn('outbound queue lease lost during send', {
          rowId: row.id,
          accountId: row.account_id,
        })
      }
    } catch (err) {
      this.logger.warn('renewing outbound queue lease threw', {
        rowId: row.id,
        error: err instanceof Error ? err.message : String(err),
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

  /**
   * True when the row belongs to a broadcast that was cancelled. The
   * claim RPC skips cancelled broadcasts; this closes the race where a
   * row was claimed just before the cancel landed.
   */
  private async isBroadcastCancelled(row: OutboundQueueRow): Promise<boolean> {
    const broadcastId = this.broadcastIdFor(row)
    if (!broadcastId) return false
    try {
      const { data, error } = await this.supabase
        .from('broadcasts')
        .select('status')
        .eq('id', broadcastId)
        .eq('account_id', row.account_id)
        .maybeSingle()
      if (error) {
        this.logger.warn('checking broadcast cancellation failed', {
          rowId: row.id,
          broadcastId,
          error: error.message,
        })
        return false
      }
      return (data as { status?: string } | null)?.status === 'cancelled'
    } catch (err) {
      this.logger.warn('checking broadcast cancellation threw', {
        rowId: row.id,
        broadcastId,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  /**
   * Flip a broadcast's status once every recipient is done, scoped to
   * the queue row's account so a mismatched/cross-tenant row can never
   * finalize another account's broadcast. A cancelled broadcast is
   * terminal and is never overwritten.
   */
  private async finalizeBroadcastIfDrained(row: OutboundQueueRow): Promise<void> {
    const broadcastId = this.broadcastIdFor(row)
    if (!broadcastId) return
    try {
      const { data: broadcast, error: broadcastError } = await this.supabase
        .from('broadcasts')
        .select('id, status')
        .eq('id', broadcastId)
        .eq('account_id', row.account_id)
        .maybeSingle()
      if (broadcastError || !broadcast) {
        this.logger.warn('finalizing broadcast skipped: account scope mismatch', {
          rowId: row.id,
          broadcastId,
        })
        return
      }
      if ((broadcast as { status?: string }).status === 'cancelled') return
      const countWhere = async (status: string): Promise<number> => {
        const { count } = await this.supabase
          .from('broadcast_recipients')
          .select('id', { count: 'exact', head: true })
          .eq('broadcast_id', broadcastId)
          .eq('status', status)
        return count ?? 0
      }
      if ((await countWhere('pending')) > 0) return
      const failed = await countWhere('failed')
      const { count: total } = await this.supabase
        .from('broadcast_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', broadcastId)
      await this.supabase
        .from('broadcasts')
        .update({
          status: failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent',
          updated_at: new Date(this.now()).toISOString(),
        })
        .eq('id', broadcastId)
        .eq('account_id', row.account_id)
        .eq('status', 'sending')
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
    // Renew every claimed row's lease from the moment the batch is
    // claimed: rows later in the batch wait behind pacing and earlier
    // sends, and an unrenewed lease can expire and be reclaimed by
    // another worker (duplicate send). Each timer is cleared before its
    // row completes so a finished row is never renewed.
    const renewTimers = new Map<string, ReturnType<typeof setInterval>>()
    const clearRenewal = (rowId: string) => {
      const timer = renewTimers.get(rowId)
      if (timer) {
        clearInterval(timer)
        renewTimers.delete(rowId)
      }
    }
    for (const row of rows) {
      renewTimers.set(row.id, this.startLeaseRenewal(row))
    }
    let processed = 0
    try {
      for (const row of rows) {
        // Cancelled after claim but before dispatch: never send; finish
        // the queue row as cancelled (the recipient is already cancelled).
        if (await this.isBroadcastCancelled(row)) {
          clearRenewal(row.id)
          const completed = await this.complete(row, 'cancelled', {
            error: 'Broadcast cancelled',
          })
          this.logger.info('outbound queue row cancelled with its broadcast', {
            rowId: row.id,
            accountId: row.account_id,
            kind: row.kind,
            completed,
          })
          continue
        }
        await this.pacer.acquire(row.account_id)
        try {
          const request = await this.buildRequest(row)
          const result = await this.manager.send(row.account_id, request)
          clearRenewal(row.id)
          // Record the broadcast message in the contact's conversation
          // before completing the row so a crash after the send still
          // leaves the Inbox row behind (deduped by recipient).
          await this.recordBroadcastMessageFor(row, result, request)
          const completed = await this.complete(row, 'sent', {
            result,
            recipientStatus: 'sent',
          })
          processed += 1
          if (completed) {
            await this.finalizeBroadcastIfDrained(row)
          }
        } catch (err) {
          clearRenewal(row.id)
          const code = err instanceof WorkerError ? err.code : 'internal'
          const message = formatQueueError(err)
          if (await this.isBroadcastCancelled(row)) {
            // The broadcast was cancelled while this row was in flight and
            // the send failed: keep the row + recipient cancelled instead
            // of failing/requeueing it.
            const completed = await this.complete(row, 'cancelled', {
              error: message,
            })
            this.logger.info('outbound queue row cancelled after broadcast cancellation', {
              rowId: row.id,
              accountId: row.account_id,
              kind: row.kind,
              completed,
            })
            continue
          }
          const terminal =
            TERMINAL_ERROR_CODES.has(code) ||
            (err instanceof WorkerError && err.retryable === false) ||
            row.attempts >= row.max_attempts
          if (code === 'not_connected') {
            // Session is temporarily disconnected: defer without consuming an
            // attempt or failing the recipient row; retry with backoff. This
            // takes precedence over attempt exhaustion — a disconnected
            // session is not a failure of the message itself.
            const delay = this.retryDelayMs(row.attempts)
            const retryAt = new Date(this.now() + delay).toISOString()
            await this.defer(row, message, retryAt)
            const createdAt =
              typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN
            const ageMs = Number.isFinite(createdAt)
              ? Math.max(0, this.now() - createdAt)
              : 0
            this.logger.info('outbound queue row deferred until session connects', {
              rowId: row.id,
              accountId: row.account_id,
              kind: row.kind,
              retryAt,
            })
            if (ageMs >= STALLED_DISCONNECT_ALERT_MS) {
              this.logger.warn('outbound queue row stalled while session is disconnected', {
                rowId: row.id,
                accountId: row.account_id,
                kind: row.kind,
                ageMs,
                retryAt,
              })
            }
          } else if (terminal) {
            const completed = await this.complete(row, 'failed', {
              error: message,
              recipientStatus: 'failed',
            })
            if (completed) {
              await this.finalizeBroadcastIfDrained(row)
            }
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
    } finally {
      for (const timer of renewTimers.values()) clearInterval(timer)
      renewTimers.clear()
    }
    return processed
  }

  /**
   * Outbound queue counts for the worker /health endpoint. Returns null
   * (after logging) when the database cannot be read, so a health probe
   * still answers with the session state.
   */
  async stats(): Promise<WorkerQueueStats | null> {
    try {
      const countWhere = async (status: string): Promise<number> => {
        const { count, error } = await this.supabase
          .from('whatsapp_outbound_queue')
          .select('id', { count: 'exact', head: true })
          .eq('status', status)
        if (error) throw new Error(error.message)
        return count ?? 0
      }
      const oldestQueuedAt = async (): Promise<string | null> => {
        const { data, error } = await this.supabase
          .from('whatsapp_outbound_queue')
          .select('created_at')
          .eq('status', 'queued')
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle()
        if (error) throw new Error(error.message)
        const createdAt =
          data && typeof data === 'object'
            ? (data as { created_at?: unknown }).created_at
            : null
        return typeof createdAt === 'string' ? createdAt : null
      }
      const [queued, processing, failed, oldestAt] = await Promise.all([
        countWhere('queued'),
        countWhere('processing'),
        countWhere('failed'),
        oldestQueuedAt(),
      ])
      const parsed = oldestAt ? Date.parse(oldestAt) : NaN
      return {
        queued,
        processing,
        failed,
        oldestQueuedAgeMs: Number.isFinite(parsed)
          ? Math.max(0, this.now() - parsed)
          : null,
      }
    } catch (err) {
      this.logger.warn('reading outbound queue stats failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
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
