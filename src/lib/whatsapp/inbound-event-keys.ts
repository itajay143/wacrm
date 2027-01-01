/**
 * Deterministic dedupe and ordering keys for normalized inbound events.
 *
 * Shared by the worker's durable event outbox (migration 087) and the
 * app's internal events route, so both sides compute the exact same
 * `dedupe_key` and `chat_key` for a given event:
 *
 * - `dedupe_key` makes worker retries and crash replays idempotent: the
 *   outbox row is unique on it, and the route records a processed row
 *   under the same key before acknowledging the event.
 * - `chat_key` partitions the outbox so delivery preserves ordering per
 *   account/chat (a later message never overtakes an earlier one in the
 *   same chat), while different chats proceed independently.
 */

import type { NormalizedInboundEvent } from './events'

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function chatIdentityForEvent(event: NormalizedInboundEvent): string {
  if (event.kind === 'status') {
    return `${event.accountId ?? 'none'}:status:${event.providerMessageId}`
  }
  const identity = event.identity
  const chat =
    trimmed(identity.phone) ||
    trimmed(identity.lid) ||
    trimmed(identity.jid) ||
    trimmed(event.providerMessageKey?.remoteJid) ||
    trimmed(event.identity.waUserId) ||
    event.providerMessageId
  return `${event.accountId}:${chat}`
}

export function inboundEventOrderKey(event: NormalizedInboundEvent): string {
  return chatIdentityForEvent(event)
}

export function inboundEventDedupeKey(event: NormalizedInboundEvent): string {
  if (event.kind === 'status') {
    return [
      'status',
      event.accountId ?? 'none',
      event.providerMessageId,
      event.status,
      String(event.timestamp),
    ].join(':')
  }
  if (event.kind === 'reaction') {
    return [
      'reaction',
      event.accountId,
      chatIdentityForEvent(event),
      event.providerMessageId,
      event.targetProviderMessageId,
      event.emoji,
      String(event.timestamp),
    ].join(':')
  }
  return [
    'message',
    event.accountId,
    chatIdentityForEvent(event),
    event.providerMessageId,
  ].join(':')
}
