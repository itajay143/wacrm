import { afterEach, describe, expect, it, vi } from 'vitest'

const messageRecorder = vi.hoisted(() => ({
  recordBroadcastMessage: vi.fn(async () => ({
    id: 'msg-1',
    conversationId: 'conv-1',
    created: true,
  })),
}))

vi.mock('../src/lib/whatsapp/broadcast-message', () => messageRecorder)

import { WorkerError } from './errors'
import { OutboundQueueConsumer, type OutboundQueueRow } from './outbound-queue'
import { TokenBucketPacer } from './pacer'
import type { SessionManager } from './session-manager'
import {
  createFakeSupabase,
  testLogger,
  type Row,
  type RpcHandler,
} from './test-helpers'
import type { WorkerSendResult } from '../src/lib/whatsapp/worker-protocol'

function queueRow(overrides: Partial<OutboundQueueRow> = {}): OutboundQueueRow {
  return {
    id: 'row-1',
    account_id: 'acc-1',
    kind: 'text',
    payload: { to: '+15551230000', text: 'hello' },
    attempts: 1,
    max_attempts: 5,
    status: 'claimed',
    ...overrides,
  }
}

function setup(
  opts: {
    rpc?: RpcHandler
    rows?: OutboundQueueRow[]
    tables?: Record<string, Row[]>
    pollIntervalMs?: number
    now?: () => number
    leaseSeconds?: number
  } = {}
) {
  const baseRpc: RpcHandler =
    opts.rpc ??
    ((name) => {
      if (name === 'claim_whatsapp_outbound_queue') return { data: opts.rows ?? [] }
      return { data: null }
    })
  const db = createFakeSupabase({
    tables: opts.tables,
    rpc: async (name, args) => {
      const result = await baseRpc(name, args)
      const completeNames = [
        'complete_whatsapp_outbound_queue',
        'complete_whatsapp_outbound_queue_broadcast',
        'defer_whatsapp_outbound_queue',
        'renew_whatsapp_outbound_queue_lease',
      ]
      const normalized =
        completeNames.includes(name) &&
        !result.error &&
        (result.data === null || result.data === undefined)
          ? { ...result, data: true }
          : result
      if (
        name === 'complete_whatsapp_outbound_queue_broadcast' &&
        normalized.data === true
      ) {
        const recipient = (db.tables.broadcast_recipients ?? []).find(
          (r) => r.id === args.p_recipient_id && r.broadcast_id === args.p_broadcast_id
        )
        if (recipient && args.p_recipient_status === 'sent') {
          recipient.status = 'sent'
          recipient.sent_at = '2023-11-14T22:13:20.000Z'
          const resultPayload = args.p_result as {
            providerMessageId?: string
            parts?: Array<{ providerMessageId?: string }>
          } | null
          recipient.whatsapp_message_id = resultPayload?.providerMessageId ?? null
          if (
            Array.isArray(resultPayload?.parts) &&
            resultPayload.parts.length > 1
          ) {
            recipient.whatsapp_message_ids = resultPayload.parts
              .map((part) => part.providerMessageId)
              .filter(Boolean)
          }
          recipient.error_message = null
        } else if (recipient && args.p_recipient_status === 'failed') {
          recipient.status = 'failed'
          recipient.error_message = args.p_error ?? null
        }
      }
      return normalized
    },
  })
  const manager = {
    send: vi.fn(
      async (): Promise<WorkerSendResult> => ({
        providerMessageId: 'OUT-1',
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
        timestamp: 1_700_000_200,
      })
    ),
  }
  const { logger, lines } = testLogger('queue-test')
  const pacer = new TokenBucketPacer({
    ratePerSec: 1000,
    burst: 1000,
    now: opts.now ?? (() => 1_700_000_000_000),
  })
  const acquireSpy = vi.spyOn(pacer, 'acquire')
  const consumer = new OutboundQueueConsumer({
    supabase: db.client,
    manager: manager as unknown as SessionManager,
    logger,
    workerId: 'worker-test',
    pollIntervalMs: opts.pollIntervalMs ?? 1000,
    pacer,
    now: opts.now ?? (() => 1_700_000_000_000),
    retryBaseMs: 5000,
    retryMaxMs: 20_000,
    ...(opts.leaseSeconds ? { leaseSeconds: opts.leaseSeconds } : {}),
  })
  return { consumer, db, manager, pacer, acquireSpy, lines }
}

function completionCalls(db: ReturnType<typeof setup>['db']) {
  return db.rpcCalls
    .filter(
      (c) =>
        c.name === 'complete_whatsapp_outbound_queue' ||
        c.name === 'complete_whatsapp_outbound_queue_broadcast'
    )
    .map((c) => c.args)
}

function deferCalls(db: ReturnType<typeof setup>['db']) {
  return db.rpcCalls
    .filter((c) => c.name === 'defer_whatsapp_outbound_queue')
    .map((c) => c.args)
}

describe('OutboundQueueConsumer.pollOnce', () => {
  it('claims, paces, sends text and marks the row sent', async () => {
    const ctx = setup({ rows: [queueRow()] })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'claim_whatsapp_outbound_queue',
      args: { p_worker_id: 'worker-test', p_limit: 5, p_lease_seconds: 60 },
    })
    expect(ctx.acquireSpy).toHaveBeenCalledWith('acc-1')
    expect(ctx.manager.send).toHaveBeenCalledWith('acc-1', {
      accountId: 'acc-1',
      kind: 'text',
      to: '+15551230000',
      text: 'hello',
    })
    expect(completionCalls(ctx.db)).toEqual([
      {
        p_id: 'row-1',
        p_worker_id: 'worker-test',
        p_status: 'sent',
        p_result: {
          providerMessageId: 'OUT-1',
          key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
          timestamp: 1_700_000_200,
        },
        p_error: null,
        p_retry_at: null,
      },
    ])
  })

  it('forwards contextMessageId and supports reaction rows', async () => {
    const ctx = setup({
      rows: [
        queueRow({
          id: 'row-1',
          payload: { to: '+15551230000', text: 'reply', contextMessageId: 'IN-1' },
        }),
        queueRow({
          id: 'row-2',
          kind: 'reaction',
          payload: { to: '+15551230000', targetMessageId: 'IN-1', emoji: '👍' },
        }),
      ],
    })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(2)
    expect(ctx.manager.send).toHaveBeenNthCalledWith(1, 'acc-1', {
      accountId: 'acc-1',
      kind: 'text',
      to: '+15551230000',
      text: 'reply',
      contextMessageId: 'IN-1',
    })
    expect(ctx.manager.send).toHaveBeenNthCalledWith(2, 'acc-1', {
      accountId: 'acc-1',
      kind: 'reaction',
      to: '+15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
    })
  })

  it('fails unsupported kinds permanently with a clear message', async () => {
    const ctx = setup({ rows: [queueRow({ kind: 'media', payload: { url: 'x' } })] })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(ctx.manager.send).not.toHaveBeenCalled()
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_id: 'row-1',
        p_status: 'failed',
        p_error: 'Queued media messages are not supported yet in this phase',
      }),
    ])
  })

  it('fails text rows with invalid payloads permanently', async () => {
    const ctx = setup({ rows: [queueRow({ payload: { to: '', text: 'hi' } })] })
    await ctx.consumer.pollOnce()
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_status: 'failed',
        p_error: 'Queued text row needs payload.to and payload.text',
      }),
    ])
  })

  it('requeues retryable failures with exponential backoff', async () => {
    const ctx = setup({
      rows: [
        queueRow({ id: 'row-1', attempts: 1 }),
        queueRow({ id: 'row-2', attempts: 2 }),
        queueRow({ id: 'row-3', attempts: 3 }),
      ],
    })
    ctx.manager.send
      .mockRejectedValueOnce(new WorkerError('not_connected', 'session is pairing'))
      .mockRejectedValueOnce(new WorkerError('send_failed', 'timeout'))
      .mockRejectedValueOnce(new WorkerError('send_failed', 'timeout'))
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(deferCalls(ctx.db)).toEqual([
      {
        p_id: 'row-1',
        p_worker_id: 'worker-test',
        p_error: 'session is pairing',
        p_retry_at: '2023-11-14T22:13:25.000Z',
      },
    ])
    expect(completionCalls(ctx.db)).toEqual([
      {
        p_id: 'row-2',
        p_worker_id: 'worker-test',
        p_status: 'queued',
        p_result: null,
        p_error: 'timeout',
        p_retry_at: '2023-11-14T22:13:30.000Z',
      },
      {
        p_id: 'row-3',
        p_worker_id: 'worker-test',
        p_status: 'queued',
        p_result: null,
        p_error: 'timeout',
        p_retry_at: '2023-11-14T22:13:40.000Z',
      },
    ])
  })

  it('fails permanently when attempts are exhausted or the error is terminal', async () => {
    const ctx = setup({
      rows: [
        queueRow({ id: 'row-1', attempts: 5, max_attempts: 5 }),
        queueRow({ id: 'row-2', attempts: 1, max_attempts: 5 }),
        queueRow({ id: 'row-3', attempts: 1, max_attempts: 5 }),
      ],
    })
    ctx.manager.send
      .mockRejectedValueOnce(new WorkerError('send_failed', 'timed out'))
      .mockRejectedValueOnce(new WorkerError('unsupported', 'media not supported'))
      .mockRejectedValueOnce(new WorkerError('bad_request', 'invalid recipient'))
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_id: 'row-1',
        p_status: 'failed',
        p_error: 'timed out',
        p_retry_at: null,
      }),
      expect.objectContaining({
        p_id: 'row-2',
        p_status: 'failed',
        p_error: 'media not supported',
      }),
      expect.objectContaining({
        p_id: 'row-3',
        p_status: 'failed',
        p_error: 'invalid recipient',
      }),
    ])
    expect(ctx.lines.join('\n')).toContain('outbound queue row failed permanently')
  })

  it('defers not_connected even when the row is at max attempts', async () => {
    const ctx = setup({
      rows: [queueRow({ id: 'row-1', attempts: 5, max_attempts: 5 })],
    })
    ctx.manager.send.mockRejectedValueOnce(
      new WorkerError('not_connected', 'session is pairing')
    )
    await ctx.consumer.pollOnce()
    expect(deferCalls(ctx.db)).toHaveLength(1)
    expect(completionCalls(ctx.db)).toEqual([])
  })

  it('sends a deferred row once the session reconnects', async () => {
    const row = queueRow({ id: 'row-1', attempts: 1 })
    const ctx = setup({ rows: [row] })
    ctx.manager.send.mockRejectedValueOnce(
      new WorkerError('not_connected', 'session is pairing')
    )
    await ctx.consumer.pollOnce()
    expect(deferCalls(ctx.db)).toHaveLength(1)
    expect(completionCalls(ctx.db)).toEqual([])

    // Reconnect: the next claim hands the same row back and the send succeeds.
    await ctx.consumer.pollOnce()
    expect(ctx.manager.send).toHaveBeenCalledTimes(2)
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({ p_id: 'row-1', p_status: 'sent' }),
    ])
    expect(deferCalls(ctx.db)).toHaveLength(1)
  })

  it('warns when a not_connected deferral outlives the stall threshold', async () => {
    let nowMs = 1_700_000_000_000
    const createdAt = new Date(nowMs - 16 * 60 * 1000).toISOString()
    const ctx = setup({
      rows: [queueRow({ id: 'row-1', created_at: createdAt })],
      now: () => nowMs,
    })
    ctx.manager.send.mockRejectedValue(
      new WorkerError('not_connected', 'session is pairing')
    )
    await ctx.consumer.pollOnce()
    expect(ctx.lines.join('\n')).toContain(
      'outbound queue row stalled while session is disconnected'
    )

    nowMs += 1000
    const fresh = setup({
      rows: [
        queueRow({
          id: 'row-2',
          created_at: new Date(nowMs - 60 * 1000).toISOString(),
        }),
      ],
      now: () => nowMs,
    })
    fresh.manager.send.mockRejectedValue(
      new WorkerError('not_connected', 'session is pairing')
    )
    await fresh.consumer.pollOnce()
    expect(deferCalls(fresh.db)).toHaveLength(1)
    expect(fresh.lines.join('\n')).not.toContain('stalled while session is disconnected')
  })

  it('fails permanently on a non-retryable send failure without burning attempts', async () => {
    const ctx = setup({
      rows: [queueRow({ id: 'row-1', attempts: 1, max_attempts: 5 })],
    })
    ctx.manager.send.mockRejectedValueOnce(
      new WorkerError('send_failed', 'invalid recipient', 502, {
        failure: { code: 400, title: 'Invalid request', details: 'bad number' },
        action: 'none',
        retryable: false,
      })
    )
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_id: 'row-1',
        p_status: 'failed',
        p_error: '[400] Invalid request: bad number',
        p_retry_at: null,
      }),
    ])
  })

  it('treats unexpected errors as retryable until attempts are exhausted', async () => {
    const ctx = setup({ rows: [queueRow({ attempts: 1, max_attempts: 3 })] })
    ctx.manager.send.mockRejectedValueOnce(new Error('socket exploded'))
    await ctx.consumer.pollOnce()
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_status: 'queued',
        p_error: 'socket exploded',
      }),
    ])
  })

  it('returns 0 and warns when the claim RPC errors', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_outbound_queue') {
          return { error: { message: 'queue unavailable' } }
        }
        return { data: null }
      },
    })
    expect(await ctx.consumer.pollOnce()).toBe(0)
    expect(ctx.lines.join('\n')).toContain('claiming outbound queue rows failed')
  })

  it('logs but continues when the completion RPC errors', async () => {
    const ctx = setup({
      rows: [queueRow()],
      rpc: (name) => {
        if (name === 'claim_whatsapp_outbound_queue') return { data: [queueRow()] }
        if (name === 'complete_whatsapp_outbound_queue') {
          return { error: { message: 'complete failed' } }
        }
        return { data: null }
      },
    })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(ctx.lines.join('\n')).toContain('completing outbound queue row failed')
  })
})

describe('OutboundQueueConsumer lease and tenant safety', () => {
  it('renews the lease while a slow send is in flight', async () => {
    vi.useFakeTimers()
    const ctx = setup({ rows: [queueRow()], leaseSeconds: 60 })
    let resolveSend!: (value: {
      providerMessageId: string
      key: { remoteJid: string; id: string; fromMe: boolean }
      timestamp: number
    }) => void
    ctx.manager.send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve
        })
    )
    const poll = ctx.consumer.pollOnce()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(
      ctx.db.rpcCalls.filter((c) => c.name === 'renew_whatsapp_outbound_queue_lease')
    ).toEqual([
      {
        name: 'renew_whatsapp_outbound_queue_lease',
        args: { p_id: 'row-1', p_worker_id: 'worker-test', p_lease_seconds: 60 },
      },
    ])
    resolveSend({
      providerMessageId: 'OUT-1',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
      timestamp: 1_700_000_200,
    })
    await poll
    vi.useRealTimers()
  })

  it('does not overlap lease renewals for the same row when a renewal is slow', async () => {
    vi.useFakeTimers()
    const pendingRenewals: Array<() => void> = []
    let renewCalls = 0
    const ctx = setup({
      rows: [queueRow()],
      leaseSeconds: 60,
      rpc: (name) => {
        if (name === 'claim_whatsapp_outbound_queue') return { data: [queueRow()] }
        if (name === 'renew_whatsapp_outbound_queue_lease') {
          renewCalls += 1
          if (renewCalls === 1) {
            return new Promise((resolve) => {
              pendingRenewals.push(() => resolve({ data: true }))
            })
          }
          return { data: true }
        }
        return { data: null }
      },
    })
    let resolveSend!: (value: WorkerSendResult) => void
    ctx.manager.send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve
        })
    )
    const poll = ctx.consumer.pollOnce()
    // Renewal interval is leaseSeconds / 3 = 20 s.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(renewCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(renewCalls).toBe(1)
    pendingRenewals[0]()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(renewCalls).toBe(2)
    resolveSend({
      providerMessageId: 'OUT-1',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
      timestamp: 1_700_000_200,
    })
    await poll
    vi.useRealTimers()
  })

  it('renews leases for every claimed row while an earlier row is still in flight', async () => {
    vi.useFakeTimers()
    const rows = [
      queueRow(),
      queueRow({
        id: 'row-2',
        payload: { to: '+15551230001', text: 'second' },
      }),
    ]
    const ctx = setup({ rows, leaseSeconds: 60 })
    let resolveFirst!: (value: WorkerSendResult) => void
    ctx.manager.send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        })
    )
    const poll = ctx.consumer.pollOnce()
    await vi.advanceTimersByTimeAsync(20_000)

    const renewals = () =>
      ctx.db.rpcCalls
        .filter((c) => c.name === 'renew_whatsapp_outbound_queue_lease')
        .map((c) => c.args.p_id)
    expect(renewals()).toEqual(
      expect.arrayContaining(['row-1', 'row-2'])
    )

    resolveFirst({
      providerMessageId: 'OUT-1',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
      timestamp: 1_700_000_200,
    })
    await poll
    expect(completionCalls(ctx.db).map((c) => c.p_id)).toEqual([
      'row-1',
      'row-2',
    ])

    // Completed rows are no longer renewed.
    const afterCompletion = ctx.db.rpcCalls.filter(
      (c) => c.name === 'renew_whatsapp_outbound_queue_lease'
    ).length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(
      ctx.db.rpcCalls.filter(
        (c) => c.name === 'renew_whatsapp_outbound_queue_lease'
      ).length
    ).toBe(afterCompletion)
    vi.useRealTimers()
  })

  it('skips recipient finalization when the completion RPC reports a lost lease', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    const ctx = setup({
      rows: [templateQueueRow()],
      tables,
      rpc: (name) => {
        if (name === 'claim_whatsapp_outbound_queue') return { data: [templateQueueRow()] }
        if (name === 'complete_whatsapp_outbound_queue_broadcast') {
          return { data: false }
        }
        return { data: null }
      },
    })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('pending')
    expect(ctx.db.tables.broadcasts[0].status).toBe('sending')
    expect(ctx.lines.join('\n')).toContain('lease may have been lost')
  })

  it('does not finalize a broadcast owned by another account', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    tables.broadcasts = [{ id: 'bc-1', account_id: 'other-account', status: 'sending' }]
    const ctx = setup({ rows: [templateQueueRow()], tables })
    await ctx.consumer.pollOnce()
    expect(ctx.db.tables.broadcasts[0].status).toBe('sending')
    expect(ctx.lines.join('\n')).toContain('account scope mismatch')
  })
})

describe('OutboundQueueConsumer scheduling', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('polls on an interval until stopped', async () => {
    vi.useFakeTimers()
    const ctx = setup({
      pollIntervalMs: 1000,
      rpc: (name) => {
        if (name === 'claim_whatsapp_outbound_queue') return { data: [] }
        return { data: null }
      },
    })
    ctx.consumer.start()
    ctx.consumer.start()
    await vi.advanceTimersByTimeAsync(1000)
    const claims = () =>
      ctx.db.rpcCalls.filter((c) => c.name === 'claim_whatsapp_outbound_queue')
        .length
    expect(claims()).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(claims()).toBe(3)
    ctx.consumer.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(claims()).toBe(3)
  })
})


const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'promo',
  category: 'Marketing',
  language: 'en_US',
  body_text: 'Hi {{1}}',
  buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }],
  created_at: '2027-01-01T00:00:00Z',
}

function templateQueueRow(
  overrides: Partial<OutboundQueueRow> = {}
): OutboundQueueRow {
  return queueRow({
    id: 'row-tpl-1',
    kind: 'template',
    broadcast_id: 'bc-1',
    recipient_id: 'rec-1',
    payload: {
      version: 1,
      accountId: 'acc-1',
      broadcastId: 'bc-1',
      recipientId: 'rec-1',
      to: '15551230000',
      templateName: 'promo',
      templateLanguage: 'en_US',
      templateParams: ['Ada'],
      template: TEMPLATE_ROW,
      messageParams: { headerText: 'Hello' },
    },
    ...overrides,
  })
}

function broadcastTables(): Record<string, Row[]> {
  return {
    broadcast_recipients: [
      {
        id: 'rec-1',
        broadcast_id: 'bc-1',
        status: 'pending',
        sent_at: null,
        whatsapp_message_id: null,
        error_message: null,
      },
      {
        id: 'rec-2',
        broadcast_id: 'bc-1',
        status: 'pending',
        sent_at: null,
        whatsapp_message_id: null,
        error_message: null,
      },
    ],
    broadcasts: [{ id: 'bc-1', account_id: 'acc-1', status: 'sending' }],
    message_templates: [],
  }
}

describe('OutboundQueueConsumer template rows (broadcast queue)', () => {
  it('claims a template row, dispatches rendered parts and updates recipient + broadcast', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    const ctx = setup({ rows: [templateQueueRow()], tables })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(ctx.manager.send).toHaveBeenCalledWith('acc-1', {
      accountId: 'acc-1',
      kind: 'template',
      to: '15551230000',
      templateName: 'promo',
      language: 'en_US',
      template: TEMPLATE_ROW,
      params: ['Ada'],
      messageParams: { headerText: 'Hello' },
    })
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_id: 'row-tpl-1',
        p_account_id: 'acc-1',
        p_broadcast_id: 'bc-1',
        p_recipient_id: 'rec-1',
        p_recipient_status: 'sent',
        p_status: 'sent',
        p_result: expect.objectContaining({ providerMessageId: 'OUT-1' }),
      }),
    ])
    expect(ctx.db.tables.broadcast_recipients[0]).toMatchObject({
      id: 'rec-1',
      status: 'sent',
      sent_at: '2023-11-14T22:13:20.000Z',
      whatsapp_message_id: 'OUT-1',
      error_message: null,
    })
    expect(ctx.db.tables.broadcasts[0].status).toBe('sent')
    expect(ctx.db.updates).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        patch: expect.objectContaining({ status: 'sent' }),
        filters: expect.arrayContaining([
          ['id', 'bc-1'],
          ['account_id', 'acc-1'],
        ]),
      })
    )
  })

  it('reloads the template row from message_templates when the snapshot is null', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    tables.message_templates = [{ ...TEMPLATE_ROW, account_id: 'acc-1' }]
    const row = templateQueueRow()
    row.payload = {
      ...(row.payload as Record<string, unknown>),
      template: null,
    }
    const ctx = setup({ rows: [row], tables })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(ctx.manager.send).toHaveBeenCalledWith(
      'acc-1',
      expect.objectContaining({
        kind: 'template',
        templateName: 'promo',
        template: expect.objectContaining({ id: 'tpl-1', name: 'promo' }),
      })
    )
  })

  it('fails a template row permanently when the template is unavailable', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    const row = templateQueueRow()
    row.payload = {
      ...(row.payload as Record<string, unknown>),
      template: null,
      templateName: 'missing',
    }
    const ctx = setup({ rows: [row], tables })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(ctx.manager.send).not.toHaveBeenCalled()
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_status: 'failed',
        p_error: 'Template "missing" is not available locally',
      }),
    ])
    expect(ctx.db.tables.broadcast_recipients[0]).toMatchObject({
      status: 'failed',
      error_message: 'Template "missing" is not available locally',
    })
    expect(ctx.db.tables.broadcasts[0].status).toBe('failed')
  })

  it('formats mapped Baileys failures on recipient rows', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    const ctx = setup({ rows: [templateQueueRow()], tables })
    ctx.manager.send.mockRejectedValueOnce(
      new WorkerError('bad_request', 'template render failed')
    )
    await ctx.consumer.pollOnce()
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_status: 'failed',
        p_error: 'template render failed',
      }),
    ])
    expect(ctx.db.tables.broadcast_recipients[0]).toMatchObject({
      status: 'failed',
      error_message: 'template render failed',
    })
  })

  it('persists every part id for a multi-part template result', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    const ctx = setup({ rows: [templateQueueRow()], tables })
    const part1 = {
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'OUT-1',
      fromMe: true,
    }
    const part2 = {
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'OUT-2',
      fromMe: true,
    }
    ctx.manager.send.mockResolvedValueOnce({
      providerMessageId: 'OUT-1',
      key: part1,
      timestamp: 1_700_000_200,
      parts: [
        { providerMessageId: 'OUT-1', key: part1, timestamp: 1_700_000_200 },
        { providerMessageId: 'OUT-2', key: part2, timestamp: 1_700_000_201 },
      ],
    })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(completionCalls(ctx.db)[0].p_result).toMatchObject({
      providerMessageId: 'OUT-1',
      parts: [
        { providerMessageId: 'OUT-1' },
        { providerMessageId: 'OUT-2' },
      ],
    })
    expect(ctx.db.tables.broadcast_recipients[0]).toMatchObject({
      status: 'sent',
      whatsapp_message_id: 'OUT-1',
      whatsapp_message_ids: ['OUT-1', 'OUT-2'],
    })
  })

  it('requeues retryable failures without touching the recipient and penalizes rate limits', async () => {
    const tables = broadcastTables()
    tables.broadcast_recipients = [tables.broadcast_recipients[0]]
    const ctx = setup({ rows: [templateQueueRow()], tables })
    const penalizeSpy = vi.spyOn(ctx.pacer, 'penalize')
    ctx.manager.send.mockRejectedValueOnce(
      new WorkerError('send_failed', 'rate-overlimit', 502, {
        failure: {
          code: 429,
          title: 'Rate limited by WhatsApp',
          details: 'Slow down.',
        },
        action: 'retry',
        retryable: true,
      })
    )
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_status: 'queued',
        p_error: '[429] Rate limited by WhatsApp: Slow down.',
        p_retry_at: '2023-11-14T22:13:25.000Z',
      }),
    ])
    expect(penalizeSpy).toHaveBeenCalledWith('acc-1', 5000)
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('pending')
    expect(ctx.db.tables.broadcasts[0].status).toBe('sending')
  })

  it('keeps the broadcast sending until every recipient row is done', async () => {
    const tables = broadcastTables()
    const second = templateQueueRow({ id: 'row-tpl-2', recipient_id: 'rec-2' })
    second.payload = {
      ...(second.payload as Record<string, unknown>),
      recipientId: 'rec-2',
    }
    const ctx = setup({
      rows: [templateQueueRow(), second],
      tables,
    })
    ctx.manager.send
      .mockResolvedValueOnce({
        providerMessageId: 'OUT-1',
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
        timestamp: 1_700_000_200,
      })
      .mockRejectedValueOnce(new WorkerError('bad_request', 'bad recipient'))
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(ctx.db.tables.broadcast_recipients).toEqual([
      expect.objectContaining({ id: 'rec-1', status: 'sent', whatsapp_message_id: 'OUT-1' }),
      expect.objectContaining({ id: 'rec-2', status: 'failed', error_message: 'bad recipient' }),
    ])
    // One sent, one failed → broadcast is `sent`, not `failed`.
    expect(ctx.db.tables.broadcasts[0].status).toBe('sent')
  })

  it('does not send a claimed row when the broadcast was cancelled before dispatch', async () => {
    const tables = broadcastTables()
    tables.broadcasts = [{ id: 'bc-1', account_id: 'acc-1', status: 'cancelled' }]
    tables.broadcast_recipients = [
      { ...tables.broadcast_recipients[0], status: 'cancelled' },
    ]
    const ctx = setup({ rows: [templateQueueRow()], tables })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(ctx.manager.send).not.toHaveBeenCalled()
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_id: 'row-tpl-1',
        p_account_id: 'acc-1',
        p_broadcast_id: 'bc-1',
        p_recipient_id: 'rec-1',
        p_status: 'cancelled',
        p_error: 'Broadcast cancelled',
        p_recipient_status: null,
      }),
    ])
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('cancelled')
    expect(ctx.db.tables.broadcasts[0].status).toBe('cancelled')
    expect(ctx.lines.join('\n')).toContain('cancelled with its broadcast')
  })

  it('completes an in-flight send as sent when cancellation lands mid-send, keeping the broadcast cancelled', async () => {
    const tables = broadcastTables()
    const ctx = setup({ rows: [templateQueueRow()], tables })
    ctx.manager.send.mockImplementationOnce(async () => {
      // Cancel lands while the send is in flight.
      ctx.db.tables.broadcasts[0].status = 'cancelled'
      ctx.db.tables.broadcast_recipients[0].status = 'cancelled'
      return {
        providerMessageId: 'OUT-1',
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
        timestamp: 1_700_000_200,
      }
    })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(ctx.manager.send).toHaveBeenCalledTimes(1)
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_status: 'sent',
        p_recipient_status: 'sent',
      }),
    ])
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('sent')
    expect(ctx.db.tables.broadcasts[0].status).toBe('cancelled')
    expect(
      ctx.db.updates.filter(
        (u) => u.table === 'broadcasts' && u.patch.status === 'sent'
      )
    ).toEqual([])
  })

  it('keeps a row cancelled instead of failing or requeueing when the send fails after cancellation', async () => {
    const tables = broadcastTables()
    const ctx = setup({ rows: [templateQueueRow()], tables })
    ctx.manager.send.mockImplementationOnce(async () => {
      ctx.db.tables.broadcasts[0].status = 'cancelled'
      ctx.db.tables.broadcast_recipients[0].status = 'cancelled'
      throw new WorkerError('send_failed', 'socket closed')
    })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_id: 'row-tpl-1',
        p_status: 'cancelled',
        p_error: 'socket closed',
        p_recipient_status: null,
      }),
    ])
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('cancelled')
    expect(ctx.db.tables.broadcasts[0].status).toBe('cancelled')
    expect(ctx.lines.join('\n')).toContain('cancelled after broadcast cancellation')
  })

  it('cancels instead of deferring when the session is disconnected after cancellation', async () => {
    const tables = broadcastTables()
    const ctx = setup({ rows: [templateQueueRow()], tables })
    ctx.manager.send.mockImplementationOnce(async () => {
      ctx.db.tables.broadcasts[0].status = 'cancelled'
      ctx.db.tables.broadcast_recipients[0].status = 'cancelled'
      throw new WorkerError('not_connected', 'session is pairing')
    })
    await ctx.consumer.pollOnce()
    expect(deferCalls(ctx.db)).toEqual([])
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_status: 'cancelled',
        p_recipient_status: null,
      }),
    ])
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('cancelled')
  })
})

describe('OutboundQueueConsumer.stats', () => {
  it('counts queued, processing and failed rows and the oldest queued age', async () => {
    const ctx = setup({
      now: () => 1_700_000_000_000,
      tables: {
        whatsapp_outbound_queue: [
          { id: 'q1', status: 'queued', created_at: '2023-11-14T22:13:00.000Z' },
          { id: 'q2', status: 'queued', created_at: '2023-11-14T22:13:10.000Z' },
          { id: 'p1', status: 'processing', created_at: '2023-11-14T22:13:05.000Z' },
          { id: 'f1', status: 'failed', created_at: '2023-11-14T22:12:00.000Z' },
          { id: 's1', status: 'sent', created_at: '2023-11-14T22:11:00.000Z' },
        ],
      },
    })
    const stats = await ctx.consumer.stats()
    expect(stats).toEqual({
      queued: 2,
      processing: 1,
      failed: 1,
      oldestQueuedAgeMs: 20_000,
    })
  })

  it('returns null when the queue cannot be read', async () => {
    const { logger } = testLogger('queue-stats')
    const consumer = new OutboundQueueConsumer({
      supabase: {
        from: () => {
          throw new Error('db down')
        },
      } as never,
      manager: {} as SessionManager,
      logger,
      workerId: 'worker-test',
      pollIntervalMs: 1000,
      pacer: new TokenBucketPacer({ ratePerSec: 10, burst: 10 }),
    })
    await expect(consumer.stats()).resolves.toBeNull()
  })
})

describe('OutboundQueueConsumer broadcast message rows (Phase 22.4)', () => {
  it('records a broadcast template send in the contact conversation before completing the row', async () => {
    messageRecorder.recordBroadcastMessage.mockClear()
    const tables = broadcastTables()
    const ctx = setup({ rows: [templateQueueRow()], tables })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(messageRecorder.recordBroadcastMessage).toHaveBeenCalledTimes(1)
    expect(messageRecorder.recordBroadcastMessage).toHaveBeenCalledWith(
      ctx.db.client,
      expect.objectContaining({
        accountId: 'acc-1',
        broadcastId: 'bc-1',
        recipientId: 'rec-1',
        providerMessageId: 'OUT-1',
        templateName: 'promo',
        content: null,
      })
    )
    expect(completionCalls(ctx.db)).toHaveLength(1)
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('sent')
  })

  it('still completes the row when recording the message row throws', async () => {
    messageRecorder.recordBroadcastMessage.mockClear()
    messageRecorder.recordBroadcastMessage.mockRejectedValueOnce(new Error('db down'))
    const tables = broadcastTables()
    const ctx = setup({ rows: [templateQueueRow()], tables })
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(completionCalls(ctx.db)).toHaveLength(1)
    expect(ctx.db.tables.broadcast_recipients[0].status).toBe('sent')
    expect(ctx.lines.join('\n')).toContain('recording broadcast message row failed')
  })

  it('does not record message rows for non-broadcast queue rows', async () => {
    messageRecorder.recordBroadcastMessage.mockClear()
    const ctx = setup({ rows: [queueRow()] })
    await ctx.consumer.pollOnce()
    expect(messageRecorder.recordBroadcastMessage).not.toHaveBeenCalled()
  })
})
