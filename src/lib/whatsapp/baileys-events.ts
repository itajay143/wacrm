/**
 * Baileys → normalized inbound event translation.
 *
 * The worker owns the socket and listens to Baileys events; this module
 * turns those payloads into the provider-neutral
 * `NormalizedInboundEvent` shapes (`events.ts`) the shared inbound
 * pipeline already consumes for Cloud API deliveries:
 *
 *   messages.upsert            → message events (text, media, location,
 *                                interactive responses, quotes, unsupported)
 *   messages.reaction          → reaction events (add/remove)
 *   messages.update            → status events (see baileys-status.ts)
 *   message-receipt.update     → status events (see baileys-status.ts)
 *
 * Scope matches the Cloud API pipeline: groups, status broadcasts and
 * newsletters are ignored; `fromMe` echoes are ignored (outbound rows are
 * persisted by the send path); `append` history/offline batches are
 * skipped unless `includeAppend` is set; protocol edits/revokes are
 * ignored. Media must be persisted first by `worker/media.ts` and its
 * result passed as `ctx.media` — a media message without a resolution
 * becomes a readable placeholder rather than a silent blank.
 *
 * Pure and synchronous: no Baileys runtime import, no network/DB. The
 * worker can call these directly from its event listeners.
 */

import type {
  NormalizedInboundEvent,
  NormalizedInboundMessageEvent,
  NormalizedInboundReactionEvent,
  ProviderMessageKey,
} from './events'
import type { InteractiveMessagePayload } from './interactive'
import {
  combineCaptionAndPlaceholder,
  defaultMediaCaption,
  getBaileysContentKey,
  mediaInfoFromContent,
  mediaPlaceholder,
  toFiniteNumber,
  unwrapBaileysContent,
  type BaileysMediaInfo,
} from './baileys-media'
import { normalizeBaileysInteractiveResponse, parseNumberedInteractiveReply } from './baileys-interactive'
import { isIgnoredInboundChatJid } from './jid'
import { normalizeProviderMessageKey, providerKeyFromContextInfo } from './message-keys'
import { resolveBaileysIdentity } from './wa-identity'

export { normalizeBaileysStatusEvents } from './baileys-status'

export interface BaileysMessageKeyLike {
  remoteJid?: string | null
  fromMe?: boolean | null
  id?: string | null
  participant?: string | null
  remoteJidAlt?: string | null
  participantAlt?: string | null
  remoteJidUsername?: string | null
  participantUsername?: string | null
  addressingMode?: string | null
  device?: number | null
}

export interface BaileysMessageLike {
  key?: BaileysMessageKeyLike | null
  message?: unknown
  pushName?: string | null
  messageTimestamp?: unknown
  status?: number | null
}

export interface BaileysReactionLike {
  key?: BaileysMessageKeyLike | null
  reaction?: {
    key?: BaileysMessageKeyLike | null
    text?: string | null
    senderTimestampMs?: unknown
  } | null
}

/**
 * Result of persisting one media message in `worker/media.ts`
 * (`persistBaileysInboundMedia`). On success it carries the durable
 * `/api/media/...` ref + MIME; on failure the placeholder text + error
 * columns and null media fields.
 */
export interface BaileysMediaResolution {
  mediaUrl: string | null
  mediaType: string | null
  contentText?: string | null
  errorCode?: number | null
  errorTitle?: string | null
  errorDetails?: string | null
  fileName?: string | null
}

export interface BaileysEventContext {
  accountId: string
  configOwnerUserId: string
  /** Media resolution for the message, when it carried media. */
  media?: BaileysMediaResolution | null
  /** Per-message media resolutions keyed by provider message id, for
   *  batches that mix text and media (worker `messages.upsert`). */
  mediaByMessageId?: Record<string, BaileysMediaResolution> | null
  /** Stored `interactive_payload` of the quoted message, when the
   *  customer replied to a numbered-text fallback with a number. */
  quotedInteractivePayload?: InteractiveMessagePayload | null
  /** Per-quoted-message `interactive_payload` map keyed by the quoted
   *  message's provider id (`contextInfo.stanzaId`). */
  quotedInteractivePayloadByStanzaId?: Record<
    string,
    InteractiveMessagePayload
  > | null
  /** Last outbound interactive/numbered prompt for the sender's chat,
   *  keyed by the inbound provider message id (unquoted numeric replies). */
  interactivePayloadByMessageId?: Record<
    string,
    InteractiveMessagePayload
  > | null
  /** Clock override (unix ms) for tests. */
  now?: () => number
  /** Process `append` upserts (offline backlog + own echoes) too. */
  includeAppend?: boolean
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nowSeconds(ctx: BaileysEventContext): number {
  return Math.floor((ctx.now?.() ?? Date.now()) / 1000)
}

function unixSeconds(value: unknown, ctx: BaileysEventContext): number {
  const n = toFiniteNumber(value)
  if (n === null || n <= 0) return nowSeconds(ctx)
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n)
}

function normalizeKey(
  key: BaileysMessageKeyLike | null | undefined,
  id: string
): ProviderMessageKey | null {
  const remoteJid = trimmed(key?.remoteJid)
  if (!remoteJid) return null
  return normalizeProviderMessageKey({
    remoteJid,
    id,
    fromMe: key?.fromMe === true,
    ...(trimmed(key?.participant) ? { participant: key?.participant } : {}),
  })
}

function contextInfoFor(
  content: Record<string, unknown>,
  contentKey: string
): unknown {
  const payload = asRecord(content[contentKey])
  return asRecord(payload?.contextInfo) ?? null
}

interface ResolvedMediaFields {
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  errorCode: number | null
  errorTitle: string | null
  errorDetails: string | null
}

function resolveMediaFields(
  info: BaileysMediaInfo,
  media: BaileysMediaResolution | null | undefined
): ResolvedMediaFields {
  const defaultCaption = defaultMediaCaption(info)
  if (media) {
    return {
      contentText: media.contentText ?? defaultCaption,
      mediaUrl: media.mediaUrl ?? null,
      mediaType: media.mediaType ?? null,
      errorCode: media.errorCode ?? null,
      errorTitle: media.errorTitle ?? null,
      errorDetails: media.errorDetails ?? null,
    }
  }
  const placeholder = mediaPlaceholder(info.rawType, 'missing_media')
  return {
    contentText: combineCaptionAndPlaceholder(defaultCaption, placeholder.contentText),
    mediaUrl: null,
    mediaType: null,
    errorCode: placeholder.errorCode,
    errorTitle: placeholder.errorTitle,
    errorDetails: placeholder.errorDetails,
  }
}

/**
 * Translate one Baileys message (from `messages.upsert`) into a
 * normalized inbound message event. Returns null for messages that must
 * be ignored: missing key/chat, `fromMe` echoes, groups/status/
 * newsletters, protocol (edit/revoke) and reaction messages.
 */
export function normalizeBaileysMessage(
  message: BaileysMessageLike,
  ctx: BaileysEventContext
): NormalizedInboundMessageEvent | null {
  const key = message.key
  const id = trimmed(key?.id)
  const remoteJidRaw = trimmed(key?.remoteJid)
  if (!id || !remoteJidRaw) return null
  if (key?.fromMe === true) return null
  if (isIgnoredInboundChatJid(remoteJidRaw)) return null

  const content = unwrapBaileysContent(message.message)
  if (!content) return null
  const contentKey = getBaileysContentKey(content)
  if (!contentKey) return null
  if (contentKey === 'protocolMessage' || contentKey === 'reactionMessage') {
    return null
  }

  const contextInfo = contextInfoFor(content, contentKey)
  const quote = providerKeyFromContextInfo(contextInfo, remoteJidRaw)
  const identity = resolveBaileysIdentity({
    remoteJid: remoteJidRaw,
    participant: key?.participant,
    remoteJidAlt: key?.remoteJidAlt,
    participantAlt: key?.participantAlt,
    pushName: message.pushName,
    username: key?.participantUsername ?? key?.remoteJidUsername,
  })

  const base = {
    kind: 'message' as const,
    provider: 'baileys' as const,
    accountId: ctx.accountId,
    configOwnerUserId: ctx.configOwnerUserId,
    providerMessageId: id,
    providerMessageKey: normalizeKey(key, id) ?? undefined,
    timestamp: unixSeconds(message.messageTimestamp, ctx),
    identity,
    replyToProviderMessageId: quote.replyToProviderMessageId,
    replyToParticipant: quote.replyToParticipant,
  }

  const build = (
    fields: Partial<
      Pick<
        NormalizedInboundMessageEvent,
        | 'rawType'
        | 'contentType'
        | 'contentText'
        | 'mediaUrl'
        | 'mediaType'
        | 'interactiveReplyId'
        | 'errorCode'
        | 'errorTitle'
        | 'errorDetails'
      >
    >
  ): NormalizedInboundMessageEvent => ({
    ...base,
    rawType: fields.rawType ?? 'text',
    contentType: fields.contentType ?? 'text',
    contentText: fields.contentText ?? null,
    mediaUrl: fields.mediaUrl ?? null,
    mediaType: fields.mediaType ?? null,
    interactiveReplyId: fields.interactiveReplyId ?? null,
    errorCode: fields.errorCode ?? null,
    errorTitle: fields.errorTitle ?? null,
    errorDetails: fields.errorDetails ?? null,
  })

  // --- Text -----------------------------------------------------------
  let text: string | null = null
  if (contentKey === 'conversation') {
    text = typeof content.conversation === 'string' ? content.conversation : null
  } else if (contentKey === 'extendedTextMessage') {
    const payload = asRecord(content.extendedTextMessage)
    text = typeof payload?.text === 'string' ? payload.text : null
  }

  if (contentKey === 'conversation' || contentKey === 'extendedTextMessage') {
    const body = text && text.length > 0 ? text : null
    // Numeric reply to a numbered-text interactive fallback (we only
    // treat it as an interactive reply when the quoted message carried
    // an interactive payload — a bare "2" in a normal chat stays text).
    const quotedPayload =
      (quote.replyToProviderMessageId
        ? ctx.quotedInteractivePayloadByStanzaId?.[
            quote.replyToProviderMessageId
          ]
        : null) ?? ctx.quotedInteractivePayload
    // Bare numeric replies use the last outbound interactive/numbered
    // prompt tracked for this chat (within its active window).
    const promptPayload =
      quotedPayload ?? ctx.interactivePayloadByMessageId?.[id] ?? null
    if (body && promptPayload) {
      const parsed = parseNumberedInteractiveReply(body, promptPayload)
      if (parsed) {
        return build({
          rawType: 'interactive',
          contentType: 'interactive',
          contentText: parsed.title,
          interactiveReplyId: parsed.id,
        })
      }
    }
    return build({ rawType: 'text', contentType: 'text', contentText: body })
  }

  // --- Media ----------------------------------------------------------
  const mediaInfo = mediaInfoFromContent(content)
  if (mediaInfo) {
    const media = ctx.mediaByMessageId?.[id] ?? ctx.media
    const resolved = resolveMediaFields(mediaInfo, media)
    return build({
      rawType: mediaInfo.rawType,
      contentType: mediaInfo.contentType,
      contentText: resolved.contentText,
      mediaUrl: resolved.mediaUrl,
      mediaType: resolved.mediaType,
      errorCode: resolved.errorCode,
      errorTitle: resolved.errorTitle,
      errorDetails: resolved.errorDetails,
    })
  }

  // --- Location -------------------------------------------------------
  if (contentKey === 'locationMessage') {
    const loc = asRecord(content.locationMessage) ?? {}
    const lat = loc.degreesLatitude
    const lng = loc.degreesLongitude
    const coords =
      typeof lat === 'number' && typeof lng === 'number' ? `${lat},${lng}` : null
    const locationText = [trimmed(loc.name), trimmed(loc.address), coords]
      .filter(Boolean)
      .join(' - ')
    return build({
      rawType: 'location',
      contentType: 'location',
      contentText: locationText || null,
    })
  }

  // --- Interactive responses -----------------------------------------
  const interactive = normalizeBaileysInteractiveResponse(content)
  if (interactive) {
    return build({
      rawType: 'interactive',
      contentType: 'interactive',
      contentText: interactive.title,
      interactiveReplyId: interactive.id,
    })
  }

  // --- Unsupported ----------------------------------------------------
  return build({
    rawType: contentKey,
    contentType: 'text',
    contentText: `[Unsupported message type: ${contentKey}]`,
  })
}

/**
 * Translate one `messages.upsert` batch. `notify` batches are live
 * messages; `append` batches are history/offline/own-device echoes and
 * are skipped unless `ctx.includeAppend` is true.
 */
export function normalizeBaileysUpsert(
  event: { messages?: readonly BaileysMessageLike[] | null; type?: string | null },
  ctx: BaileysEventContext
): NormalizedInboundEvent[] {
  if (event.type && event.type !== 'notify' && !ctx.includeAppend) return []
  const events: NormalizedInboundEvent[] = []
  for (const message of event.messages ?? []) {
    const normalized = normalizeBaileysMessage(message, ctx)
    if (normalized) events.push(normalized)
  }
  return events
}

/**
 * Translate one `messages.reaction` entry into a normalized reaction
 * event. The outer `key` is the target message; `reaction.key` is the
 * reaction's own message key (sender + `fromMe`). Our own reactions
 * (`fromMe`) are ignored — business reactions are mirrored locally by
 * the react route. Empty `text` is a reaction removal.
 */
export function normalizeBaileysReaction(
  input: BaileysReactionLike,
  ctx: BaileysEventContext
): NormalizedInboundReactionEvent | null {
  const targetId = trimmed(input.key?.id)
  const targetChat = trimmed(input.key?.remoteJid)
  if (!targetId || !targetChat) return null
  if (isIgnoredInboundChatJid(targetChat)) return null

  const reaction = input.reaction
  const reactionKey = reaction?.key
  if (reactionKey?.fromMe === true) return null
  const senderChat = trimmed(reactionKey?.remoteJid) || targetChat
  const senderParticipant = trimmed(reactionKey?.participant)
  if (isIgnoredInboundChatJid(senderParticipant || senderChat)) return null

  const identity = resolveBaileysIdentity({
    remoteJid: senderChat,
    participant: senderParticipant || null,
    remoteJidAlt: reactionKey?.remoteJidAlt,
    participantAlt: reactionKey?.participantAlt,
    username: reactionKey?.participantUsername ?? reactionKey?.remoteJidUsername,
  })

  const rawEmoji = typeof reaction?.text === 'string' ? reaction.text : ''
  const emoji = rawEmoji.trim() === '' ? '' : rawEmoji
  const timestamp =
    reaction?.senderTimestampMs !== undefined
      ? unixSeconds(reaction.senderTimestampMs, ctx)
      : nowSeconds(ctx)

  const reactionId =
    trimmed(reactionKey?.id) ||
    `reaction:${targetId}:${identity.lid ?? identity.phone ?? identity.jid ?? 'unknown'}`
  const providerMessageKey = normalizeKey(reactionKey, reactionId)

  return {
    kind: 'reaction',
    provider: 'baileys',
    accountId: ctx.accountId,
    configOwnerUserId: ctx.configOwnerUserId,
    providerMessageId: reactionId,
    ...(providerMessageKey ? { providerMessageKey } : {}),
    timestamp,
    identity,
    targetProviderMessageId: targetId,
    emoji,
  }
}

/** Translate a `messages.reaction` batch, skipping ignored entries. */
export function normalizeBaileysReactionBatch(
  events: readonly BaileysReactionLike[] | null | undefined,
  ctx: BaileysEventContext
): NormalizedInboundReactionEvent[] {
  const normalized: NormalizedInboundReactionEvent[] = []
  for (const event of events ?? []) {
    const reaction = normalizeBaileysReaction(event, ctx)
    if (reaction) normalized.push(reaction)
  }
  return normalized
}
