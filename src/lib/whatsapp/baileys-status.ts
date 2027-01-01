/**
 * Provider-neutral mapping of WhatsApp Web (Baileys) receipts onto the
 * CRM's message-status ladder (`sending → sent → delivered → read`,
 * plus `failed`).
 *
 * Baileys reports progress in two event families:
 *
 *   messages.update          update.status = WebMessageInfo.Status
 *                            0 ERROR, 1 PENDING, 2 SERVER_ACK,
 *                            3 DELIVERY_ACK, 4 READ, 5 PLAYED
 *   message-receipt.update   receipt = { receiptTimestamp,
 *                            readTimestamp, playedTimestamp } (unix seconds)
 *
 * The mapping is deliberately lossy in the same way the Cloud API's is:
 * PLAYED (voice notes listened) tops out at `read`, PENDING is not a
 * rung on the ladder (the row starts at `sending`/`sent`), and unknown
 * values are ignored. The existing `message-status.ts` ladder and
 * `message-status-sync.ts` (`pending_message_statuses` parking for
 * out-of-order receipts) then enforce idempotency and no-downgrade —
 * this module only translates provider numbers to ladder statuses.
 */

import type { MessageStatus } from '@/types'
import type { NormalizedStatusEvent } from './events'
import { baileysFailureFromStubParameters } from './baileys-errors'
import { toFiniteNumber } from './baileys-media'

/** `proto.WebMessageInfo.Status` values (Baileys 7.4.0). */
export const BAILEYS_MESSAGE_STATUS = {
  ERROR: 0,
  PENDING: 1,
  SERVER_ACK: 2,
  DELIVERY_ACK: 3,
  READ: 4,
  PLAYED: 5,
} as const

const STATUS_BY_NAME: Record<string, number> = {
  ERROR: BAILEYS_MESSAGE_STATUS.ERROR,
  PENDING: BAILEYS_MESSAGE_STATUS.PENDING,
  SERVER_ACK: BAILEYS_MESSAGE_STATUS.SERVER_ACK,
  DELIVERY_ACK: BAILEYS_MESSAGE_STATUS.DELIVERY_ACK,
  READ: BAILEYS_MESSAGE_STATUS.READ,
  PLAYED: BAILEYS_MESSAGE_STATUS.PLAYED,
}

function normalizeStatusCode(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    const named = STATUS_BY_NAME[trimmed.toUpperCase()]
    return named ?? null
  }
  return null
}

/**
 * Map a `messages.update` status value to a ladder status.
 *
 *   ERROR (0)         → failed
 *   PENDING (1)       → null (no rung; the row is already sending/sent)
 *   SERVER_ACK (2)    → sent
 *   DELIVERY_ACK (3)  → delivered
 *   READ (4)          → read
 *   PLAYED (5)        → read
 *
 * Returns null for PENDING, unknown values and non-statuses.
 */
export function mapBaileysMessageStatus(status: unknown): MessageStatus | null {
  switch (normalizeStatusCode(status)) {
    case BAILEYS_MESSAGE_STATUS.ERROR:
      return 'failed'
    case BAILEYS_MESSAGE_STATUS.SERVER_ACK:
      return 'sent'
    case BAILEYS_MESSAGE_STATUS.DELIVERY_ACK:
      return 'delivered'
    case BAILEYS_MESSAGE_STATUS.READ:
    case BAILEYS_MESSAGE_STATUS.PLAYED:
      return 'read'
    default:
      return null
  }
}

export interface BaileysReceiptLike {
  userJid?: string | null
  /** Unix seconds (number or Long). */
  receiptTimestamp?: unknown
  readTimestamp?: unknown
  playedTimestamp?: unknown
}

function positiveSeconds(value: unknown): number | null {
  const n = toFiniteNumber(value)
  if (n === null || n <= 0) return null
  // Defensive: some serialized fixtures carry milliseconds.
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n)
}

/**
 * Map a `message-receipt.update` receipt to the highest rung it proves:
 * played/read → read, delivered (receiptTimestamp) → delivered.
 * Returns null when the receipt carries no timestamp.
 */
export function mapBaileysReceiptStatus(
  receipt: BaileysReceiptLike | null | undefined
): MessageStatus | null {
  if (!receipt) return null
  if (positiveSeconds(receipt.playedTimestamp) !== null) return 'read'
  if (positiveSeconds(receipt.readTimestamp) !== null) return 'read'
  if (positiveSeconds(receipt.receiptTimestamp) !== null) return 'delivered'
  return null
}

export interface BaileysStatusKeyLike {
  id?: string | null
  remoteJid?: string | null
  fromMe?: boolean | null
  participant?: string | null
}

export interface BaileysMessageUpdateLike {
  key?: BaileysStatusKeyLike | null
  update?: {
    status?: unknown
    messageStubParameters?: unknown
    messageTimestamp?: unknown
    message?: unknown
    messageStubType?: unknown
  } | null
}

export interface BaileysReceiptUpdateLike {
  key?: BaileysStatusKeyLike | null
  receipt?: BaileysReceiptLike | null
}

export interface NormalizeBaileysStatusOptions {
  /** Account that owns the session; null/omitted when unresolved. */
  accountId?: string | null
  /** Clock override (unix ms) for tests. */
  now?: () => number
}

function nowSeconds(opts: NormalizeBaileysStatusOptions): number {
  return Math.floor((opts.now?.() ?? Date.now()) / 1000)
}

function providerIdOf(key: BaileysStatusKeyLike | null | undefined): string | null {
  const id = typeof key?.id === 'string' ? key.id.trim() : ''
  return id ? id : null
}

/**
 * Translate one `messages.update` entry into a normalized status event.
 * Returns null for non-status updates (edits, revokes, poll votes) and
 * for statuses with no ladder rung (PENDING).
 */
export function normalizeBaileysMessageUpdate(
  input: BaileysMessageUpdateLike,
  opts: NormalizeBaileysStatusOptions = {}
): NormalizedStatusEvent | null {
  const providerMessageId = providerIdOf(input.key)
  if (!providerMessageId) return null
  const update = input.update ?? {}
  const status = mapBaileysMessageStatus(update.status)
  if (!status) return null
  const timestamp = positiveSeconds(update.messageTimestamp) ?? nowSeconds(opts)
  const failure =
    status === 'failed'
      ? baileysFailureFromStubParameters(update.messageStubParameters)
      : null
  return {
    kind: 'status',
    provider: 'baileys',
    accountId: opts.accountId ?? null,
    providerMessageId,
    status,
    timestamp,
    failure,
    raw: input,
  }
}

/**
 * Translate one `message-receipt.update` entry into a normalized status
 * event. Receipts without a timestamp are ignored.
 */
export function normalizeBaileysReceiptUpdate(
  input: BaileysReceiptUpdateLike,
  opts: NormalizeBaileysStatusOptions = {}
): NormalizedStatusEvent | null {
  const providerMessageId = providerIdOf(input.key)
  if (!providerMessageId) return null
  const receipt = input.receipt
  const status = mapBaileysReceiptStatus(receipt)
  if (!status) return null
  const timestamp =
    positiveSeconds(receipt?.playedTimestamp) ??
    positiveSeconds(receipt?.readTimestamp) ??
    positiveSeconds(receipt?.receiptTimestamp) ??
    nowSeconds(opts)
  return {
    kind: 'status',
    provider: 'baileys',
    accountId: opts.accountId ?? null,
    providerMessageId,
    status,
    timestamp,
    failure: null,
    raw: input,
  }
}

/**
 * Batch helper for the worker normalizer: turn `messages.update` and
 * `message-receipt.update` payloads into normalized status events ready
 * for `processInboundEvent` (or the internal events route).
 */
export function normalizeBaileysStatusEvents(
  args: {
    updates?: readonly BaileysMessageUpdateLike[] | null
    receipts?: readonly BaileysReceiptUpdateLike[] | null
  },
  opts: NormalizeBaileysStatusOptions = {}
): NormalizedStatusEvent[] {
  const events: NormalizedStatusEvent[] = []
  for (const update of args.updates ?? []) {
    const event = normalizeBaileysMessageUpdate(update, opts)
    if (event) events.push(event)
  }
  for (const receipt of args.receipts ?? []) {
    const event = normalizeBaileysReceiptUpdate(receipt, opts)
    if (event) events.push(event)
  }
  return events
}
