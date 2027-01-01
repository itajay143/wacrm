import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SECRET = 'worker-secret-0123456789abcdef'

const pipeline = vi.hoisted(() => ({
  processInboundEvent: vi.fn(async () => {}),
}))
const fakeDb = vi.hoisted(() => {
  type Row = Record<string, unknown>
  const tables: Record<string, Row[]> = {}
  let idSeq = 0
  const failDedupe = { value: false }
  const from = (table: string) => {
    const rows = (tables[table] ??= [])
    return {
      select: () => {
        const filters: Array<(row: Row) => boolean> = []
        const builder = {
          eq: (col: string, val: unknown) => {
            filters.push((row) => row[col] === val)
            return builder
          },
          maybeSingle: async () => {
            if (failDedupe.value) {
              return { data: null, error: { message: 'dedupe read failed' } }
            }
            return {
              data: rows.find((row) => filters.every((f) => f(row))) ?? null,
              error: null,
            }
          },
        }
        return builder
      },
      update: (patch: Row) => {
        const filters: Array<(row: Row) => boolean> = []
        const builder = {
          eq: (col: string, val: unknown) => {
            filters.push((row) => row[col] === val)
            return builder
          },
          in: (col: string, vals: unknown[]) => {
            filters.push((row) => vals.includes(row[col]))
            return builder
          },
          select: async () => {
            if (failDedupe.value) {
              return { data: null, error: { message: 'dedupe write failed' } }
            }
            const matched = rows.filter((row) => filters.every((f) => f(row)))
            for (const row of matched) Object.assign(row, patch)
            return { data: matched.map((row) => ({ id: row.id })), error: null }
          },
        }
        return builder
      },
      upsert: async (
        payload: Row | Row[],
        opts?: { onConflict?: string; ignoreDuplicates?: boolean }
      ) => {
        if (failDedupe.value) {
          return { error: { message: 'dedupe upsert failed' } }
        }
        const list = Array.isArray(payload) ? payload : [payload]
        for (const item of list) {
          const existing = rows.find((row) => row.dedupe_key === item.dedupe_key)
          if (existing) {
            if (!opts?.ignoreDuplicates) Object.assign(existing, item)
          } else {
            rows.push({ id: `evt-${++idSeq}`, ...item })
          }
        }
        return { error: null }
      },
    }
  }
  return { marker: 'admin-db', tables, from, failDedupe }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => fakeDb,
}))

vi.mock('@/lib/whatsapp/inbound-pipeline', () => pipeline)

import { inboundEventDedupeKey } from '@/lib/whatsapp/inbound-event-keys'
import { POST } from './route'

function messageEvent(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'message',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: 'IN-1',
    timestamp: 1_700_000_050,
    identity: { waUserId: '15551230000@s.whatsapp.net' },
    contentType: 'text',
    rawType: 'conversation',
    contentText: 'hello',
    ...overrides,
  }
}

function reactionEvent(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'reaction',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: 'IN-2',
    timestamp: 1_700_000_051,
    identity: { waUserId: '15551230000@s.whatsapp.net' },
    targetProviderMessageId: 'IN-1',
    emoji: '👍',
    ...overrides,
  }
}

function statusEvent(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'status',
    provider: 'baileys',
    accountId: 'acc-1',
    providerMessageId: 'OUT-1',
    status: 'read',
    timestamp: 1_700_000_060,
    ...overrides,
  }
}

function request(
  body: unknown,
  opts: { secret?: string | null; header?: 'authorization' | 'x-worker-secret'; rawBody?: string } = {}
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.secret !== null) {
    const secret = opts.secret ?? SECRET
    if ((opts.header ?? 'authorization') === 'authorization') {
      headers.authorization = `Bearer ${secret}`
    } else {
      headers['x-worker-secret'] = secret
    }
  }
  return new Request('http://localhost/api/internal/whatsapp/events', {
    method: 'POST',
    headers,
    body: opts.rawBody ?? JSON.stringify(body),
  })
}

const originalSecret = process.env.WHATSAPP_WORKER_SECRET

beforeEach(() => {
  process.env.WHATSAPP_WORKER_SECRET = SECRET
  pipeline.processInboundEvent.mockReset()
  pipeline.processInboundEvent.mockResolvedValue(undefined)
  fakeDb.tables.whatsapp_inbound_events = []
  fakeDb.failDedupe.value = false
})

afterEach(() => {
  if (originalSecret === undefined) delete process.env.WHATSAPP_WORKER_SECRET
  else process.env.WHATSAPP_WORKER_SECRET = originalSecret
})

describe('POST /api/internal/whatsapp/events authentication', () => {
  it('answers 503 when the shared secret is not configured', async () => {
    delete process.env.WHATSAPP_WORKER_SECRET
    const res = await POST(request({ events: [] }))
    expect(res.status).toBe(503)
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })

  it('rejects missing and wrong secrets', async () => {
    const missing = await POST(request({ events: [] }, { secret: null }))
    expect(missing.status).toBe(401)
    const wrong = await POST(request({ events: [] }, { secret: 'wrong-secret-000000000' }))
    expect(wrong.status).toBe(401)
    const wrongLength = await POST(request({ events: [] }, { secret: 'short' }))
    expect(wrongLength.status).toBe(401)
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })

  it('accepts the secret via Bearer or x-worker-secret', async () => {
    const bearer = await POST(request({ events: [] }))
    expect(bearer.status).toBe(200)
    const header = await POST(
      request({ events: [] }, { header: 'x-worker-secret' })
    )
    expect(header.status).toBe(200)
  })
})

describe('POST /api/internal/whatsapp/events body validation', () => {
  it('rejects malformed JSON and wrong shapes', async () => {
    const badJson = await POST(request(null, { rawBody: '{oops' }))
    expect(badJson.status).toBe(400)
    const arrayBody = await POST(request([messageEvent()]))
    expect(arrayBody.status).toBe(400)
    const missingEvents = await POST(request({ nope: true }))
    expect(missingEvents.status).toBe(400)
    const eventsNotArray = await POST(request({ events: 'x' }))
    expect(eventsNotArray.status).toBe(400)
  })

  it('rejects oversized bodies and batches', async () => {
    const oversized = await POST(
      request(null, { rawBody: `{"events":[],"pad":"${'x'.repeat(1024 * 1024 + 10)}"}` })
    )
    expect(oversized.status).toBe(413)
    const tooMany = await POST(
      request({ events: Array.from({ length: 201 }, () => messageEvent()) })
    )
    expect(tooMany.status).toBe(400)
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['not an object', 'nope', 'event must be an object'],
    ['bad kind', messageEvent({ kind: 'typing' }), 'event.kind must be message, reaction or status'],
    ['bad provider', messageEvent({ provider: 'cloud_api' }), 'event.provider must be baileys'],
    ['missing accountId', messageEvent({ accountId: '' }), 'message event needs accountId'],
    [
      'missing configOwnerUserId',
      messageEvent({ configOwnerUserId: null }),
      'message event needs configOwnerUserId',
    ],
    [
      'missing providerMessageId',
      messageEvent({ providerMessageId: '' }),
      'message event needs providerMessageId',
    ],
    [
      'missing timestamp',
      messageEvent({ timestamp: 'now' }),
      'message event needs a numeric timestamp',
    ],
    ['missing identity', messageEvent({ identity: null }), 'message event needs identity'],
    ['missing contentType', messageEvent({ contentType: null }), 'message event needs contentType'],
    ['missing rawType', messageEvent({ rawType: null }), 'message event needs rawType'],
    [
      'reaction missing target',
      reactionEvent({ targetProviderMessageId: '' }),
      'reaction event needs targetProviderMessageId',
    ],
    ['reaction missing emoji', reactionEvent({ emoji: 5 }), 'reaction event needs emoji'],
    [
      'status missing providerMessageId',
      statusEvent({ providerMessageId: null }),
      'status event needs providerMessageId',
    ],
    ['status missing status', statusEvent({ status: '' }), 'status event needs status'],
    [
      'status bad accountId',
      statusEvent({ accountId: 42 }),
      'status event accountId must be a string or null',
    ],
    [
      'status missing timestamp',
      statusEvent({ timestamp: undefined }),
      'status event needs a numeric timestamp',
    ],
    [
      'status non-numeric timestamp',
      statusEvent({ timestamp: 'yesterday' }),
      'status event needs a numeric timestamp',
    ],
    [
      'identity phone wrong type',
      messageEvent({ identity: { phone: 15551230000 } }),
      'message event identity.phone must be a string',
    ],
    [
      'identity lid wrong type',
      messageEvent({ identity: { lid: { value: 'x' } } }),
      'message event identity.lid must be a string or null',
    ],
    [
      'reaction identity name wrong type',
      reactionEvent({ identity: { name: 5 } }),
      'reaction event identity.name must be a string',
    ],
    [
      'contentText wrong type',
      messageEvent({ contentText: { text: 'hello' } }),
      'message event contentText must be a string or null',
    ],
    [
      'unsupported contentType',
      messageEvent({ contentType: 'sticker' }),
      'message event contentType is not supported',
    ],
  ])('rejects invalid event: %s', async (_label, event, message) => {
    const res = await POST(request({ events: [event] }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: `events[0]: ${message}` })
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })
})

describe('POST /api/internal/whatsapp/events processing', () => {
  it('processes each valid event through the inbound pipeline', async () => {
    const events = [
      messageEvent(),
      reactionEvent(),
      statusEvent({ accountId: null }),
    ]
    const res = await POST(request({ events }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, processed: 3 })
    expect(pipeline.processInboundEvent.mock.calls).toEqual([
      [fakeDb, events[0]],
      [fakeDb, events[1]],
      [fakeDb, events[2]],
    ])
  })

  it('keeps processing after a mid-batch failure and reports only the failed index', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    pipeline.processInboundEvent
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('constraint violation'))
      .mockResolvedValueOnce(undefined)
    const res = await POST(
      request({ events: [messageEvent(), reactionEvent(), statusEvent()] })
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      processed: 2,
      failed: [{ index: 1, error: 'Event processing failed' }],
    })
    expect(pipeline.processInboundEvent).toHaveBeenCalledTimes(3)
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('POST /api/internal/whatsapp/events Phase 3/4 fields', () => {
  it('accepts rich message and status events and forwards them unchanged', async () => {
    const message = messageEvent({
      providerMessageKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'IN-1',
        fromMe: false,
      },
      identity: {
        phone: '15551230000',
        waUserId: null,
        waParentUserId: null,
        waUsername: null,
        name: 'Ada',
        jid: '15551230000@s.whatsapp.net',
        lid: null,
      },
      rawType: 'image',
      contentType: 'image',
      contentText: 'Look\n[image — media missing]',
      mediaUrl: null,
      mediaType: null,
      errorCode: 400,
      errorTitle: 'Media missing',
      errorDetails: 'The message carried no downloadable media payload.',
      replyToProviderMessageId: 'IN-0',
      replyToParticipant: '15551230000@s.whatsapp.net',
    })
    const status = statusEvent({
      status: 'failed',
      timestamp: 1_700_000_061,
      failure: { code: 463, title: 'New chats restricted', details: 'timelock' },
    })
    const res = await POST(request({ events: [message, status] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, processed: 2 })
    expect(pipeline.processInboundEvent.mock.calls).toEqual([
      [fakeDb, message],
      [fakeDb, status],
    ])
  })

  it('accepts interactive replies with a provider key', async () => {
    const event = messageEvent({
      contentType: 'interactive',
      rawType: 'interactive',
      contentText: 'Work',
      interactiveReplyId: 'work',
      providerMessageKey: {
        remoteJid: '998877665544@lid',
        id: 'IN-3',
        fromMe: false,
      },
    })
    const res = await POST(request({ events: [event] }))
    expect(res.status).toBe(200)
    expect(pipeline.processInboundEvent).toHaveBeenCalledWith(fakeDb, event)
  })

  it.each([
    [
      'malformed providerMessageKey',
      messageEvent({ providerMessageKey: { id: 'IN-1' } }),
      'message event providerMessageKey is malformed',
    ],
    [
      'malformed reaction providerMessageKey',
      reactionEvent({ providerMessageKey: { remoteJid: '', id: 'R', fromMe: false } }),
      'reaction event providerMessageKey is malformed',
    ],
    [
      'malformed mediaUrl',
      messageEvent({ mediaUrl: 42 }),
      'message event mediaUrl must be a string or null',
    ],
    [
      'malformed errorCode',
      messageEvent({ errorCode: '400' }),
      'message event errorCode must be a number or null',
    ],
    [
      'malformed reply participant',
      messageEvent({ replyToParticipant: 7 }),
      'message event replyToParticipant must be a string or null',
    ],
    [
      'malformed status failure',
      statusEvent({ failure: { code: '463', title: 'x', details: null } }),
      'status event failure must be { code, title, details }',
    ],
    [
      'malformed status failure details',
      statusEvent({ failure: { code: 463, title: 'x', details: 5 } }),
      'status event failure must be { code, title, details }',
    ],
  ])('rejects %s', async (_label, event, message) => {
    const res = await POST(request({ events: [event] }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: `events[0]: ${message}` })
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })
})

describe('POST /api/internal/whatsapp/events idempotency receipts', () => {
  function outboxRows() {
    return fakeDb.tables.whatsapp_inbound_events ?? []
  }

  it('skips an event whose outbox row is already processed and counts it as processed', async () => {
    const event = messageEvent()
    fakeDb.tables.whatsapp_inbound_events = [
      {
        id: 'evt-1',
        dedupe_key: inboundEventDedupeKey(event as never),
        status: 'processed',
        processed_at: '2027-01-01T00:00:00.000Z',
      },
    ]
    const res = await POST(request({ events: [event] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, processed: 1 })
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })

  it('skips dead-lettered poison events on redelivery', async () => {
    const event = messageEvent()
    fakeDb.tables.whatsapp_inbound_events = [
      {
        id: 'evt-1',
        dedupe_key: inboundEventDedupeKey(event as never),
        status: 'dead_letter',
      },
    ]
    const res = await POST(request({ events: [event] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, processed: 1 })
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })

  it('marks an existing pending outbox row processed after the pipeline succeeds', async () => {
    const event = messageEvent()
    fakeDb.tables.whatsapp_inbound_events = [
      {
        id: 'evt-1',
        dedupe_key: inboundEventDedupeKey(event as never),
        status: 'processing',
        lease_owner: 'worker-1',
        lease_until: '2099-01-01T00:00:00.000Z',
      },
    ]
    const res = await POST(request({ events: [event] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, processed: 1 })
    expect(pipeline.processInboundEvent).toHaveBeenCalledWith(fakeDb, event)
    expect(outboxRows()).toHaveLength(1)
    expect(outboxRows()[0]).toMatchObject({
      status: 'processed',
      last_error: null,
      lease_owner: null,
      lease_until: null,
    })
    expect(typeof outboxRows()[0].processed_at).toBe('string')
  })

  it('inserts a processed receipt when the event did not come through the outbox', async () => {
    const event = messageEvent()
    const res = await POST(request({ events: [event] }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, processed: 1 })
    expect(outboxRows()).toHaveLength(1)
    expect(outboxRows()[0]).toMatchObject({
      dedupe_key: inboundEventDedupeKey(event as never),
      event_type: 'message',
      account_id: 'acc-1',
      status: 'processed',
      payload: event,
    })
    expect(typeof outboxRows()[0].processed_at).toBe('string')

    // A second delivery of the same event is skipped.
    pipeline.processInboundEvent.mockClear()
    const replay = await POST(request({ events: [event] }))
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual({ ok: true, processed: 1 })
    expect(pipeline.processInboundEvent).not.toHaveBeenCalled()
  })

  it('does not mark a failed event as processed so it can be retried', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const event = messageEvent()
      fakeDb.tables.whatsapp_inbound_events = [
        {
          id: 'evt-1',
          dedupe_key: inboundEventDedupeKey(event as never),
          status: 'processing',
          lease_owner: 'worker-1',
        },
      ]
      pipeline.processInboundEvent.mockRejectedValueOnce(new Error('db timeout'))
      const res = await POST(request({ events: [event] }))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        processed: 0,
        failed: [{ index: 0, error: 'Event processing failed' }],
      })
      expect(outboxRows()).toHaveLength(1)
      expect(outboxRows()[0]).toMatchObject({
        status: 'processing',
        lease_owner: 'worker-1',
      })

      // Retry succeeds and marks the row processed.
      const retry = await POST(request({ events: [event] }))
      expect(await retry.json()).toEqual({ ok: true, processed: 1 })
      expect(outboxRows()[0].status).toBe('processed')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('fails open when the dedupe table cannot be read or written', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      fakeDb.failDedupe.value = true
      const event = messageEvent()
      const res = await POST(request({ events: [event] }))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, processed: 1 })
      expect(pipeline.processInboundEvent).toHaveBeenCalledWith(fakeDb, event)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
