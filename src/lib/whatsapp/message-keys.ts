/**
 * Provider message keys for replies/quotes and reactions.
 *
 * WhatsApp Web (Baileys) messages are addressed by a key
 * `{ remoteJid, id, fromMe, participant? }` (migration 080 stores it in
 * `messages.whatsapp_message_key`,
 * with `messages.message_id` still holding the key's id so every
 * existing lookup and the public API contract are unchanged).
 *
 * Quote context (`contextInfo.stanzaId` / `contextInfo.participant`) and
 * reaction targets arrive as provider ids/keys. These helpers normalize
 * stored keys and look a target message up first by `message_id` and
 * then by `whatsapp_message_key->>id`, so a target resolves even when
 * its id lives only in the key column.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { ProviderMessageKey } from './events'
import type { ProviderSendPartResult } from './send-result'
import type { InteractiveMessagePayload } from './interactive'
import { normalizeJid } from './jid'

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Validate and canonicalize a Baileys message key (stored JSON or live
 * `WAMessageKey`). Returns null unless it carries both a non-empty `id`
 * and `remoteJid`.
 */
export function normalizeProviderMessageKey(
  value: unknown
): ProviderMessageKey | null {
  const record = asRecord(value)
  if (!record) return null
  const id = trimmed(record.id)
  if (!id) return null
  const remoteRaw = trimmed(record.remoteJid)
  const remoteJid = remoteRaw ? normalizeJid(remoteRaw) || remoteRaw : ''
  if (!remoteJid) return null
  const participantRaw = trimmed(record.participant)
  const participant = participantRaw
    ? normalizeJid(participantRaw) || participantRaw
    : undefined
  return {
    remoteJid,
    id,
    fromMe: record.fromMe === true,
    ...(participant ? { participant } : {}),
  }
}

export interface QuotedContextResolution {
  /** Provider id of the quoted message (`contextInfo.stanzaId`). */
  replyToProviderMessageId: string | null
  /** Sender of the quoted message in groups (`contextInfo.participant`). */
  replyToParticipant: string | null
  /** Key of the quoted message when a chat JID is known. */
  quotedKey: ProviderMessageKey | null
}

/**
 * Read Baileys `contextInfo` into the quote fields the inbound pipeline
 * consumes. `stanzaId` becomes `reply_to_message_id` after lookup;
 * `participant` is carried alongside for group-style addressing.
 */
export function providerKeyFromContextInfo(
  contextInfo: unknown,
  chatJid: string | null | undefined
): QuotedContextResolution {
  const record = asRecord(contextInfo)
  const stanzaId = trimmed(record?.stanzaId)
  const participantRaw = trimmed(record?.participant)
  const participant = participantRaw
    ? normalizeJid(participantRaw) || participantRaw
    : null
  if (!stanzaId) {
    return {
      replyToProviderMessageId: null,
      replyToParticipant: participant,
      quotedKey: null,
    }
  }
  const chat = normalizeJid(chatJid) || trimmed(chatJid)
  const quotedKey: ProviderMessageKey | null = chat
    ? {
        remoteJid: chat,
        id: stanzaId,
        // Unknown from contextInfo alone; lookups match on the id.
        fromMe: false,
        ...(participant ? { participant } : {}),
      }
    : null
  return {
    replyToProviderMessageId: stanzaId,
    replyToParticipant: participant,
    quotedKey,
  }
}

/**
 * Normalize persisted multi-part template results (`messages.whatsapp_message_parts`)
 * into provider results with canonical keys. Invalid entries are dropped.
 */
export function normalizeMessageParts(value: unknown): ProviderSendPartResult[] {
  if (!Array.isArray(value)) return []
  const parts: ProviderSendPartResult[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record) continue
    const providerMessageId = trimmed(record.providerMessageId)
    if (!providerMessageId) continue
    const part: ProviderSendPartResult = { providerMessageId }
    const key = normalizeProviderMessageKey(record.key)
    if (key) part.key = key
    if (typeof record.timestamp === 'number' && Number.isFinite(record.timestamp)) {
      part.timestamp = record.timestamp
    }
    parts.push(part)
  }
  return parts
}

/**
 * Value for `messages.whatsapp_message_parts`: only multi-part sends need
 * the extra mapping (single-part sends already store their id/key in the
 * primary columns).
 */
export function storedMessageParts(value: unknown): ProviderSendPartResult[] | null {
  const parts = normalizeMessageParts(value)
  return parts.length > 1 ? parts : null
}

/** Provider ids for a multi-part send, or null for single-part/no parts. */
export function storedMessagePartIds(value: unknown): string[] | null {
  const parts = normalizeMessageParts(value)
  return parts.length > 1 ? parts.map((part) => part.providerMessageId) : null
}

export function messagePartForProviderId(
  value: unknown,
  providerMessageId: string
): ProviderSendPartResult | null {
  const id = trimmed(providerMessageId)
  if (!id) return null
  return (
    normalizeMessageParts(value).find((part) => part.providerMessageId === id) ?? null
  )
}

/** Provider message ids stored on a multi-part broadcast recipient row. */
export function normalizeProviderMessageIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  for (const item of value) {
    const id = trimmed(item)
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

export interface ProviderKeyMessageRow {
  id?: string
  message_id?: string | null
  sender_type?: string | null
  whatsapp_message_key?: unknown
  whatsapp_message_parts?: unknown
  interactive_payload?: unknown
}

/**
 * Key to quote/reply to a stored message row.
 *
 * Uses the stored `whatsapp_message_key` when present; for a row with
 * only a provider id (a Baileys row persisted before the key was
 * returned) it synthesizes the key from the chat JID
 * and `sender_type` (`fromMe` true for agent/bot messages).
 */
export function buildQuotedProviderKey(
  message: ProviderKeyMessageRow | null | undefined,
  chatJid: string | null | undefined
): ProviderMessageKey | null {
  if (!message) return null
  const stored = normalizeProviderMessageKey(message.whatsapp_message_key)
  if (stored) return stored
  const id = trimmed(message.message_id)
  const chat = normalizeJid(chatJid) || trimmed(chatJid)
  if (!id || !chat) return null
  return {
    remoteJid: chat,
    id,
    fromMe: message.sender_type !== 'customer',
  }
}

export interface ProviderKeyLookupResult {
  id: string
  message_id?: string | null
  sender_type?: string | null
  whatsapp_message_key?: unknown
  whatsapp_message_parts?: unknown
  interactive_payload?: unknown
  /** Broadcast message rows (migration 095) link back to their recipient/broadcast. */
  broadcast_id?: string | null
  broadcast_recipient_id?: string | null
}

const LOOKUP_COLUMNS =
  'id, message_id, sender_type, whatsapp_message_key, whatsapp_message_parts, interactive_payload, broadcast_id, broadcast_recipient_id'

/**
 * Resolve a provider message id to the stored message row in one
 * conversation. Tries `message_id` first (both providers store the
 * provider id there), then the Baileys key column (`whatsapp_message_key->>id`),
 * then `whatsapp_message_parts` containment for later template parts.
 * Returns null when the target was never received/stored.
 */
export async function lookupMessageByProviderId(
  db: SupabaseClient,
  args: { conversationId: string; providerMessageId: string }
): Promise<ProviderKeyLookupResult | null> {
  const providerId = trimmed(args.providerMessageId)
  if (!providerId) return null

  const { data, error } = await db
    .from('messages')
    .select(LOOKUP_COLUMNS)
    .eq('message_id', providerId)
    .eq('conversation_id', args.conversationId)
    .maybeSingle()

  if (error) {
    console.error('[message-keys] lookup by message_id failed:', error.message)
    return null
  }
  if (data) return data as ProviderKeyLookupResult

  const { data: byKey, error: keyError } = await db
    .from('messages')
    .select(LOOKUP_COLUMNS)
    .eq('whatsapp_message_key->>id', providerId)
    .eq('conversation_id', args.conversationId)
    .maybeSingle()

  if (keyError) {
    console.error(
      '[message-keys] lookup by whatsapp_message_key failed:',
      keyError.message
    )
    return null
  }
  if (byKey) return byKey as ProviderKeyLookupResult

  const { data: byPart, error: partError } = await db
    .from('messages')
    .select(LOOKUP_COLUMNS)
    .contains('whatsapp_message_parts', [{ providerMessageId: providerId }])
    .eq('conversation_id', args.conversationId)
    .maybeSingle()

  if (partError) {
    console.error(
      '[message-keys] lookup by whatsapp_message_parts failed:',
      partError.message
    )
    return null
  }
  return (byPart as ProviderKeyLookupResult | null) ?? null
}

/** Narrow a stored `messages.interactive_payload` JSONB back to the payload shape. */
export function storedInteractivePayload(
  row: { interactive_payload?: unknown } | null | undefined
): InteractiveMessagePayload | null {
  const value = row?.interactive_payload
  const record = asRecord(value)
  if (!record) return null
  if (record.kind === 'buttons' && typeof record.body === 'string' && Array.isArray(record.buttons)) {
    return value as InteractiveMessagePayload
  }
  if (
    record.kind === 'list' &&
    typeof record.body === 'string' &&
    Array.isArray(record.sections)
  ) {
    return value as InteractiveMessagePayload
  }
  return null
}
