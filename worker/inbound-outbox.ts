/**
 * Durable inbound event outbox store (migration 088).
 *
 * The worker persists normalized inbound events into
 * `whatsapp_inbound_events` before delivery, then claims pending rows
 * with a lease (ordered per account/chat), marks them processed or
 * schedules a backoff retry, dead-letters poison/exhausted events, and
 * prunes old processed/dead-letter rows. All state lives in Postgres so
 * queued events survive worker and app restarts.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import {
  inboundEventDedupeKey,
  inboundEventOrderKey,
} from '../src/lib/whatsapp/inbound-event-keys'
import type { WorkerLogger } from './logger'

export type InboundEventStatus =
  | 'pending'
  | 'processing'
  | 'processed'
  | 'dead_letter'

export type InboundEventCompletionStatus = 'processed' | 'pending' | 'dead_letter'

export interface InboundEventRow {
  id: string
  seq?: number
  account_id: string | null
  event_type: 'message' | 'reaction' | 'status'
  dedupe_key: string
  chat_key: string
  payload: NormalizedInboundEvent
  status: InboundEventStatus
  attempts: number
  max_attempts: number
  available_at?: string | null
  lease_owner?: string | null
  lease_until?: string | null
  last_error?: string | null
  created_at?: string | null
  processed_at?: string | null
}

export interface InboundOutboxStore {
  persist(events: NormalizedInboundEvent[]): Promise<void>
  claim(limit: number, leaseSeconds: number): Promise<InboundEventRow[]>
  complete(
    id: string,
    status: InboundEventCompletionStatus,
    options?: { error?: string | null; retrySeconds?: number | null }
  ): Promise<boolean>
  release(id: string, error?: string | null): Promise<boolean>
  cleanup(options?: {
    processedRetentionSeconds?: number
    deadLetterRetentionSeconds?: number
    limit?: number
  }): Promise<number>
}

export interface SupabaseInboundOutboxOptions {
  supabase: SupabaseClient
  workerId: string
  maxAttempts?: number
  now?: () => number
  logger?: WorkerLogger
}

const TABLE = 'whatsapp_inbound_events'

function toFiniteInt(value: unknown, fallback: number): number {
  const parsed = typeof value === 'string' ? Number(value) : (value as number)
  return typeof parsed === 'number' && Number.isFinite(parsed)
    ? Math.trunc(parsed)
    : fallback
}

function parsePayload(value: unknown): NormalizedInboundEvent | null {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object'
        ? (parsed as NormalizedInboundEvent)
        : null
    } catch {
      return null
    }
  }
  return value && typeof value === 'object'
    ? (value as NormalizedInboundEvent)
    : null
}

export function normalizeInboundEventRow(
  raw: Record<string, unknown>
): InboundEventRow | null {
  const id = typeof raw.id === 'string' ? raw.id : ''
  const payload = parsePayload(raw.payload)
  if (!id || !payload) return null
  const kind = payload.kind
  return {
    id,
    seq: toFiniteInt(raw.seq, 0),
    account_id:
      typeof raw.account_id === 'string' ? raw.account_id : null,
    event_type:
      raw.event_type === 'reaction' || raw.event_type === 'status'
        ? raw.event_type
        : kind,
    dedupe_key: typeof raw.dedupe_key === 'string' ? raw.dedupe_key : '',
    chat_key: typeof raw.chat_key === 'string' ? raw.chat_key : '',
    payload,
    status:
      raw.status === 'processing' ||
      raw.status === 'processed' ||
      raw.status === 'dead_letter'
        ? raw.status
        : 'pending',
    attempts: Math.max(0, toFiniteInt(raw.attempts, 0)),
    max_attempts: Math.max(1, toFiniteInt(raw.max_attempts, 5)),
    available_at: typeof raw.available_at === 'string' ? raw.available_at : null,
    lease_owner: typeof raw.lease_owner === 'string' ? raw.lease_owner : null,
    lease_until: typeof raw.lease_until === 'string' ? raw.lease_until : null,
    last_error: typeof raw.last_error === 'string' ? raw.last_error : null,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
    processed_at: typeof raw.processed_at === 'string' ? raw.processed_at : null,
  }
}

export function createSupabaseInboundOutbox(
  options: SupabaseInboundOutboxOptions
): InboundOutboxStore {
  const { supabase, workerId, logger } = options
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 5))
  const now = options.now ?? (() => Date.now())

  return {
    async persist(events) {
      if (events.length === 0) return
      const seen = new Set<string>()
      const rows: Array<Record<string, unknown>> = []
      const timestamp = new Date(now()).toISOString()
      for (const event of events) {
        const dedupeKey = inboundEventDedupeKey(event)
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        rows.push({
          account_id: event.accountId ?? null,
          event_type: event.kind,
          dedupe_key: dedupeKey,
          chat_key: inboundEventOrderKey(event),
          payload: event,
          status: 'pending',
          attempts: 0,
          max_attempts: maxAttempts,
          available_at: timestamp,
        })
      }
      if (rows.length === 0) return
      const { error } = await supabase
        .from(TABLE)
        .upsert(rows, { onConflict: 'dedupe_key', ignoreDuplicates: true })
      if (error) {
        throw new Error(`persisting inbound events failed: ${error.message}`)
      }
    },

    async claim(limit, leaseSeconds) {
      const { data, error } = await supabase.rpc('claim_whatsapp_inbound_events', {
        p_worker_id: workerId,
        p_limit: Math.max(1, Math.floor(limit)),
        p_lease_seconds: Math.max(1, Math.floor(leaseSeconds)),
      })
      if (error) {
        throw new Error(`claiming inbound events failed: ${error.message}`)
      }
      const list = Array.isArray(data) ? data : data ? [data] : []
      const rows: InboundEventRow[] = []
      for (const raw of list as Array<Record<string, unknown>>) {
        const row = normalizeInboundEventRow(raw)
        if (row) rows.push(row)
        else {
          logger?.warn('skipping malformed inbound event row', {
            id: typeof raw?.id === 'string' ? raw.id : null,
          })
        }
      }
      return rows
    },

    async complete(id, status, completion = {}) {
      const { data, error } = await supabase.rpc(
        'complete_whatsapp_inbound_event',
        {
          p_id: id,
          p_worker_id: workerId,
          p_status: status,
          p_error: completion.error ?? null,
          p_retry_seconds:
            status === 'pending' && typeof completion.retrySeconds === 'number'
              ? Math.max(0, Math.ceil(completion.retrySeconds))
              : null,
        }
      )
      if (error) {
        throw new Error(`completing inbound event failed: ${error.message}`)
      }
      return data === true
    },

    async release(id, error) {
      const { data, error: rpcError } = await supabase.rpc(
        'release_whatsapp_inbound_event',
        {
          p_id: id,
          p_worker_id: workerId,
          p_error: error ?? null,
        }
      )
      if (rpcError) {
        throw new Error(`releasing inbound event failed: ${rpcError.message}`)
      }
      return data === true
    },

    async cleanup(cleanupOptions = {}) {
      const { data, error } = await supabase.rpc(
        'cleanup_whatsapp_inbound_events',
        {
          p_processed_retention_seconds: Math.max(
            0,
            Math.floor(cleanupOptions.processedRetentionSeconds ?? 604800)
          ),
          p_dead_letter_retention_seconds: Math.max(
            0,
            Math.floor(cleanupOptions.deadLetterRetentionSeconds ?? 2592000)
          ),
          p_limit: Math.max(1, Math.floor(cleanupOptions.limit ?? 1000)),
        }
      )
      if (error) {
        throw new Error(`cleaning inbound events failed: ${error.message}`)
      }
      return toFiniteInt(data, 0)
    },
  }
}
