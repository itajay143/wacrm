/**
 * Baileys event normalizer (Phase 2: text only).
 *
 * Translates `messages.upsert` payloads into the provider-neutral
 * `NormalizedInboundEvent` shapes from `src/lib/whatsapp/events.ts`, so
 * the worker can hand them to the app's shared inbound pipeline
 * (`/api/internal/whatsapp/events`) exactly like the Meta webhook does.
 *
 * Scope for this phase:
 * - live `notify` messages only (`append` history is ignored)
 * - direct chats only: groups, status broadcasts and newsletters are
 *   filtered out (current product scope)
 * - `fromMe` echoes are ignored — outbound rows are persisted by the
 *   send path
 * - text messages (`conversation` + `extendedTextMessage`) are emitted
 *   with their content; other kinds become a text placeholder whose
 *   `rawType` drives the `[image]`-style conversation preview until
 *   Phase 3 adds media download and content mapping
 * - LID/PN identity: a phone-number JID (or `remoteJidAlt` when the
 *   chat is addressed by LID) fills `identity.phone`; a LID-only sender
 *   is keyed on `identity.waUserId` with its full `...@lid` JID so the
 *   contact still dedupes. Phase 3 adds dedicated JID/LID columns and
 *   LID send-target resolution.
 */

import {
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  jidNormalizedUser,
  normalizeMessageContent,
  type BaileysEventMap,
  type WAMessage,
  type WAMessageKey,
} from 'baileys'

import type {
  NormalizedContentType,
  NormalizedInboundMessageEvent,
  ProviderMessageKey,
} from '../src/lib/whatsapp/events'

export interface NormalizeContext {
  accountId: string
  configOwnerUserId: string
  /** Test seam — defaults to Date.now(). */
  nowMs?: () => number
}

const PN_SUFFIX = '@s.whatsapp.net'
const LID_SUFFIX = '@lid'

function isDirectChat(jid: string): boolean {
  if (!jid) return false
  if (isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)) return false
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) {
    return false
  }
  return jid.endsWith(PN_SUFFIX) || jid.endsWith(LID_SUFFIX)
}

function jidUser(jid: string): string {
  const normalized = jidNormalizedUser(jid) || jid
  const at = normalized.indexOf('@')
  return at === -1 ? normalized : normalized.slice(0, at)
}

function phoneDigitsFromJid(jid: string | undefined | null): string {
  if (!jid) return ''
  if (!jid.endsWith(PN_SUFFIX)) return ''
  const user = jidUser(jid)
  return /^\d{5,20}$/.test(user) ? user : ''
}

function toProviderMessageKey(key: WAMessageKey): ProviderMessageKey | null {
  if (!key.id || !key.remoteJid) return null
  const normalized: ProviderMessageKey = {
    remoteJid: key.remoteJid,
    id: key.id,
    fromMe: Boolean(key.fromMe),
  }
  if (key.participant) normalized.participant = key.participant
  return normalized
}

function toUnixSeconds(value: unknown, fallbackMs: number): number {
  if (value === null || value === undefined) return Math.floor(fallbackMs / 1000)
  // protobufjs Long or number; Number(Long) works via valueOf/toString.
  const asNumber =
    typeof value === 'object' && value !== null && 'toNumber' in value
      ? (value as { toNumber: () => number }).toNumber()
      : Number(value)
  if (!Number.isFinite(asNumber) || asNumber <= 0) {
    return Math.floor(fallbackMs / 1000)
  }
  return Math.floor(asNumber)
}

const MEDIA_RAW_TYPES: Record<string, string> = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker',
  locationMessage: 'location',
  contactMessage: 'contact',
  contactsArrayMessage: 'contacts',
  protocolMessage: 'protocol',
  buttonsResponseMessage: 'interactive',
  listResponseMessage: 'interactive',
  templateButtonReplyMessage: 'interactive',
}

interface ExtractedContent {
  contentType: NormalizedContentType
  contentText: string | null
  rawType: string
  replyToProviderMessageId: string | null
}

function extractContent(message: WAMessage): ExtractedContent {
  const content = normalizeMessageContent(message.message ?? undefined)
  const type = getContentType(content)

  if (type === 'conversation' && typeof content?.conversation === 'string') {
    return {
      contentType: 'text',
      contentText: content.conversation,
      rawType: 'text',
      replyToProviderMessageId: null,
    }
  }

  if (type === 'extendedTextMessage') {
    const extended = content?.extendedTextMessage
    const contextInfo = extended?.contextInfo
    return {
      contentType: 'text',
      contentText: typeof extended?.text === 'string' ? extended.text : '',
      rawType: 'text',
      replyToProviderMessageId: contextInfo?.stanzaId ?? null,
    }
  }

  const rawType = (type && MEDIA_RAW_TYPES[type]) || 'unsupported'
  return {
    contentType: 'text',
    contentText: null,
    rawType,
    replyToProviderMessageId: null,
  }
}

/**
 * Normalize one Baileys message. Returns null when the message is out of
 * scope for the CRM (fromMe echo, group/status/newsletter, missing key).
 */
export function normalizeBaileysMessage(
  message: WAMessage,
  context: NormalizeContext
): NormalizedInboundMessageEvent | null {
  const key = message.key
  if (!key || !key.id || !key.remoteJid) return null
  if (key.fromMe) return null
  if (!isDirectChat(key.remoteJid)) return null

  const nowMs = (context.nowMs ?? Date.now)()

  // Prefer the phone-number form of the chat. When WhatsApp addresses the
  // chat by LID, `remoteJidAlt` carries the PN JID; a LID-only sender is
  // keyed on its full LID JID in wa_user_id so contact dedupe still works.
  const normalizedRemoteJid = jidNormalizedUser(key.remoteJid) || key.remoteJid
  const altJid = key.remoteJidAlt ?? undefined
  const phone =
    phoneDigitsFromJid(normalizedRemoteJid) || phoneDigitsFromJid(altJid)
  const waUserId = phone
    ? null
    : normalizedRemoteJid.endsWith(LID_SUFFIX)
      ? normalizedRemoteJid
      : null

  if (!phone && !waUserId) return null

  const extracted = extractContent(message)
  const providerMessageKey = toProviderMessageKey(key)
  if (!providerMessageKey) return null

  return {
    kind: 'message',
    provider: 'baileys',
    accountId: context.accountId,
    configOwnerUserId: context.configOwnerUserId,
    providerMessageId: key.id,
    providerMessageKey,
    timestamp: toUnixSeconds(message.messageTimestamp, nowMs),
    rawType: extracted.rawType,
    contentType: extracted.contentType,
    identity: {
      phone,
      waUserId,
      waParentUserId: null,
      waUsername: key.remoteJidUsername ?? null,
      name: message.pushName?.trim() ?? '',
    },
    contentText: extracted.contentText,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
    replyToProviderMessageId: extracted.replyToProviderMessageId,
    raw: undefined,
  }
}

/**
 * Normalize a `messages.upsert` event. Only live `notify` upserts are
 * processed; `append` history batches are ignored (history sync is off).
 */
export function normalizeMessagesUpsert(
  upsert: BaileysEventMap['messages.upsert'],
  context: NormalizeContext
): NormalizedInboundMessageEvent[] {
  if (!upsert || upsert.type !== 'notify') return []
  const events: NormalizedInboundMessageEvent[] = []
  for (const message of upsert.messages ?? []) {
    const event = normalizeBaileysMessage(message, context)
    if (event) events.push(event)
  }
  return events
}
