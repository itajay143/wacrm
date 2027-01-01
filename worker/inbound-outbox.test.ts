import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import {
  inboundEventDedupeKey,
  inboundEventOrderKey,
} from '../src/lib/whatsapp/inbound-event-keys'
import {
  createSupabaseInboundOutbox,
  normalizeInboundEventRow,
} from './inbound-outbox'
import { createFakeSupabase, testLogger } from './test-helpers'

function messageEvent(id: string, overrides: Partial<NormalizedInboundEvent> = {}): NormalizedInboundEvent {
  return {
    kind: 'message',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: id,
    providerMessageKey: {
      remoteJid: '15551230000@s.whatsapp.net',
      id,
      fromMe: false,
    },
    timestamp: 1_700_000_000,
    rawType: 'text',
    contentType: 'text',
    identity: {
      phone: '15551230000',
      waUserId: null,
      waParentUserId: null,
      waUsername: null,
      name: 'Ada',
    },
    contentText: 'hi',
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
    ...overrides,
  } as NormalizedInboundEvent
}

describe('normalizeInboundEventRow', () => {
  it('parses JSONB strings and coerces numeric fields', () => {
    const event = messageEvent('IN-1')
    const row = normalizeInboundEventRow({
      id: 'row-1',
      seq: '12',
      account_id: 'acc-1',
      event_type: 'message',
      dedupe_key: 'k',
      chat_key: 'c',
      payload: JSON.stringify(event),
      status: 'pending',
      attempts: '2',
      max_attempts: '5',
    })
    expect(row).toMatchObject({
      id: 'row-1',
      seq: 12,
      account_id: 'acc-1',
      event_type: 'message',
      payload: event,
      status: 'pending',
      attempts: 2,
      max_attempts: 5,
    })
  })

  it('rejects rows without an id or valid payload', () => {
    expect(normalizeInboundEventRow({ id: '', payload: { kind: 'message' } })).toBeNull()
    expect(normalizeInboundEventRow({ id: 'row-1', payload: 'not json' })).toBeNull()
  })
})

describe('createSupabaseInboundOutbox', () => {
  it('persists events with dedupe/order keys and ignores duplicates', async () => {
    const db = createFakeSupabase({
      tables: { whatsapp_inbound_events: [] },
      rpc: () => ({ data: null }),
    })
    const { logger } = testLogger('outbox-test')
    const outbox = createSupabaseInboundOutbox({
      supabase: db.client,
      workerId: 'worker-1',
      maxAttempts: 4,
      now: () => 1_700_000_000_000,
      logger,
    })
    const event = messageEvent('IN-1')
    await outbox.persist([event, event])
    expect(db.tables.whatsapp_inbound_events).toHaveLength(1)
    const row = db.tables.whatsapp_inbound_events[0]
    expect(row).toMatchObject({
      account_id: 'acc-1',
      event_type: 'message',
      dedupe_key: inboundEventDedupeKey(event),
      chat_key: inboundEventOrderKey(event),
      status: 'pending',
      attempts: 0,
      max_attempts: 4,
    })
    expect(row.payload).toEqual(event)

    await outbox.persist([event])
    expect(db.tables.whatsapp_inbound_events).toHaveLength(1)
  })

  it('throws when persistence fails', async () => {
    const client = {
      from: () => ({
        upsert: async () => ({ error: { message: 'db down' } }),
      }),
    } as unknown as SupabaseClient
    const outbox = createSupabaseInboundOutbox({
      supabase: client,
      workerId: 'worker-1',
    })
    await expect(outbox.persist([messageEvent('IN-1')])).rejects.toThrow(/db down/)
  })

  it('claims rows through the RPC and normalizes payloads', async () => {
    const event = messageEvent('IN-1')
    const rpc = vi.fn(async () => ({
      data: [
        {
          id: 'row-1',
          seq: 1,
          account_id: 'acc-1',
          event_type: 'message',
          dedupe_key: inboundEventDedupeKey(event),
          chat_key: inboundEventOrderKey(event),
          payload: event,
          status: 'processing',
          attempts: 1,
          max_attempts: 5,
        },
        { id: '', payload: event },
      ],
      error: null,
    }))
    const client = { rpc } as unknown as ReturnType<typeof createFakeSupabase>['client']
    const { logger, lines } = testLogger('outbox-test')
    const outbox = createSupabaseInboundOutbox({
      supabase: client,
      workerId: 'worker-1',
      logger,
    })
    const rows = await outbox.claim(10, 60)
    expect(rpc).toHaveBeenCalledWith('claim_whatsapp_inbound_events', {
      p_worker_id: 'worker-1',
      p_limit: 10,
      p_lease_seconds: 60,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'row-1',
      attempts: 1,
      payload: event,
    })
    expect(lines.join('\n')).toContain('skipping malformed inbound event row')
  })

  it('maps complete, release and cleanup onto their RPCs', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const client = {
      rpc: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args })
        if (name === 'cleanup_whatsapp_inbound_events') return { data: 3, error: null }
        return { data: true, error: null }
      },
    } as unknown as ReturnType<typeof createFakeSupabase>['client']
    const outbox = createSupabaseInboundOutbox({
      supabase: client,
      workerId: 'worker-1',
    })

    expect(await outbox.complete('row-1', 'processed')).toBe(true)
    expect(
      await outbox.complete('row-2', 'pending', {
        error: 'boom',
        retrySeconds: 12.2,
      })
    ).toBe(true)
    expect(await outbox.complete('row-3', 'dead_letter', { error: 'poison' })).toBe(true)
    expect(await outbox.release('row-4', 'worker stopping')).toBe(true)
    expect(
      await outbox.cleanup({
        processedRetentionSeconds: 100,
        deadLetterRetentionSeconds: 200,
        limit: 50,
      })
    ).toBe(3)

    expect(calls).toEqual([
      {
        name: 'complete_whatsapp_inbound_event',
        args: {
          p_id: 'row-1',
          p_worker_id: 'worker-1',
          p_status: 'processed',
          p_error: null,
          p_retry_seconds: null,
        },
      },
      {
        name: 'complete_whatsapp_inbound_event',
        args: {
          p_id: 'row-2',
          p_worker_id: 'worker-1',
          p_status: 'pending',
          p_error: 'boom',
          p_retry_seconds: 13,
        },
      },
      {
        name: 'complete_whatsapp_inbound_event',
        args: {
          p_id: 'row-3',
          p_worker_id: 'worker-1',
          p_status: 'dead_letter',
          p_error: 'poison',
          p_retry_seconds: null,
        },
      },
      {
        name: 'release_whatsapp_inbound_event',
        args: {
          p_id: 'row-4',
          p_worker_id: 'worker-1',
          p_error: 'worker stopping',
        },
      },
      {
        name: 'cleanup_whatsapp_inbound_events',
        args: {
          p_processed_retention_seconds: 100,
          p_dead_letter_retention_seconds: 200,
          p_limit: 50,
        },
      },
    ])
  })

  it('throws when RPCs return an error', async () => {
    const client = {
      rpc: async () => ({ data: null, error: { message: 'rpc failed' } }),
    } as unknown as ReturnType<typeof createFakeSupabase>['client']
    const outbox = createSupabaseInboundOutbox({
      supabase: client,
      workerId: 'worker-1',
    })
    await expect(outbox.claim(1, 10)).rejects.toThrow(/claiming inbound events failed/)
    await expect(outbox.complete('id', 'processed')).rejects.toThrow(/completing inbound event failed/)
    await expect(outbox.release('id')).rejects.toThrow(/releasing inbound event failed/)
    await expect(outbox.cleanup()).rejects.toThrow(/cleaning inbound events failed/)
  })
})
