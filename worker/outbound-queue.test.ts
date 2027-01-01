import { afterEach, describe, expect, it, vi } from 'vitest'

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
  } = {}
) {
  const db = createFakeSupabase({
    tables: opts.tables,
    rpc:
      opts.rpc ??
      ((name) => {
        if (name === 'claim_whatsapp_outbound_queue') return { data: opts.rows ?? [] }
        return { data: null }
      }),
  })
  const manager = {
    send: vi.fn(async () => ({
      providerMessageId: 'OUT-1',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
      timestamp: 1_700_000_200,
    })),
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
  })
  return { consumer, db, manager, pacer, acquireSpy, lines }
}

function completionCalls(db: ReturnType<typeof setup>['db']) {
  return db.rpcCalls
    .filter((c) => c.name === 'complete_whatsapp_outbound_queue')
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
    expect(completionCalls(ctx.db)).toEqual([
      {
        p_id: 'row-1',
        p_worker_id: 'worker-test',
        p_status: 'queued',
        p_result: null,
        p_error: 'session is pairing',
        p_retry_at: '2023-11-14T22:13:25.000Z',
      },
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
      .mockRejectedValueOnce(new WorkerError('not_connected', 'session is disconnected'))
      .mockRejectedValueOnce(new WorkerError('unsupported', 'media not supported'))
      .mockRejectedValueOnce(new WorkerError('bad_request', 'invalid recipient'))
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(0)
    expect(completionCalls(ctx.db)).toEqual([
      expect.objectContaining({
        p_id: 'row-1',
        p_status: 'failed',
        p_error: 'session is disconnected',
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
    broadcasts: [{ id: 'bc-1', status: 'sending' }],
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
    expect(ctx.db.updates).toContainEqual({
      table: 'broadcast_recipients',
      patch: expect.objectContaining({
        status: 'sent',
        whatsapp_message_id: 'OUT-1',
        error_message: null,
      }),
      filters: [['id', 'rec-1']],
    })
    expect(ctx.db.updates).toContainEqual(
      expect.objectContaining({
        table: 'broadcasts',
        patch: expect.objectContaining({ status: 'sent' }),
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
})
