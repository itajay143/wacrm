import { createHash, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/flows/admin-client'
import { inboundEventDedupeKey } from '@/lib/whatsapp/inbound-event-keys'
import {
  lookupInboundEventStatus,
  recordInboundEventProcessed,
} from '@/lib/whatsapp/inbound-event-store'
import { processInboundEvent } from '@/lib/whatsapp/inbound-pipeline'
import type { NormalizedInboundEvent } from '@/lib/whatsapp/events'

export const maxDuration = 60

const MAX_BODY_BYTES = 1024 * 1024
const MAX_EVENTS = 200

function safeEqual(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

function extractSecret(request: Request): string | null {
  const auth = request.headers.get('authorization')
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (match) return match[1].trim()
  }
  const direct = request.headers.get('x-worker-secret')
  return direct?.trim() || null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isProviderMessageKey(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (typeof value.remoteJid !== 'string' || !value.remoteJid) return false
  if (typeof value.id !== 'string' || !value.id) return false
  if (typeof value.fromMe !== 'boolean') return false
  if (
    value.participant !== undefined &&
    value.participant !== null &&
    typeof value.participant !== 'string'
  ) {
    return false
  }
  return true
}

function isStatusFailure(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (typeof value.code !== 'number' || !Number.isFinite(value.code)) return false
  if (typeof value.title !== 'string') return false
  if (value.details !== null && typeof value.details !== 'string') return false
  return true
}

function isOptionalStringOrNull(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string'
}

const MESSAGE_CONTENT_TYPES = new Set([
  'text',
  'image',
  'document',
  'audio',
  'video',
  'location',
  'template',
  'interactive',
])

function validateIdentity(value: Record<string, unknown>): string | null {
  if (value.phone !== undefined && typeof value.phone !== 'string') {
    return 'identity.phone must be a string'
  }
  if (value.name !== undefined && typeof value.name !== 'string') {
    return 'identity.name must be a string'
  }
  for (const field of [
    'waUserId',
    'waParentUserId',
    'waUsername',
    'jid',
    'lid',
  ] as const) {
    if (!isOptionalStringOrNull(value[field])) {
      return `identity.${field} must be a string or null`
    }
  }
  return null
}

function isNumericTimestamp(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0
  }
  return false
}

function validateEvent(value: unknown): string | null {
  if (!isRecord(value)) return 'event must be an object'
  const kind = value.kind
  if (kind !== 'message' && kind !== 'reaction' && kind !== 'status') {
    return 'event.kind must be message, reaction or status'
  }
  if (value.provider !== 'baileys') {
    return 'event.provider must be baileys'
  }
  if (kind === 'status') {
    if (typeof value.providerMessageId !== 'string' || !value.providerMessageId) {
      return 'status event needs providerMessageId'
    }
    if (typeof value.status !== 'string' || !value.status) {
      return 'status event needs status'
    }
    if (value.accountId !== null && typeof value.accountId !== 'string') {
      return 'status event accountId must be a string or null'
    }
    if (
      value.failure !== undefined &&
      value.failure !== null &&
      !isStatusFailure(value.failure)
    ) {
      return 'status event failure must be { code, title, details }'
    }
    if (!isNumericTimestamp(value.timestamp)) {
      return 'status event needs a numeric timestamp'
    }
    return null
  }
  if (typeof value.accountId !== 'string' || !value.accountId) {
    return `${kind} event needs accountId`
  }
  if (
    typeof value.configOwnerUserId !== 'string' ||
    !value.configOwnerUserId
  ) {
    return `${kind} event needs configOwnerUserId`
  }
  if (typeof value.providerMessageId !== 'string' || !value.providerMessageId) {
    return `${kind} event needs providerMessageId`
  }
  if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) {
    return `${kind} event needs a numeric timestamp`
  }
  if (!isRecord(value.identity)) {
    return `${kind} event needs identity`
  }
  const identityError = validateIdentity(value.identity)
  if (identityError) {
    return `${kind} event ${identityError}`
  }
  if (
    value.providerMessageKey !== undefined &&
    value.providerMessageKey !== null &&
    !isProviderMessageKey(value.providerMessageKey)
  ) {
    return `${kind} event providerMessageKey is malformed`
  }
  if (kind === 'reaction') {
    if (
      typeof value.targetProviderMessageId !== 'string' ||
      !value.targetProviderMessageId
    ) {
      return 'reaction event needs targetProviderMessageId'
    }
    if (typeof value.emoji !== 'string') return 'reaction event needs emoji'
  }
  if (kind === 'message') {
    if (typeof value.contentType !== 'string') {
      return 'message event needs contentType'
    }
    if (!MESSAGE_CONTENT_TYPES.has(value.contentType)) {
      return 'message event contentType is not supported'
    }
    if (typeof value.rawType !== 'string') return 'message event needs rawType'
    if (!isOptionalStringOrNull(value.contentText)) {
      return 'message event contentText must be a string or null'
    }
    if (!isOptionalStringOrNull(value.mediaUrl)) {
      return 'message event mediaUrl must be a string or null'
    }
    if (!isOptionalStringOrNull(value.mediaType)) {
      return 'message event mediaType must be a string or null'
    }
    if (!isOptionalStringOrNull(value.interactiveReplyId)) {
      return 'message event interactiveReplyId must be a string or null'
    }
    if (!isOptionalStringOrNull(value.replyToProviderMessageId)) {
      return 'message event replyToProviderMessageId must be a string or null'
    }
    if (!isOptionalStringOrNull(value.replyToParticipant)) {
      return 'message event replyToParticipant must be a string or null'
    }
    if (
      value.errorCode !== undefined &&
      value.errorCode !== null &&
      (typeof value.errorCode !== 'number' || !Number.isFinite(value.errorCode))
    ) {
      return 'message event errorCode must be a number or null'
    }
    if (!isOptionalStringOrNull(value.errorTitle)) {
      return 'message event errorTitle must be a string or null'
    }
    if (!isOptionalStringOrNull(value.errorDetails)) {
      return 'message event errorDetails must be a string or null'
    }
  }
  return null
}

/**
 * POST /api/internal/whatsapp/events
 *
 * Worker → app callback for normalized inbound events. Authenticated
 * with WHATSAPP_WORKER_SECRET (constant-time compare); the worker is the
 * only caller and retries non-2xx responses with backoff. Processing is
 * idempotent: the inbound pipeline upserts on (conversation_id,
 * message_id) with ON CONFLICT DO NOTHING.
 */
export async function POST(request: Request) {
  const expected = process.env.WHATSAPP_WORKER_SECRET?.trim()
  if (!expected) {
    return NextResponse.json(
      { error: 'Worker events endpoint is not configured' },
      { status: 503 }
    )
  }
  const provided = extractSecret(request)
  if (!provided || !safeEqual(provided, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let raw: string
  try {
    raw = await request.text()
  } catch {
    return NextResponse.json({ error: 'Could not read request body' }, { status: 400 })
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 })
  }

  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  if (!isRecord(body) || !Array.isArray(body.events)) {
    return NextResponse.json(
      { error: 'Body must be { events: [...] }' },
      { status: 400 }
    )
  }
  if (body.events.length > MAX_EVENTS) {
    return NextResponse.json(
      { error: `At most ${MAX_EVENTS} events per request` },
      { status: 400 }
    )
  }

  const events: NormalizedInboundEvent[] = []
  for (let i = 0; i < body.events.length; i++) {
    const invalid = validateEvent(body.events[i])
    if (invalid) {
      return NextResponse.json(
        { error: `events[${i}]: ${invalid}` },
        { status: 400 }
      )
    }
    events.push(body.events[i] as NormalizedInboundEvent)
  }

  const db = supabaseAdmin()
  let processed = 0
  const failed: Array<{ index: number; error: string }> = []
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    const dedupeKey = inboundEventDedupeKey(event)
    try {
      // Persistent per-event idempotency: a retried delivery whose row is
      // already processed (or dead-lettered as poison) is acknowledged
      // without re-running messages/side effects.
      const existing = await lookupInboundEventStatus(db, dedupeKey)
      if (
        existing &&
        (existing.status === 'processed' || existing.status === 'dead_letter')
      ) {
        processed += 1
        continue
      }
      await processInboundEvent(db, event)
      processed += 1
      await recordInboundEventProcessed(db, event, dedupeKey)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[internal/whatsapp/events] processing failed:', {
        index: i,
        kind: event.kind,
        providerMessageId: event.providerMessageId,
        error: message,
      })
      // Keep processing later events: a single poison event must not
      // drop valid events that shared its batch. The worker retries only
      // the failed indexes (or dead-letters them after max attempts).
      failed.push({ index: i, error: 'Event processing failed' })
    }
  }

  if (failed.length > 0) {
    return NextResponse.json({ ok: true, processed, failed })
  }
  return NextResponse.json({ ok: true, processed })
}
