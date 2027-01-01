import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SECRET = 'worker-secret-0123456789abcdef'

const pipeline = vi.hoisted(() => ({
  processInboundEvent: vi.fn(async () => {}),
}))
const fakeDb = vi.hoisted(() => ({ marker: 'admin-db' }))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => fakeDb,
}))

vi.mock('@/lib/whatsapp/inbound-pipeline', () => pipeline)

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

  it('returns 500 with the processed count when the pipeline fails mid-batch', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    pipeline.processInboundEvent
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('constraint violation'))
    const res = await POST(
      request({ events: [messageEvent(), reactionEvent(), statusEvent()] })
    )
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      error: 'Event processing failed',
      processed: 1,
    })
    expect(pipeline.processInboundEvent).toHaveBeenCalledTimes(2)
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
