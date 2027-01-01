/**
 * Baileys event normalizer (worker side).
 *
 * Thin adapter over the shared Phase 3 translation module
 * (`src/lib/whatsapp/baileys-events.ts`): the worker listens to Baileys
 * socket events and hands them to `normalizeBaileysUpsert`,
 * `normalizeBaileysReactionBatch` and `normalizeBaileysStatusEvents` so
 * every inbound kind — text, media, location, interactive/numbered
 * replies, quotes, reactions (add/remove), status receipts and
 * placeholders for unsupported types — reaches the app's shared inbound
 * pipeline (`/api/internal/whatsapp/events`) in the same provider-neutral
 * shape the Cloud API webhook produces.
 *
 * Media is persisted first by `worker/media.ts`; its result is passed as
 * `mediaByMessageId` (batches mix text and media). Quoted interactive
 * payloads for numbered-text fallbacks are passed as
 * `quotedInteractivePayloadByStanzaId`.
 */

import type { BaileysEventMap, WAMessage } from 'baileys'

import type {
  NormalizedInboundEvent,
  NormalizedInboundMessageEvent,
  NormalizedInboundReactionEvent,
  NormalizedStatusEvent,
} from '../src/lib/whatsapp/events'
import type { InteractiveMessagePayload } from '../src/lib/whatsapp/interactive'
import {
  normalizeBaileysMessage as normalizeInboundMessage,
  normalizeBaileysReactionBatch,
  normalizeBaileysStatusEvents,
  normalizeBaileysUpsert,
  type BaileysEventContext,
  type BaileysMediaResolution,
  type BaileysMessageLike,
  type BaileysReactionLike,
} from '../src/lib/whatsapp/baileys-events'
import type {
  BaileysMessageUpdateLike,
  BaileysReceiptUpdateLike,
} from '../src/lib/whatsapp/baileys-status'
import {
  getBaileysContentKey,
  unwrapBaileysContent,
} from '../src/lib/whatsapp/baileys-media'

export interface NormalizeContext {
  accountId: string
  configOwnerUserId: string
  /** Test seam — defaults to Date.now(). */
  nowMs?: () => number
  /** Single-message media resolution (legacy/simple callers). */
  media?: BaileysMediaResolution | null
  /** Per-message media resolutions keyed by provider message id. */
  mediaByMessageId?: Record<string, BaileysMediaResolution> | null
  /** Stored `interactive_payload` of the quoted message. */
  quotedInteractivePayload?: InteractiveMessagePayload | null
  /** Per-quoted-message `interactive_payload` map keyed by stanza id. */
  quotedInteractivePayloadByStanzaId?: Record<
    string,
    InteractiveMessagePayload
  > | null
  /** Last outbound interactive prompt per inbound provider message id. */
  interactivePayloadByMessageId?: Record<
    string,
    InteractiveMessagePayload
  > | null
  /** Process `append` upserts (offline backlog + own echoes) too. */
  includeAppend?: boolean
}

function toEventContext(context: NormalizeContext): BaileysEventContext {
  return {
    accountId: context.accountId,
    configOwnerUserId: context.configOwnerUserId,
    now: context.nowMs,
    media: context.media,
    mediaByMessageId: context.mediaByMessageId,
    quotedInteractivePayload: context.quotedInteractivePayload,
    quotedInteractivePayloadByStanzaId:
      context.quotedInteractivePayloadByStanzaId,
    interactivePayloadByMessageId: context.interactivePayloadByMessageId,
    includeAppend: context.includeAppend,
  }
}

/**
 * Normalize one Baileys message. Returns null when the message is out of
 * scope for the CRM (fromMe echo, group/status/newsletter, missing key,
 * protocol edit/revoke, reaction message).
 */
export function normalizeBaileysMessage(
  message: WAMessage,
  context: NormalizeContext
): NormalizedInboundMessageEvent | null {
  return normalizeInboundMessage(
    message as unknown as BaileysMessageLike,
    toEventContext(context)
  )
}

/**
 * Normalize a `messages.upsert` event. Only live `notify` upserts are
 * processed; `append` history batches are ignored unless `includeAppend`
 * is set.
 */
export function normalizeMessagesUpsert(
  upsert: BaileysEventMap['messages.upsert'],
  context: NormalizeContext
): NormalizedInboundEvent[] {
  return normalizeBaileysUpsert(
    upsert as unknown as {
      messages?: readonly BaileysMessageLike[] | null
      type?: string | null
    },
    toEventContext(context)
  )
}

/** Normalize a `messages.reaction` batch (adds, removals, ignores own). */
export function normalizeReactionEvents(
  events: readonly BaileysReactionLike[] | null | undefined,
  context: NormalizeContext
): NormalizedInboundReactionEvent[] {
  return normalizeBaileysReactionBatch(events, toEventContext(context))
}

/**
 * Normalize `messages.update` and `message-receipt.update` batches into
 * status events for the existing message-status ladder and broadcast
 * recipient mirror (`baileys-status.ts`).
 */
export function normalizeStatusEvents(
  args: {
    updates?: readonly BaileysMessageUpdateLike[] | null
    receipts?: readonly BaileysReceiptUpdateLike[] | null
  },
  context: NormalizeContext
): NormalizedStatusEvent[] {
  return normalizeBaileysStatusEvents(args, {
    accountId: context.accountId,
    now: context.nowMs,
  })
}

const NUMERIC_REPLY_PATTERN = /^#?\s*\d{1,3}\s*[.)]?$/

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export interface NumericReplyCandidate {
  text: string
  stanzaId: string | null
}

/**
 * Text + optional quoted stanza id when a message is a numeric reply
 * candidate (a bare "2", "#2", "2." …). The session uses the stanza id
 * to load a quoted prompt's `interactive_payload`, and the text for an
 * unquoted numeric reply against the last outbound prompt for the chat.
 */
export function numericReplyCandidate(
  message: WAMessage
): NumericReplyCandidate | null {
  const content = unwrapBaileysContent(message?.message)
  if (!content) return null
  const contentKey = getBaileysContentKey(content)
  if (contentKey !== 'conversation' && contentKey !== 'extendedTextMessage') {
    return null
  }
  const payload =
    contentKey === 'extendedTextMessage'
      ? asRecord(content.extendedTextMessage)
      : null
  const rawText =
    contentKey === 'conversation'
      ? content.conversation
      : payload?.text
  const text = typeof rawText === 'string' ? rawText.trim() : ''
  if (!text || !NUMERIC_REPLY_PATTERN.test(text)) return null
  const contextInfo = payload ? asRecord(payload.contextInfo) : null
  const stanzaId =
    typeof contextInfo?.stanzaId === 'string' ? contextInfo.stanzaId.trim() : ''
  return { text, stanzaId: stanzaId || null }
}

/**
 * Stanza id of the quoted message when this message is a numeric reply
 * candidate (a bare "2", "#2", "2." …) to a quoted text message. The
 * session uses it to load the quoted row's `interactive_payload` so a
 * numeric answer to a numbered-text fallback becomes an interactive
 * reply. Returns null for non-text content, non-numeric bodies and
 * messages without a quote.
 */
export function quotedNumericReplyStanzaId(message: WAMessage): string | null {
  return numericReplyCandidate(message)?.stanzaId ?? null
}
