/**
 * Wire protocol between the Next.js app and the WhatsApp Web (Baileys)
 * worker process.
 *
 * Types only (plus small const arrays) so both sides can import this
 * module without pulling any runtime dependency across the boundary:
 * the app calls the worker's authenticated internal HTTP server and
 * the worker posts normalized inbound events back to the app's
 * `/api/internal/whatsapp/events` route.
 */

import type { MessageTemplate } from '@/types'
import type { ProviderMessageKey } from './events'
import type { InteractiveMessagePayload } from './interactive'
import type { ProviderSendPartResult } from './send-result'
import type { SendTimeParams } from './send-time-params'

export const SESSION_STATUSES = [
  'disconnected',
  'pairing',
  'connecting',
  'connected',
  'reconnecting',
  'logged_out',
  'banned',
  'conflict',
  'error',
] as const

export type SessionStatus = (typeof SESSION_STATUSES)[number]

export const SESSION_COMMAND_TYPES = [
  'connect',
  'disconnect',
  'logout',
  'restart',
] as const

export type SessionCommandType = (typeof SESSION_COMMAND_TYPES)[number]

/** Short-lived pairing QR. Kept in worker memory only — never persisted,
 *  never logged, never returned outside the admin session status route. */
export interface WorkerQrSnapshot {
  value: string
  expiresAt: string
}

/** Safe session state returned by the worker and the app's status route.
 *  Never contains credentials, Signal keys, tokens or auth state. */
export interface WorkerSessionSnapshot {
  accountId: string
  status: SessionStatus
  qr: WorkerQrSnapshot | null
  meJid: string | null
  meLid: string | null
  phoneE164: string | null
  pushName: string | null
  lastConnectedAt: string | null
  lastDisconnectCode: number | null
  lastError: string | null
  reconnectAttempts: number
  workerId: string | null
  updatedAt: string
}

export type WorkerMediaKind = 'image' | 'video' | 'document' | 'audio'

export type WorkerSendRequest =
  | {
      accountId: string
      kind: 'text'
      to: string
      text: string
      contextMessageId?: string
      contextKey?: ProviderMessageKey
    }
  | {
      accountId: string
      kind: 'reaction'
      to: string
      targetMessageId: string
      emoji: string
      targetKey?: ProviderMessageKey
    }
  | {
      accountId: string
      kind: 'typing'
      messageId: string
    }
  | {
      accountId: string
      kind: 'media'
      to: string
      mediaKind: WorkerMediaKind
      link: string
      caption?: string
      filename?: string
      contextMessageId?: string
      contextKey?: ProviderMessageKey
    }
  | {
      accountId: string
      kind: 'template'
      to: string
      templateName: string
      language?: string
      template: MessageTemplate | null
      params?: string[]
      messageParams?: SendTimeParams
      contextMessageId?: string
      contextKey?: ProviderMessageKey
    }
  | {
      accountId: string
      kind: 'interactive'
      to: string
      payload: InteractiveMessagePayload
      contextMessageId?: string
      contextKey?: ProviderMessageKey
    }

export type WorkerSendPartResult = ProviderSendPartResult

/**
 * Rendered content of a template send: the exact substituted content
 * the session dispatched (body, resolved header, quick-reply payload),
 * persisted on the outbound `messages` row without re-rendering.
 */
export interface TemplateSendContent {
  contentText: string | null
  headerText: string | null
  mediaUrl: string | null
  interactivePayload: InteractiveMessagePayload | null
}

export interface WorkerSendResult extends ProviderSendPartResult {
  /**
   * Every rendered part's result, in send order, when a template send
   * produced more than one WhatsApp message. Top-level providerMessageId
   * and key keep the first part for single-part compatibility.
   */
  parts?: WorkerSendPartResult[]
  /** Rendered template content (template sends only). */
  content?: TemplateSendContent
}

export const WORKER_ERROR_CODES = [
  'unauthorized',
  'bad_request',
  'not_found',
  'not_connected',
  'locked',
  'unsupported',
  'send_failed',
  'internal',
  'worker_unavailable',
  'not_configured',
] as const

export type WorkerErrorCode = (typeof WORKER_ERROR_CODES)[number]

/** `{ code, title, details }` failure shape stored on messages/recipients
 *  (migration 042), mapped from Baileys errors by `baileys-errors.ts`. */
export interface WorkerFailure {
  code: number
  title: string
  details: string | null
}

export interface WorkerErrorBody {
  code: WorkerErrorCode
  message: string
  /** Provider-level failure classification, when the error maps to one. */
  failure?: WorkerFailure | null
  /** Recommended action from `baileys-errors.ts` (`retry`, `reconnect`, …). */
  action?: string | null
  retryable?: boolean | null
  /**
   * Structured message key for a localized reason (for example a
   * `Validation.templates` key thrown while rendering a template). The
   * app maps it through `messages/*.json`; `message` stays the English
   * worker fallback/log text.
   */
  reason?: string | null
  /** ICU values for `reason`, when it takes placeholders. */
  reasonValues?: Record<string, string | number> | null
}

export type WorkerApiResponse<T> =
  | ({ ok: true } & T)
  | { ok: false; error: WorkerErrorBody }

/** Per-account session summary exposed by the worker's /health. */
export interface WorkerSessionSummary {
  accountId: string
  status: SessionStatus
  phoneE164: string | null
  pushName: string | null
  lastDisconnectCode: number | null
  lastError: string | null
}

/** Outbound queue counts across all accounts, for worker /health. */
export interface WorkerQueueStats {
  queued: number
  processing: number
  failed: number
  oldestQueuedAgeMs: number | null
}

/** Local inbound event spool depth for worker /health (Phase 22.1). */
export interface WorkerEventSpoolStats {
  /** Events waiting in memory for the next database persist attempt. */
  unpersisted: number
  /** Records currently held in the local durable spool. */
  spoolEvents: number
  spoolBytes: number
  spoolMaxEvents: number
  spoolMaxBytes: number
}

/** Message protocol-cache counters for worker /health (Phase 22.2). */
export interface WorkerMessageCacheStats {
  /** In-memory cache lookups (all live sessions) that returned a proto. */
  memoryHits: number
  /** In-memory cache lookups that missed (persisted fallback is tried). */
  memoryMisses: number
  /** Persistent cache lookups that returned a stored proto. */
  persistedHits: number
  /** Persistent cache lookups that missed (absent, expired, undecryptable, error). */
  persistedMisses: number
  /** Rows pruned while writing (write-time cap enforcement). */
  prunedOnWrite: number
  /** Rows deleted by the periodic cleanup RPC. */
  cleanupDeleted: number
}

/** Pending-reaction sweep counters for worker /health (Phase 22.2). */
export interface WorkerPendingReactionStats {
  reconciled: number
  expired: number
  remaining: number
  /** ISO timestamp of the last completed sweep. */
  sweptAt: string
}

export interface WorkerSessionStatusResponse {
  ok: true
  session: WorkerSessionSnapshot
}

export function isSessionStatus(value: unknown): value is SessionStatus {
  return (
    typeof value === 'string' &&
    (SESSION_STATUSES as readonly string[]).includes(value)
  )
}

export function isSessionCommandType(value: unknown): value is SessionCommandType {
  return (
    typeof value === 'string' &&
    (SESSION_COMMAND_TYPES as readonly string[]).includes(value)
  )
}

export function isTerminalSessionStatus(status: SessionStatus): boolean {
  return (
    status === 'logged_out' ||
    status === 'banned' ||
    status === 'conflict' ||
    status === 'error'
  )
}
