import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import {
  inboundEventDedupeKey,
  inboundEventOrderKey,
} from '../src/lib/whatsapp/inbound-event-keys'
import {
  createDirectDeliverer,
  createDurableEventSink,
  createHttpDeliverer,
  type DeliveryOutcome,
} from './durable-event-sink'
import {
  createLocalEventSpool,
  EventSpoolFullError,
  type LocalEventSpool,
} from './event-spool'
import type {
  InboundEventCompletionStatus,
  InboundEventRow,
  InboundOutboxStore,
} from './inbound-outbox'
import { testLogger } from './test-helpers'

interface FakeRow {
  id: string
  seq: number
  account_id: string | null
  event_type: 'message' | 'reaction' | 'status'
  dedupe_key: string
  chat_key: string
  payload: NormalizedInboundEvent
  status: 'pending' | 'processing' | 'processed' | 'dead_letter'
  attempts: number
  max_attempts: number
  available_at: number
  lease_owner: string | null
  lease_until: number | null
  last_error: string | null
  processed_at: number | null
}

class MemoryOutbox implements InboundOutboxStore {
  rows: FakeRow[] = []
  seq = 0
  persistCalls = 0
  cleanupCalls: Array<Record<string, unknown>> = []
  failPersist = false
  cleanupResult = 0
  workerId = 'worker-1'
  maxAttempts = 3

  constructor(private readonly now: () => number) {}

  async persist(events: NormalizedInboundEvent[]): Promise<void> {
    this.persistCalls += 1
    if (this.failPersist) throw new Error('persist failed')
    for (const event of events) {
      const dedupeKey = inboundEventDedupeKey(event)
      if (this.rows.some((row) => row.dedupe_key === dedupeKey)) continue
      this.seq += 1
      this.rows.push({
        id: `row-${this.seq}`,
        seq: this.seq,
        account_id: event.accountId ?? null,
        event_type: event.kind,
        dedupe_key: dedupeKey,
        chat_key: inboundEventOrderKey(event),
        payload: event,
        status: 'pending',
        attempts: 0,
        max_attempts: this.maxAttempts,
        available_at: this.now(),
        lease_owner: null,
        lease_until: null,
        last_error: null,
        processed_at: null,
      })
    }
  }

  async claim(limit: number, leaseSeconds: number): Promise<InboundEventRow[]> {
    const current = this.now()
    for (const row of this.rows) {
      if (
        row.status === 'processing' &&
        row.attempts >= row.max_attempts &&
        (row.lease_until === null || row.lease_until < current)
      ) {
        row.status = 'dead_letter'
        row.processed_at = current
        row.lease_owner = null
        row.lease_until = null
        row.last_error = row.last_error ?? 'lease expired'
      }
    }
    const heads = new Map<string, FakeRow>()
    for (const row of this.rows) {
      if (row.status !== 'pending' && row.status !== 'processing') continue
      const key = `${row.account_id}:${row.chat_key}`
      const existing = heads.get(key)
      if (!existing || row.seq < existing.seq) heads.set(key, row)
    }
    const candidates = [...heads.values()]
      .filter(
        (row) =>
          row.attempts < row.max_attempts &&
          ((row.status === 'pending' && row.available_at <= current) ||
            (row.status === 'processing' &&
              (row.lease_until === null || row.lease_until < current)))
      )
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
    for (const row of candidates) {
      row.status = 'processing'
      row.attempts += 1
      row.lease_owner = this.workerId
      row.lease_until = current + leaseSeconds * 1000
    }
    return candidates.map((row) => ({ ...row })) as unknown as InboundEventRow[]
  }

  async complete(
    id: string,
    status: InboundEventCompletionStatus,
    options: { error?: string | null; retrySeconds?: number | null } = {}
  ): Promise<boolean> {
    const row = this.rows.find((item) => item.id === id)
    if (!row || row.status !== 'processing' || row.lease_owner !== this.workerId) {
      return false
    }
    row.status = status
    row.lease_owner = null
    row.lease_until = null
    if (status === 'processed') {
      row.processed_at = this.now()
      row.last_error = null
    } else if (status === 'dead_letter') {
      row.processed_at = this.now()
      row.last_error = options.error ?? null
    } else {
      row.last_error = options.error ?? null
      row.available_at = this.now() + Math.max(0, options.retrySeconds ?? 0) * 1000
    }
    return true
  }

  async release(id: string, error?: string | null): Promise<boolean> {
    const row = this.rows.find((item) => item.id === id)
    if (!row || row.status !== 'processing' || row.lease_owner !== this.workerId) {
      return false
    }
    row.status = 'pending'
    row.attempts = Math.max(row.attempts - 1, 0)
    row.available_at = this.now()
    row.lease_owner = null
    row.lease_until = null
    if (error) row.last_error = error
    return true
  }

  async cleanup(options: Record<string, unknown> = {}): Promise<number> {
    this.cleanupCalls.push(options)
    return this.cleanupResult
  }
}

function createClock(start = 1_700_000_000_000) {
  let nowMs = start
  interface Timer {
    id: number
    at: number
    fn: () => void
    cancelled: boolean
  }
  const timers: Timer[] = []
  let nextId = 1
  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 80; i++) await Promise.resolve()
  }
  return {
    now: () => nowMs,
    setTimer: (fn: () => void, ms: number) => {
      const timer: Timer = {
        id: nextId++,
        at: nowMs + ms,
        fn,
        cancelled: false,
      }
      timers.push(timer)
      return timer.id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => {
      const found = timers.find((item) => item.id === (timer as unknown as number))
      if (found) found.cancelled = true
    },
    activeTimers: () => timers.filter((timer) => !timer.cancelled).length,
    async advance(ms: number): Promise<void> {
      nowMs += ms
      for (let guard = 0; guard < 200; guard++) {
        const due = timers
          .filter((timer) => !timer.cancelled && timer.at <= nowMs)
          .sort((a, b) => a.at - b.at)[0]
        if (!due) break
        due.cancelled = true
        due.fn()
        await flushMicrotasks()
      }
      await flushMicrotasks()
    },
  }
}

function messageEvent(
  id: string,
  chat = '15551230000',
  overrides: Record<string, unknown> = {}
): NormalizedInboundEvent {
  return {
    kind: 'message',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: id,
    providerMessageKey: {
      remoteJid: `${chat}@s.whatsapp.net`,
      id,
      fromMe: false,
    },
    timestamp: 1_700_000_000,
    rawType: 'text',
    contentType: 'text',
    identity: {
      phone: chat,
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

function setup(options: {
  maxAttempts?: number
  baseDelayMs?: number
  pollIntervalMs?: number
  cleanupIntervalMs?: number
  autoStart?: boolean
  workerId?: string
  spool?: LocalEventSpool | null
  spoolFullWaitMs?: number
} = {}) {
  const clock = createClock()
  const outbox = new MemoryOutbox(clock.now)
  outbox.maxAttempts = options.maxAttempts ?? 3
  outbox.workerId = options.workerId ?? 'worker-1'
  const { logger, lines } = testLogger('durable-sink-test')
  const delivered: string[][] = []
  const deliver = vi.fn(async (rows: InboundEventRow[]): Promise<DeliveryOutcome> => {
    delivered.push(rows.map((row) => row.payload.providerMessageId))
    return { ok: true, status: 200, failed: [] }
  })
  const sink = createDurableEventSink({
    outbox,
    logger,
    deliver,
    baseDelayMs: options.baseDelayMs ?? 1000,
    maxDelayMs: 30_000,
    batchSize: 20,
    leaseSeconds: 60,
    pollIntervalMs: options.pollIntervalMs ?? 5000,
    cleanupIntervalMs: options.cleanupIntervalMs ?? 300_000,
    flushOnStopMs: 50,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    autoStart: options.autoStart ?? false,
    spool: options.spool ?? null,
    spoolFullWaitMs: options.spoolFullWaitMs ?? 30_000,
  })
  return { clock, outbox, logger, lines, delivered, deliver, sink }
}

describe('createDurableEventSink delivery', () => {
  it('persists events write-ahead, batches across chats and marks them processed', async () => {
    const ctx = setup()
    await ctx.sink.enqueue([messageEvent('M1', '15550000001'), messageEvent('M2', '15550000002')])
    expect(ctx.outbox.rows).toHaveLength(2)
    await ctx.sink.flush()
    expect(ctx.delivered).toEqual([['M1', 'M2']])
    expect(ctx.outbox.rows.map((row) => row.status)).toEqual(['processed', 'processed'])
    expect(ctx.outbox.rows.every((row) => row.attempts === 1)).toBe(true)
  })

  it('preserves per-chat ordering and retries only failed events with backoff', async () => {
    const ctx = setup()
    let call = 0
    ctx.deliver.mockImplementation(async (rows) => {
      call += 1
      ctx.delivered.push(rows.map((row) => row.payload.providerMessageId))
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          failed: [{ index: 0, error: 'Event processing failed' }],
        }
      }
      return { ok: true, status: 200, failed: [] }
    })
    await ctx.sink.enqueue([
      messageEvent('A1', '15550000001'),
      messageEvent('A2', '15550000001'),
      messageEvent('B1', '15550000002'),
    ])
    await ctx.sink.flush()
    const byId = () => Object.fromEntries(ctx.outbox.rows.map((row) => [row.payload.providerMessageId, row]))
    expect(ctx.delivered).toEqual([['A1', 'B1']])
    expect(byId().A1.status).toBe('pending')
    expect(byId().A1.last_error).toBe('Event processing failed')
    expect(byId().B1.status).toBe('processed')
    // A2 is blocked behind A1 in the same chat.
    expect(byId().A2.status).toBe('pending')
    expect(byId().A2.attempts).toBe(0)

    await ctx.clock.advance(1000)
    await ctx.sink.flush()
    expect(ctx.delivered).toEqual([['A1', 'B1'], ['A1'], ['A2']])
    expect(byId().A1.status).toBe('processed')
    expect(byId().A2.status).toBe('processed')
  })

  it('dead-letters an event after max attempts on transient delivery failures', async () => {
    const ctx = setup({ maxAttempts: 2 })
    ctx.deliver.mockResolvedValue({
      ok: false,
      status: 503,
      failed: [],
      error: 'HTTP 503',
    })
    await ctx.sink.enqueue([messageEvent('M1')])
    await ctx.sink.flush()
    expect(ctx.outbox.rows[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'HTTP 503',
    })
    await ctx.clock.advance(1000)
    await ctx.sink.flush()
    expect(ctx.deliver).toHaveBeenCalledTimes(2)
    expect(ctx.outbox.rows[0]).toMatchObject({
      status: 'dead_letter',
      attempts: 2,
      last_error: 'HTTP 503',
    })
    expect(ctx.outbox.rows[0].processed_at).not.toBeNull()
  })

  it('bisects a 400 batch rejection, dead-letters the poison event and keeps attempts for valid ones', async () => {
    const ctx = setup({ maxAttempts: 3 })
    ctx.deliver.mockImplementation(async (rows) => {
      ctx.delivered.push(rows.map((row) => row.payload.providerMessageId))
      if (rows.some((row) => row.payload.providerMessageId === 'BAD')) {
        return {
          ok: false,
          status: 400,
          failed: [],
          error: 'HTTP 400: events[0]: invalid',
        }
      }
      return { ok: true, status: 200, failed: [] }
    })
    await ctx.sink.enqueue([
      messageEvent('BAD', '15550000001'),
      messageEvent('OK1', '15550000002'),
      messageEvent('OK2', '15550000003'),
    ])
    await ctx.sink.flush()
    const byId = () =>
      Object.fromEntries(ctx.outbox.rows.map((row) => [row.payload.providerMessageId, row]))
    expect(byId().BAD.status).toBe('dead_letter')
    expect(byId().BAD.attempts).toBe(1)
    expect(byId().BAD.last_error).toContain('HTTP 400')
    expect(byId().OK1).toMatchObject({ status: 'processed', attempts: 1 })
    expect(byId().OK2).toMatchObject({ status: 'processed', attempts: 1 })
    expect(ctx.delivered).toEqual([
      ['BAD', 'OK1', 'OK2'],
      ['BAD'],
      ['OK1', 'OK2'],
    ])
  })

  it('isolates a poison event that keeps failing processing and unblocks later same-chat events', async () => {
    const ctx = setup({ maxAttempts: 2 })
    ctx.deliver.mockImplementation(async (rows) => {
      ctx.delivered.push(rows.map((row) => row.payload.providerMessageId))
      if (rows[0].payload.providerMessageId === 'BAD') {
        return {
          ok: true,
          status: 200,
          failed: [{ index: 0, error: 'processing_failed' }],
        }
      }
      return { ok: true, status: 200, failed: [] }
    })
    await ctx.sink.enqueue([
      messageEvent('BAD', '15550000001'),
      messageEvent('NEXT', '15550000001'),
    ])
    await ctx.sink.flush()
    const byId = () =>
      Object.fromEntries(ctx.outbox.rows.map((row) => [row.payload.providerMessageId, row]))
    expect(byId().BAD.status).toBe('pending')
    expect(byId().NEXT.status).toBe('pending')
    expect(byId().NEXT.attempts).toBe(0)

    await ctx.clock.advance(1000)
    await ctx.sink.flush()
    expect(byId().BAD.status).toBe('dead_letter')
    expect(byId().NEXT.status).toBe('processed')
    expect(ctx.delivered).toEqual([['BAD'], ['BAD'], ['NEXT']])
  })

  it('reclaims pending and expired-lease rows after a restart but leaves active leases alone', async () => {
    const ctx = setup({ workerId: 'worker-2', autoStart: true })
    const now = ctx.clock.now()
    ctx.outbox.seq = 3
    ctx.outbox.rows.push(
      {
        id: 'row-1',
        seq: 1,
        account_id: 'acc-1',
        event_type: 'message',
        dedupe_key: 'd1',
        chat_key: 'chat-a',
        payload: messageEvent('PENDING', '15550000001'),
        status: 'pending',
        attempts: 0,
        max_attempts: 3,
        available_at: now - 1000,
        lease_owner: null,
        lease_until: null,
        last_error: null,
        processed_at: null,
      },
      {
        id: 'row-2',
        seq: 2,
        account_id: 'acc-1',
        event_type: 'message',
        dedupe_key: 'd2',
        chat_key: 'chat-b',
        payload: messageEvent('EXPIRED', '15550000002'),
        status: 'processing',
        attempts: 1,
        max_attempts: 3,
        available_at: now - 1000,
        lease_owner: 'old-worker',
        lease_until: now - 1000,
        last_error: null,
        processed_at: null,
      },
      {
        id: 'row-3',
        seq: 3,
        account_id: 'acc-1',
        event_type: 'message',
        dedupe_key: 'd3',
        chat_key: 'chat-c',
        payload: messageEvent('ACTIVE', '15550000003'),
        status: 'processing',
        attempts: 1,
        max_attempts: 3,
        available_at: now - 1000,
        lease_owner: 'old-worker',
        lease_until: now + 60_000,
        last_error: null,
        processed_at: null,
      }
    )
    await ctx.sink.flush()
    expect(ctx.delivered).toEqual([['PENDING', 'EXPIRED']])
    const byId = () => Object.fromEntries(ctx.outbox.rows.map((row) => [row.id, row]))
    expect(byId()['row-1'].status).toBe('processed')
    expect(byId()['row-2'].status).toBe('processed')
    expect(byId()['row-3'].status).toBe('processing')
    expect(byId()['row-3'].lease_owner).toBe('old-worker')
  })

  it('retries persistence failures and delivers once the database recovers', async () => {
    const ctx = setup()
    ctx.outbox.failPersist = true
    await ctx.sink.enqueue([messageEvent('M1')])
    expect(ctx.outbox.rows).toHaveLength(0)
    expect(ctx.lines.join('\n')).toContain('persisting inbound events failed')

    ctx.outbox.failPersist = false
    await ctx.clock.advance(1000)
    await ctx.sink.flush()
    expect(ctx.delivered).toEqual([['M1']])
    expect(ctx.outbox.rows[0].status).toBe('processed')
  })

  it('dedupes events enqueued twice with the same dedupe key', async () => {
    const ctx = setup()
    const event = messageEvent('M1')
    await ctx.sink.enqueue([event])
    await ctx.sink.enqueue([event])
    await ctx.sink.flush()
    expect(ctx.outbox.rows).toHaveLength(1)
    expect(ctx.delivered).toEqual([['M1']])
  })

  it('runs cleanup on start and periodically thereafter', async () => {
    const ctx = setup({
      autoStart: true,
      cleanupIntervalMs: 5000,
      pollIntervalMs: 1000,
    })
    ctx.outbox.cleanupResult = 2
    await ctx.sink.flush()
    expect(ctx.outbox.cleanupCalls.length).toBeGreaterThanOrEqual(1)
    const firstCount = ctx.outbox.cleanupCalls.length
    await ctx.clock.advance(6000)
    expect(ctx.outbox.cleanupCalls.length).toBeGreaterThan(firstCount)
  })

  it('releases in-flight rows on stop deadline so the next worker can pick them up', async () => {
    const ctx = setup()
    let releaseDelivery!: (outcome: DeliveryOutcome) => void
    ctx.deliver.mockImplementation(
      () =>
        new Promise<DeliveryOutcome>((resolve) => {
          releaseDelivery = resolve
        })
    )
    await ctx.sink.enqueue([messageEvent('M1')])
    const flushing = ctx.sink.flush()
    for (let i = 0; i < 40; i++) await Promise.resolve()
    expect(ctx.deliver).toHaveBeenCalledTimes(1)
    expect(ctx.outbox.rows[0].status).toBe('processing')

    await ctx.sink.stop()
    expect(ctx.outbox.rows[0].status).toBe('pending')
    expect(ctx.outbox.rows[0].attempts).toBe(0)
    expect(ctx.outbox.rows[0].lease_owner).toBeNull()
    expect(ctx.lines.join('\n')).toContain('durable event sink stopped')

    releaseDelivery({ ok: true, status: 200, failed: [] })
    await flushing
    expect(ctx.clock.activeTimers()).toBe(0)
  })

  it('stops accepting events after stop', async () => {
    const ctx = setup()
    await ctx.sink.stop()
    await ctx.sink.enqueue([messageEvent('M1')])
    expect(ctx.outbox.rows).toHaveLength(0)
    expect(ctx.deliver).not.toHaveBeenCalled()
  })
})

describe('createHttpDeliverer', () => {
  it('POSTs events with the worker secret and reports failed indexes', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response(
        JSON.stringify({
          ok: true,
          processed: 1,
          failed: [{ index: 1, error: 'Event processing failed' }],
        }),
        { status: 200 }
      )
    })
    const deliver = createHttpDeliverer({
      appUrl: 'http://app:3000',
      secret: 'shared-secret',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const rows = [
      { id: 'r1', payload: messageEvent('M1') },
      { id: 'r2', payload: messageEvent('M2') },
    ] as unknown as InboundEventRow[]
    const outcome = await deliver(rows, { logger: testLogger().logger })
    expect(calls[0].url).toBe('http://app:3000/api/internal/whatsapp/events')
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(
      'Bearer shared-secret'
    )
    expect(JSON.parse(String(calls[0].init.body)).events).toHaveLength(2)
    expect(outcome).toEqual({
      ok: true,
      status: 200,
      failed: [{ index: 1, error: 'Event processing failed' }],
    })
  })

  it('reports HTTP errors with the response error detail', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'events[0]: invalid' }), { status: 400 })
    )
    const deliver = createHttpDeliverer({
      appUrl: 'http://app:3000',
      secret: 's',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const outcome = await deliver([{ id: 'r1', payload: messageEvent('M1') }] as unknown as InboundEventRow[], {
      logger: testLogger().logger,
    })
    expect(outcome).toEqual({
      ok: false,
      status: 400,
      failed: [],
      error: 'HTTP 400: events[0]: invalid',
    })
  })

  it('turns network failures into retryable outcomes', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    })
    const { logger, lines } = testLogger('http-deliverer')
    const deliver = createHttpDeliverer({
      appUrl: 'http://app:3000',
      secret: 's',
      logger,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const outcome = await deliver([{ id: 'r1', payload: messageEvent('M1') }] as unknown as InboundEventRow[], {
      logger,
    })
    expect(outcome).toEqual({
      ok: false,
      status: null,
      failed: [],
      error: 'ECONNREFUSED',
    })
    expect(lines.join('\n')).toContain('inbound event delivery failed')
  })
})

describe('createDirectDeliverer', () => {
  it('processes events sequentially and reports per-event failures', async () => {
    const processed: string[] = []
    const { logger, lines } = testLogger('direct-deliverer')
    const deliver = createDirectDeliverer({
      logger,
      processEvent: async (event) => {
        const id = (event as { providerMessageId: string }).providerMessageId
        processed.push(id)
        if (id === 'BAD') throw new Error('pipeline exploded')
      },
    })
    const rows = ['M1', 'BAD', 'M2'].map((id, index) => ({
      id: `r${index}`,
      account_id: 'acc-1',
      payload: messageEvent(id),
    })) as unknown as InboundEventRow[]
    const outcome = await deliver(rows, { logger })
    expect(processed).toEqual(['M1', 'BAD', 'M2'])
    expect(outcome).toEqual({
      ok: true,
      status: 200,
      failed: [{ index: 1, error: 'pipeline exploded' }],
    })
    expect(lines.join('\n')).toContain('inbound event processing failed')
  })
})

describe('createDurableEventSink local spool (Phase 22.1)', () => {
  let dirs: string[] = []

  afterEach(async () => {
    for (const dir of dirs) {
      await fs.rm(dir, { recursive: true, force: true })
    }
    dirs = []
  })

  async function makeSpoolDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'wacrm-sink-spool-test-'))
    dirs.push(dir)
    return dir
  }

  function makeSpool(
    dir: string,
    overrides: Partial<Parameters<typeof createLocalEventSpool>[0]> = {}
  ): LocalEventSpool {
    const { logger } = testLogger('sink-spool')
    return createLocalEventSpool({
      dir,
      logger,
      now: () => 1_700_000_000_000,
      ...overrides,
    })
  }

  it('spools the batch before the DB persist and acks it after success', async () => {
    const dir = await makeSpoolDir()
    const spool = makeSpool(dir)
    const ctx = setup({ spool })
    ctx.outbox.failPersist = true
    await ctx.sink.enqueue([messageEvent('M1')])
    expect(ctx.outbox.rows).toHaveLength(0)
    expect(ctx.lines.join('\n')).toContain('persisting inbound events failed')
    // The batch is durable on disk even though the database write failed.
    const onDisk = await makeSpool(dir).load()
    expect(onDisk.map((record) => record.event.providerMessageId)).toEqual(['M1'])
    expect(ctx.sink.stats?.()).toMatchObject({ unpersisted: 1, spoolEvents: 1 })

    ctx.outbox.failPersist = false
    await ctx.clock.advance(1000)
    await ctx.sink.flush()
    expect(ctx.delivered).toEqual([['M1']])
    expect(ctx.outbox.rows[0].status).toBe('processed')
    expect(await makeSpool(dir).load()).toEqual([])
    expect(ctx.sink.stats?.()).toMatchObject({ unpersisted: 0, spoolEvents: 0 })
    await spool.close()
  })

  it('replays spooled events after a crash before the retry', async () => {
    const dir = await makeSpoolDir()
    const crashed = makeSpool(dir)
    const ctx1 = setup({ spool: crashed })
    ctx1.outbox.failPersist = true
    await ctx1.sink.enqueue([messageEvent('M1'), messageEvent('M2')])
    expect(ctx1.outbox.rows).toHaveLength(0)
    // Simulate a crash: the process dies without stop(); only the spool file remains.
    await crashed.close()

    const restarted = makeSpool(dir)
    const ctx2 = setup({ spool: restarted })
    await ctx2.sink.flush()
    // Same chat: the claim RPC returns the head event first, then the next one.
    expect(ctx2.delivered).toEqual([['M1'], ['M2']])
    expect(ctx2.outbox.rows.map((row) => row.status)).toEqual([
      'processed',
      'processed',
    ])
    expect(await makeSpool(dir).load()).toEqual([])
    await restarted.close()
  })

  it('does not duplicate rows or deliveries when replaying duplicate dedupe keys', async () => {
    const dir = await makeSpoolDir()
    const spool = makeSpool(dir)
    await spool.append([messageEvent('M1')])
    await spool.append([messageEvent('M1')])
    expect(await spool.load()).toHaveLength(2)
    const ctx = setup({ spool })
    await ctx.sink.flush()
    expect(ctx.outbox.rows).toHaveLength(1)
    expect(ctx.delivered).toEqual([['M1']])
    expect(await spool.load()).toEqual([])
    await spool.close()
  })

  it('applies backpressure and rejects the batch when the spool stays full', async () => {
    const dir = await makeSpoolDir()
    const spool = makeSpool(dir, { maxEvents: 1 })
    await spool.append([messageEvent('HELD')])
    const ctx = setup({ spool, spoolFullWaitMs: 30 })
    // The database is down, so the replayed HELD record stays in the spool
    // and the spool remains full while M1 is offered.
    ctx.outbox.failPersist = true
    await expect(ctx.sink.enqueue([messageEvent('M1')])).rejects.toBeInstanceOf(
      EventSpoolFullError
    )
    expect(ctx.outbox.rows).toHaveLength(0)
    expect(ctx.lines.join('\n')).toContain('rejecting event batch')

    ctx.outbox.failPersist = false
    await ctx.clock.advance(1000)
    await ctx.sink.flush()
    expect(ctx.delivered).toEqual([['HELD']])
    await ctx.sink.enqueue([messageEvent('M1')])
    await ctx.sink.flush()
    expect(ctx.outbox.rows).toHaveLength(2)
    expect(ctx.delivered).toEqual([['HELD'], ['M1']])
    await spool.close()
  })

  it('degrades to the in-memory path when the spool cannot write', async () => {
    const broken: LocalEventSpool = {
      append: async () => {
        throw new Error('ENOSPC: no space left on device')
      },
      ack: async () => undefined,
      load: async () => [],
      stats: () => ({ events: 0, bytes: 0, maxEvents: 10, maxBytes: 1024 }),
      waitForCapacity: async () => false,
      close: async () => undefined,
    }
    const ctx = setup({ spool: broken })
    await ctx.sink.enqueue([messageEvent('M1')])
    await ctx.sink.flush()
    expect(ctx.outbox.rows).toHaveLength(1)
    expect(ctx.delivered).toEqual([['M1']])
    expect(ctx.lines.join('\n')).toContain(
      'local inbound event spool failed; continuing in memory'
    )
  })

  it('leaves failed-persist events in the spool on stop and reports them', async () => {
    const dir = await makeSpoolDir()
    const spool = makeSpool(dir)
    const ctx = setup({ spool })
    ctx.outbox.failPersist = true
    await ctx.sink.enqueue([messageEvent('M1')])
    await ctx.sink.stop()
    expect(ctx.lines.join('\n')).toContain(
      'inbound events left in the local spool for replay'
    )
    const remaining = await makeSpool(dir).load()
    expect(remaining.map((record) => record.event.providerMessageId)).toEqual(['M1'])
  })
})
