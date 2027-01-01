/**
 * App-side processed-event receipts for the internal inbound events
 * route (migration 087).
 *
 * The worker's durable outbox inserts one row per event keyed by
 * `dedupe_key`. After the inbound pipeline succeeds, the route marks
 * that row processed (or inserts a processed receipt row when the
 * caller did not come through the outbox), so a retried delivery after
 * a crash or timeout is acknowledged without re-running side effects.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type { NormalizedInboundEvent } from './events'
import { inboundEventOrderKey } from './inbound-event-keys'

const TABLE = 'whatsapp_inbound_events'

function hasTableApi(db: unknown): db is SupabaseClient {
  return Boolean(db && typeof (db as { from?: unknown }).from === 'function')
}

export interface ExistingInboundEvent {
  id?: string
  status?: string
}

export async function lookupInboundEventStatus(
  db: SupabaseClient,
  dedupeKey: string
): Promise<ExistingInboundEvent | null> {
  if (!hasTableApi(db)) return null
  try {
    const { data, error } = await db
      .from(TABLE)
      .select('id, status')
      .eq('dedupe_key', dedupeKey)
      .maybeSingle()
    if (error) {
      console.warn(
        '[internal/whatsapp/events] event dedupe lookup failed:',
        error.message
      )
      return null
    }
    return (data as ExistingInboundEvent | null) ?? null
  } catch (err) {
    console.warn(
      '[internal/whatsapp/events] event dedupe lookup threw:',
      err instanceof Error ? err.message : String(err)
    )
    return null
  }
}

export async function recordInboundEventProcessed(
  db: SupabaseClient,
  event: NormalizedInboundEvent,
  dedupeKey: string
): Promise<void> {
  if (!hasTableApi(db)) return
  const nowIso = new Date().toISOString()
  try {
    const { data, error } = await db
      .from(TABLE)
      .update({
        status: 'processed',
        processed_at: nowIso,
        last_error: null,
        lease_owner: null,
        lease_until: null,
        updated_at: nowIso,
      })
      .eq('dedupe_key', dedupeKey)
      .in('status', ['pending', 'processing'])
      .select('id')
    if (error) throw new Error(error.message)
    if (Array.isArray(data) && data.length > 0) return
    const receipt = {
      account_id: event.accountId ?? null,
      event_type: event.kind,
      dedupe_key: dedupeKey,
      chat_key: inboundEventOrderKey(event),
      payload: event,
      status: 'processed',
      attempts: 0,
      max_attempts: 5,
      available_at: nowIso,
      processed_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    }
    const { error: insertError } = await db
      .from(TABLE)
      .upsert(receipt, { onConflict: 'dedupe_key', ignoreDuplicates: true })
    if (insertError) throw new Error(insertError.message)
  } catch (err) {
    console.warn(
      '[internal/whatsapp/events] recording processed event failed:',
      err instanceof Error ? err.message : String(err)
    )
  }
}
