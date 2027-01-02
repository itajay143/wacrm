/**
 * Normalized inbound WhatsApp events.
 *
 * The WhatsApp Web (Baileys) event normalizer translates Baileys
 * payloads into these shapes, so `inbound-pipeline.ts` owns
 * contact/conversation resolution, message persistence, flows,
 * automations, AI replies and public webhooks exactly once.
 */

import type { WaIdentity } from './wa-identity'

/** Baileys message key — the address of a message for later replies,
 *  reactions, edits and revokes. */
export interface ProviderMessageKey {
  remoteJid: string
  id: string
  fromMe: boolean
  participant?: string
}

/** The `content_type` values the `messages` table accepts (migration 010
 *  added `interactive`). */
export type NormalizedContentType =
  | 'text'
  | 'image'
  | 'document'
  | 'audio'
  | 'video'
  | 'location'
  | 'template'
  | 'interactive'

export interface NormalizedInboundMessageEvent {
  kind: 'message'
  /** Tenant. Drives every contact / conversation lookup and the engines'
   *  active-row dispatch. */
  accountId: string
  /** Sender-of-record for inserts that need a NOT NULL user_id FK
   *  (contacts, conversations) — the admin who saved the config. */
  configOwnerUserId: string
  /** Provider-assigned message id (the Baileys key id). */
  providerMessageId: string
  /** Baileys message key. */
  providerMessageKey?: ProviderMessageKey
  /** Unix seconds, as the provider reported it. */
  timestamp: number
  /** Provider's raw content type. Only used for the `[<type>]`
   *  conversation-preview fallback. */
  rawType: string
  /** The `content_type` stored on the messages row. */
  contentType: NormalizedContentType
  identity: WaIdentity
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /** Stable id of the tapped button / list row, when this is an
   *  interactive reply. */
  interactiveReplyId: string | null
  /** Provider reason for a message it could not hand over. */
  errorCode: number | null
  errorTitle: string | null
  errorDetails: string | null
  /** Provider id of the quoted message, when this is a swipe-reply. */
  replyToProviderMessageId?: string | null
  /** Sender of the quoted message (`contextInfo.participant`), when the
   *  provider supplies it (Baileys). */
  replyToParticipant?: string | null
  /** Click-to-WhatsApp referral payload; captured first-touch. */
  referral?: unknown
  raw?: unknown
}

export interface NormalizedInboundReactionEvent {
  kind: 'reaction'
  accountId: string
  configOwnerUserId: string
  providerMessageId: string
  providerMessageKey?: ProviderMessageKey
  timestamp: number
  identity: WaIdentity
  /** Provider id of the message being reacted to. */
  targetProviderMessageId: string
  /** Single emoji, or '' to remove the reaction. */
  emoji: string
  referral?: unknown
  raw?: unknown
}

export interface NormalizedStatusFailure {
  code: number
  title: string
  details: string | null
}

export interface NormalizedStatusEvent {
  kind: 'status'
  /** Null when the status names a number that belongs to no account. */
  accountId: string | null
  providerMessageId: string
  status: string
  /** Unix seconds as the provider sent it. */
  timestamp: string | number
  failure: NormalizedStatusFailure | null
  raw?: unknown
}

export type NormalizedInboundEvent =
  | NormalizedInboundMessageEvent
  | NormalizedInboundReactionEvent
  | NormalizedStatusEvent
