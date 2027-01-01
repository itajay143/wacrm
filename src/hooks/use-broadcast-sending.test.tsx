// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, renderHook } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  hasOp,
  type QueryCall,
  type QueryResult,
  type RpcCall,
} from '@/test/supabase-mock'
import type { BroadcastRecipient, Contact, MessageTemplate } from '@/types'
import {
  useBroadcastSending,
  type BroadcastSendOutcome,
} from './use-broadcast-sending'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  accountId: 'acct-1' as string | null,
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: mocks.accountId }),
}))

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'c1',
    user_id: 'user-1',
    account_id: 'acct-1',
    phone: '+15550001111',
    name: 'Ada Lovelace',
    email: 'ada@example.test',
    company: 'Analytical',
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as Contact
}

function template(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-1',
    account_id: 'acct-1',
    name: 'promo',
    category: 'Marketing',
    language: 'en_US',
    header_type: null,
    header_content: null,
    header_media_url: null,
    header_handle: null,
    body_text: 'Hello {{1}}',
    footer_text: null,
    buttons: null,
    sample_values: null,
    status: 'APPROVED',
    source: 'local',
    meta_template_id: null,
    rejection_reason: null,
    submission_error: null,
    quality_score: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    user_id: 'user-1',
    ...overrides,
  } as MessageTemplate
}

function queuePoll(overrides: {
  status?: string
  total?: number
  sent?: number
  delivered?: number
  failed?: number
  queued?: number
  processing?: number
  queueTotal?: number
  pending?: number
  done?: boolean
}) {
  return {
    provider: 'baileys',
    broadcast: {
      status: overrides.status ?? 'sending',
      total_recipients: overrides.total ?? 2,
      sent_count: overrides.sent ?? 0,
      delivered_count: overrides.delivered ?? 0,
      read_count: 0,
      replied_count: 0,
      failed_count: overrides.failed ?? 0,
    },
    queue: {
      queued: overrides.queued ?? 0,
      processing: overrides.processing ?? 0,
      total: overrides.queueTotal ?? 2,
    },
    pending_recipients: overrides.pending ?? 0,
    done: overrides.done ?? false,
  }
}

interface HookSetup {
  broadcastStatus?: string
  contacts?: Contact[]
  contactInsertResult?: Contact[]
  recipients?: BroadcastRecipient[]
  customValues?: { contact_id: string; custom_field_id: string; value: string | null }[]
  broadcastInsert?: QueryResult
  recipientInsertError?: { message: string } | null
  rpc?: (call: RpcCall) => QueryResult
  provider?: string | 'fail' | 'sequence'
  fetchHandler?: (
    url: string,
    init: RequestInit | undefined,
    method: string,
  ) => Response | Promise<Response>
  session?: { user: { id: string } } | null
}

function setup(options: HookSetup = {}) {
  const state = {
    broadcastStatus: options.broadcastStatus ?? 'sending',
  }
  const supabase = createSupabaseMock({
    session: options.session === undefined ? { user: { id: 'user-1' } } : options.session,
    resolve: (call: QueryCall) => {
      if (call.table === 'contacts') {
        if (hasOp(call, 'insert')) {
          return { data: options.contactInsertResult ?? [], error: null }
        }
        const range = findOp(call, 'range')
        if (range && (range.args[0] as number) > 0) return { data: [], error: null }
        return { data: options.contacts ?? [], error: null }
      }
      if (call.table === 'broadcasts') {
        if (hasOp(call, 'insert')) {
          return options.broadcastInsert ?? { data: { id: 'bc-1' }, error: null }
        }
        if (hasOp(call, 'select')) {
          return { data: { status: state.broadcastStatus }, error: null }
        }
        return { data: null, error: null }
      }
      if (call.table === 'broadcast_recipients') {
        if (hasOp(call, 'insert')) {
          return { data: null, error: options.recipientInsertError ?? null }
        }
        if (hasOp(call, 'update')) return { data: null, error: null }
        const range = findOp(call, 'range')
        if (range && (range.args[0] as number) > 0) return { data: [], error: null }
        return { data: options.recipients ?? [], error: null }
      }
      if (call.table === 'contact_custom_values') {
        const range = findOp(call, 'range')
        if (range && (range.args[0] as number) > 0) return { data: [], error: null }
        return { data: options.customValues ?? [], error: null }
      }
      return undefined
    },
    rpc: options.rpc,
  })
  mocks.createClient.mockReturnValue(supabase.client)

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (options.fetchHandler) {
      const handled = await options.fetchHandler(url, init, method)
      if (handled) return handled
    }
    if (url === '/api/whatsapp/provider') {
      if (options.provider === 'fail') {
        return new Response(JSON.stringify({ error: 'down' }), { status: 500 })
      }
      return new Response(
        JSON.stringify({ provider: options.provider ?? 'baileys' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { supabase, fetchMock, state }
}

function payload(
  overrides: Partial<Parameters<ReturnType<typeof useBroadcastSending>['createAndSendBroadcast']>[0]> = {},
) {
  return {
    name: 'Summer blast',
    template: template(),
    audience: { type: 'all' as const },
    variables: { '1': { type: 'static' as const, value: 'Ada' } },
    ...overrides,
  }
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function settle<T>(promise: Promise<T>): Promise<T> {
  let value!: T
  let error: unknown
  let failed = false
  await act(async () => {
    try {
      value = await promise
    } catch (err) {
      failed = true
      error = err
    }
  })
  if (failed) throw error
  return value
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.accountId = 'acct-1'
  vi.useFakeTimers()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  consoleErrorSpy.mockRestore()
})

describe('useBroadcastSending', () => {
  it('enqueues Baileys broadcasts, polls the worker queue and reports progress', async () => {
    let queuePosts = 0
    let queueGets = 0
    const polls = [
      queuePoll({ status: 'sending', sent: 1, queued: 1, pending: 1, done: false }),
      queuePoll({ status: 'sent', sent: 2, queued: 0, pending: 0, done: true }),
    ]
    const { supabase } = setup({
      provider: 'baileys',
      contacts: [
        contact(),
        contact({ id: 'c2', phone: '+15550002222', name: 'Grace Hopper' }),
      ],
      customValues: [
        { contact_id: 'c1', custom_field_id: 'f1', value: 'VIP' },
        { contact_id: 'c2', custom_field_id: 'f1', value: null },
      ],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          queuePosts++
          return new Response(JSON.stringify({ queued: 2 }), { status: 200 })
        }
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'GET') {
          queueGets++
          return new Response(JSON.stringify(polls[queueGets - 1]), { status: 200 })
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    expect(result.current.isProcessing).toBe(false)
    expect(result.current.progress).toBe(0)

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(
        payload({
          template: template({ header_type: 'text', header_content: 'Hi {{1}}' }),
          variables: {
            '1': { type: 'static', value: 'Hi' },
            '2': { type: 'field', value: 'name' },
            '3': { type: 'custom_field', value: 'f1' },
          },
          headerText: ' Head ',
          buttonParams: { 0: ' promo ', 1: '   ' },
        }),
      )
    })
    expect(result.current.isProcessing).toBe(true)

    await advance(2000)
    expect(queuePosts).toBe(1)
    expect(queueGets).toBe(1)
    expect(result.current.progress).toBe(63)

    await advance(2000)
    expect(queueGets).toBe(2)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })
    expect(result.current.progress).toBe(100)
    expect(result.current.isProcessing).toBe(false)

    const broadcastInsert = supabase.calls.find(
      (call) => call.table === 'broadcasts' && hasOp(call, 'insert'),
    )
    const insertRow = findOp(broadcastInsert!, 'insert')!.args[0] as Record<string, unknown>
    expect(insertRow).toMatchObject({
      user_id: 'user-1',
      account_id: 'acct-1',
      name: 'Summer blast',
      template_name: 'promo',
      template_language: 'en_US',
      status: 'sending',
      total_recipients: 2,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      replied_count: 0,
      failed_count: 0,
    })
    expect(insertRow.template_variables).toEqual({
      '1': { type: 'static', value: 'Hi' },
      '2': { type: 'field', value: 'name' },
      '3': { type: 'custom_field', value: 'f1' },
    })
    expect(insertRow.audience_filter).toEqual({
      type: 'all',
      tagIds: undefined,
      customField: undefined,
      excludeTagIds: undefined,
      countryCode: undefined,
    })

    const recipientInsert = supabase.calls.find(
      (call) => call.table === 'broadcast_recipients' && hasOp(call, 'insert'),
    )
    expect(findOp(recipientInsert!, 'insert')!.args[0]).toEqual([
      {
        broadcast_id: 'bc-1',
        contact_id: 'c1',
        status: 'pending',
        template_params: ['Hi', 'Ada Lovelace', 'VIP'],
      },
      {
        broadcast_id: 'bc-1',
        contact_id: 'c2',
        status: 'pending',
        template_params: ['Hi', 'Grace Hopper', ''],
      },
    ])

    const queuePost = vi
      .mocked(fetch)
      .mock.calls.find(
        ([url, init]) =>
          String(url) === '/api/whatsapp/broadcast/bc-1/queue' &&
          (init?.method ?? 'GET') === 'POST',
      )
    expect(JSON.parse(String(queuePost![1]!.body))).toEqual({
      messageParams: { headerText: 'Head', buttonParams: { 0: 'promo' } },
    })
    const broadcastPost = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => String(url) === '/api/whatsapp/broadcast')
    expect(broadcastPost).toBeUndefined()
  })

  it('retries a 429 enqueue with Retry-After and forwards media header URLs', async () => {
    let attempts = 0
    setup({
      provider: 'baileys',
      contacts: [contact()],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          attempts++
          if (attempts === 1) {
            return new Response(JSON.stringify({ error: 'slow down' }), {
              status: 429,
              headers: { 'Retry-After': '2' },
            })
          }
          return new Response(JSON.stringify({ queued: 1 }), { status: 200 })
        }
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'GET') {
          return new Response(
            JSON.stringify(
              queuePoll({
                status: 'sent',
                total: 1,
                sent: 1,
                queueTotal: 1,
                pending: 0,
                done: true,
              }),
            ),
            { status: 200 },
          )
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(
        payload({
          template: template({ header_type: 'image', header_media_url: undefined }),
          headerMediaUrl: ' https://cdn.test/pic.png ',
        }),
      )
    })

    await advance(2000)
    expect(attempts).toBe(2)
    await advance(2000)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })

    const posts = vi
      .mocked(fetch)
      .mock.calls.filter(
        ([url, init]) =>
          String(url) === '/api/whatsapp/broadcast/bc-1/queue' &&
          (init?.method ?? 'GET') === 'POST',
      )
    expect(posts).toHaveLength(2)
    expect(JSON.parse(String(posts[0][1]!.body))).toEqual({
      messageParams: { headerMediaUrl: 'https://cdn.test/pic.png' },
    })
  })

  it('fails when the queue enqueue is rejected', async () => {
    setup({
      provider: 'baileys',
      contacts: [contact()],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          return new Response(JSON.stringify({ error: 'bad template' }), { status: 400 })
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await expect(settle(promise)).rejects.toThrow('bad template')
    expect(result.current.isProcessing).toBe(false)
  })

  it('gives up polling after five consecutive queue errors without failing the send', async () => {
    setup({
      provider: 'baileys',
      contacts: [contact()],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          return new Response(JSON.stringify({ queued: 1 }), { status: 200 })
        }
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'GET') {
          return new Response(JSON.stringify({ error: 'down' }), { status: 503 })
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    for (let i = 0; i < 5; i++) await advance(2000)

    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })
    expect(result.current.progress).toBe(100)
    expect(consoleErrorSpy).toHaveBeenCalled()
  })

  it('sends Cloud API batches, marks recipients sent and finalizes with the held lease', async () => {
    const recipient = {
      id: 'r1',
      broadcast_id: 'bc-1',
      contact_id: 'c1',
      status: 'pending',
      template_params: ['Ada'],
      contact: { id: 'c1', phone: '+15550001111', name: 'Ada Lovelace' },
    } as unknown as BroadcastRecipient
    const { supabase } = setup({
      provider: 'cloud_api',
      contacts: [contact()],
      recipients: [recipient],
      rpc: (call) => {
        if (call.fn === 'acquire_broadcast_delivery_lease') {
          return { data: 'lease-1', error: null }
        }
        if (call.fn === 'renew_broadcast_delivery_lease') {
          return { data: 'lease-1', error: null }
        }
        return { data: null, error: null }
      },
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast' && method === 'POST') {
          return new Response(
            JSON.stringify({
              results: [
                {
                  phone: '+15550001111',
                  status: 'sent',
                  whatsapp_message_id: 'wamid-1',
                },
              ],
            }),
            { status: 200 },
          )
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(
        payload({ template: template(), variables: { '1': { type: 'static', value: 'Ada' } } }),
      )
    })
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })
    expect(result.current.progress).toBe(100)
    expect(result.current.isProcessing).toBe(false)

    const sendPost = vi
      .mocked(fetch)
      .mock.calls.find(
        ([url, init]) =>
          String(url) === '/api/whatsapp/broadcast' && (init?.method ?? 'GET') === 'POST',
      )
    expect(JSON.parse(String(sendPost![1]!.body))).toEqual({
      recipients: [{ phone: '+15550001111', params: ['Ada'] }],
      template_name: 'promo',
      template_language: 'en_US',
    })

    const recipientUpdate = supabase.calls.find(
      (call) => call.table === 'broadcast_recipients' && hasOp(call, 'update'),
    )
    expect(findOp(recipientUpdate!, 'update')!.args[0]).toMatchObject({
      status: 'sent',
      whatsapp_message_id: 'wamid-1',
      error_message: null,
    })
    expect(hasOp(recipientUpdate!, 'eq', 'id', 'r1')).toBe(true)

    const finalize = supabase.calls.find(
      (call) => call.table === 'broadcasts' && hasOp(call, 'update'),
    )
    expect(findOp(finalize!, 'update')!.args[0]).toEqual({
      status: 'sent',
      delivery_lease_until: null,
    })
    expect(hasOp(finalize!, 'eq', 'id', 'bc-1')).toBe(true)
    expect(hasOp(finalize!, 'eq', 'delivery_lease_until', 'lease-1')).toBe(true)
    expect(hasOp(finalize!, 'neq', 'status', 'cancelled')).toBe(true)

    const rpcCalls = supabase.rpcCalls.filter(
      (call) => call.fn === 'acquire_broadcast_delivery_lease',
    )
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].args).toEqual({ p_broadcast_id: 'bc-1' })
  })

  it('marks failed results and contacts without a phone number as failed', async () => {
    const recipients = [
      {
        id: 'r1',
        broadcast_id: 'bc-1',
        contact_id: 'c1',
        status: 'pending',
        template_params: [],
        contact: { id: 'c1', phone: '+15550001111', name: 'Ada' },
      },
      {
        id: 'r2',
        broadcast_id: 'bc-1',
        contact_id: 'c2',
        status: 'pending',
        template_params: [],
        contact: { id: 'c2', phone: '', name: 'No Phone' },
      },
    ] as unknown as BroadcastRecipient[]
    const { supabase } = setup({
      provider: 'cloud_api',
      contacts: [contact(), contact({ id: 'c2', phone: '', name: 'No Phone' })],
      recipients,
      rpc: () => ({ data: 'lease-1', error: null }),
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast' && method === 'POST') {
          return new Response(
            JSON.stringify({
              results: [{ phone: '+15550001111', status: 'failed', error: 'Blocked' }],
            }),
            { status: 200 },
          )
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    const outcome = await settle(promise)
    expect(outcome.interruption).toBeNull()

    const updates = supabase.calls.filter(
      (call) => call.table === 'broadcast_recipients' && hasOp(call, 'update'),
    )
    const payloads = updates.map((call) => ({
      payload: findOp(call, 'update')!.args[0],
      id: findOp(call, 'eq')!.args[1],
    }))
    expect(payloads).toContainEqual({
      payload: expect.objectContaining({ status: 'failed', error_message: 'Blocked' }),
      id: 'r1',
    })
    expect(payloads).toContainEqual({
      payload: expect.objectContaining({
        status: 'failed',
        error_message: 'No phone number on contact',
      }),
      id: 'r2',
    })
    for (const update of updates) {
      expect(hasOp(update, 'neq', 'status', 'cancelled')).toBe(true)
    }

    const finalize = supabase.calls.find(
      (call) => call.table === 'broadcasts' && hasOp(call, 'update'),
    )
    expect(findOp(finalize!, 'update')!.args[0]).toEqual({
      status: 'failed',
      delivery_lease_until: null,
    })
    expect(hasOp(finalize!, 'neq', 'status', 'cancelled')).toBe(true)
  })

  it('stops without sending when the delivery lease is lost', async () => {
    const recipient = {
      id: 'r1',
      broadcast_id: 'bc-1',
      contact_id: 'c1',
      status: 'pending',
      template_params: ['Ada'],
      contact: { id: 'c1', phone: '+15550001111', name: 'Ada' },
    } as unknown as BroadcastRecipient
    const { supabase } = setup({
      provider: 'cloud_api',
      contacts: [contact()],
      recipients: [recipient],
      rpc: (call) => {
        if (call.fn === 'acquire_broadcast_delivery_lease') {
          return { data: null, error: null }
        }
        return { data: null, error: null }
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: 'lease_lost' })
    expect(
      vi
        .mocked(fetch)
        .mock.calls.find(([url]) => String(url) === '/api/whatsapp/broadcast'),
    ).toBeUndefined()
    expect(
      supabase.calls.find(
        (call) => call.table === 'broadcasts' && hasOp(call, 'update'),
      ),
    ).toBeUndefined()
    expect(result.current.isProcessing).toBe(false)
  })

  it('reports lease_error after three failed lease RPC attempts', async () => {
    const recipient = {
      id: 'r1',
      broadcast_id: 'bc-1',
      contact_id: 'c1',
      status: 'pending',
      template_params: [],
      contact: { id: 'c1', phone: '+15550001111', name: 'Ada' },
    } as unknown as BroadcastRecipient
    const { supabase } = setup({
      provider: 'cloud_api',
      contacts: [contact()],
      recipients: [recipient],
      rpc: () => ({ data: null, error: { message: 'rpc down' } }),
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await advance(1000)
    await advance(2000)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: 'lease_error' })
    expect(
      supabase.rpcCalls.filter((call) => call.fn === 'acquire_broadcast_delivery_lease'),
    ).toHaveLength(3)
    expect(consoleErrorSpy).toHaveBeenCalled()
  })

  it('retries a 429 Cloud API batch and renews the lease before replaying', async () => {
    let sends = 0
    const recipient = {
      id: 'r1',
      broadcast_id: 'bc-1',
      contact_id: 'c1',
      status: 'pending',
      template_params: ['Ada'],
      contact: { id: 'c1', phone: '+15550001111', name: 'Ada' },
    } as unknown as BroadcastRecipient
    const { supabase } = setup({
      provider: 'cloud_api',
      contacts: [contact()],
      recipients: [recipient],
      rpc: (call) => {
        if (call.fn === 'acquire_broadcast_delivery_lease') {
          return { data: 'lease-1', error: null }
        }
        if (call.fn === 'renew_broadcast_delivery_lease') {
          return { data: 'lease-2', error: null }
        }
        return { data: null, error: null }
      },
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast' && method === 'POST') {
          sends++
          if (sends === 1) {
            return new Response(JSON.stringify({ error: 'rate limited' }), {
              status: 429,
              headers: { 'Retry-After': '1' },
            })
          }
          return new Response(
            JSON.stringify({
              results: [{ phone: '+15550001111', status: 'sent', whatsapp_message_id: 'w2' }],
            }),
            { status: 200 },
          )
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await advance(1000)
    const outcome = await settle(promise)
    expect(outcome.interruption).toBeNull()
    expect(sends).toBe(2)
    expect(
      supabase.rpcCalls.map((call) => call.fn),
    ).toEqual(['acquire_broadcast_delivery_lease', 'renew_broadcast_delivery_lease'])
    const finalize = supabase.calls.find(
      (call) => call.table === 'broadcasts' && hasOp(call, 'update'),
    )
    expect(hasOp(finalize!, 'eq', 'delivery_lease_until', 'lease-2')).toBe(true)
  })

  it('fails the whole batch and broadcast when the Cloud API send errors', async () => {
    const recipient = {
      id: 'r1',
      broadcast_id: 'bc-1',
      contact_id: 'c1',
      status: 'pending',
      template_params: [],
      contact: { id: 'c1', phone: '+15550001111', name: 'Ada' },
    } as unknown as BroadcastRecipient
    const { supabase } = setup({
      provider: 'cloud_api',
      contacts: [contact()],
      recipients: [recipient],
      rpc: () => ({ data: 'lease-1', error: null }),
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast' && method === 'POST') {
          return new Response(JSON.stringify({ error: 'upstream exploded' }), {
            status: 500,
          })
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    const outcome = await settle(promise)
    expect(outcome.interruption).toBeNull()

    const recipientUpdate = supabase.calls.find(
      (call) => call.table === 'broadcast_recipients' && hasOp(call, 'update'),
    )
    expect(findOp(recipientUpdate!, 'update')!.args[0]).toMatchObject({
      status: 'failed',
      error_message: 'upstream exploded',
    })
    expect(hasOp(recipientUpdate!, 'neq', 'status', 'cancelled')).toBe(true)
    const finalize = supabase.calls.find(
      (call) => call.table === 'broadcasts' && hasOp(call, 'update'),
    )
    expect(findOp(finalize!, 'update')!.args[0]).toMatchObject({ status: 'failed' })
    expect(hasOp(finalize!, 'neq', 'status', 'cancelled')).toBe(true)
  })

  it('rejects when the provider lookup keeps failing', async () => {
    const { fetchMock } = setup({
      provider: 'fail',
      contacts: [contact()],
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
      promise.catch(() => {})
    })
    await advance(400)
    await advance(400)
    await expect(settle(promise)).rejects.toThrow(
      'Could not determine the WhatsApp provider. Check your connection and try again.',
    )
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url) === '/api/whatsapp/provider'),
    ).toHaveLength(3)
    expect(result.current.isProcessing).toBe(false)
  })

  it('rejects when the audience has no contacts', async () => {
    const { supabase } = setup({ provider: 'baileys', contacts: [] })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await expect(settle(promise)).rejects.toThrow('No contacts found for this audience.')
    expect(
      supabase.calls.find((call) => call.table === 'broadcasts' && hasOp(call, 'insert')),
    ).toBeUndefined()
    expect(result.current.isProcessing).toBe(false)
  })

  it('resolves CSV audiences by looking up existing contacts and inserting missing ones', async () => {
    const insertedContact = contact({
      id: 'c-new',
      phone: '+1 555 0101',
      name: 'New Person',
    })
    const { supabase } = setup({
      provider: 'baileys',
      contacts: [contact({ id: 'c-existing', phone: '+1 555 0100', name: 'Existing' })],
      contactInsertResult: [insertedContact],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          return new Response(JSON.stringify({ queued: 2 }), { status: 200 })
        }
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'GET') {
          return new Response(
            JSON.stringify(
              queuePoll({
                status: 'sent',
                total: 2,
                sent: 2,
                queueTotal: 2,
                pending: 0,
                done: true,
              }),
            ),
            { status: 200 },
          )
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(
        payload({
          audience: {
            type: 'csv',
            csvContacts: [
              { phone: '+1 555 0100', name: 'Dup One' },
              { phone: '15550100', name: 'Dup Two' },
              { phone: '+1 555 0101', name: 'New Person' },
            ],
          },
        }),
      )
    })
    await advance(2000)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })

    const contactsInsert = supabase.calls.find(
      (call) => call.table === 'contacts' && hasOp(call, 'insert'),
    )
    expect(findOp(contactsInsert!, 'insert')!.args[0]).toEqual([
      {
        user_id: 'user-1',
        account_id: 'acct-1',
        phone: '+1 555 0101',
        name: 'New Person',
      },
    ])

    const recipientInsert = supabase.calls.find(
      (call) => call.table === 'broadcast_recipients' && hasOp(call, 'insert'),
    )
    const rows = findOp(recipientInsert!, 'insert')!.args[0] as { contact_id: string }[]
    expect(rows.map((row) => row.contact_id)).toEqual(['c-existing', 'c-new'])
  })

  it('requires a signed-in user and a linked account', async () => {
    setup({ provider: 'baileys', contacts: [contact()], session: null })
    const { result, rerender } = renderHook(() => useBroadcastSending())
    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await expect(settle(promise)).rejects.toThrow('You are not signed in.')

    setup({ provider: 'baileys', contacts: [contact()] })
    mocks.accountId = null
    rerender()
    let second!: Promise<BroadcastSendOutcome>
    act(() => {
      second = result.current.createAndSendBroadcast(payload())
    })
    await expect(settle(second)).rejects.toThrow(
      'Your profile is not linked to an account.',
    )
    expect(result.current.isProcessing).toBe(false)
  })

  it('returns a cancelled interruption when the Baileys queue reports cancellation', async () => {
    setup({
      provider: 'baileys',
      contacts: [contact()],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          return new Response(JSON.stringify({ queued: 1 }), { status: 200 })
        }
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'GET') {
          return new Response(
            JSON.stringify(
              queuePoll({
                status: 'cancelled',
                total: 1,
                queueTotal: 1,
                pending: 0,
                done: true,
              }),
            ),
            { status: 200 },
          )
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await advance(2000)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: 'cancelled' })
    expect(result.current.progress).toBe(100)
    expect(result.current.isProcessing).toBe(false)
  })

  it('stops Cloud API sending before the first batch when the broadcast was cancelled', async () => {
    const recipient = {
      id: 'r1',
      broadcast_id: 'bc-1',
      contact_id: 'c1',
      status: 'pending',
      template_params: [],
      contact: { id: 'c1', phone: '+15550001111', name: 'Ada' },
    } as unknown as BroadcastRecipient
    const { supabase } = setup({
      provider: 'cloud_api',
      broadcastStatus: 'cancelled',
      contacts: [contact()],
      recipients: [recipient],
      rpc: () => ({ data: 'lease-1', error: null }),
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: 'cancelled' })
    expect(
      vi
        .mocked(fetch)
        .mock.calls.find(([url]) => String(url) === '/api/whatsapp/broadcast'),
    ).toBeUndefined()
    expect(supabase.rpcCalls).toHaveLength(0)
    expect(
      supabase.calls.find(
        (call) => call.table === 'broadcasts' && hasOp(call, 'update'),
      ),
    ).toBeUndefined()
    expect(result.current.isProcessing).toBe(false)
  })

  it('stops Cloud API sending between batches once cancelled', async () => {
    const contacts = Array.from({ length: 11 }, (_, i) =>
      contact({ id: `c${i}`, phone: `+155500000${String(i).padStart(2, '0')}`, name: `Person ${i}` }),
    )
    const recipients = contacts.map((c, i) => ({
      id: `r${i}`,
      broadcast_id: 'bc-1',
      contact_id: c.id,
      status: 'pending',
      template_params: [],
      contact: { id: c.id, phone: c.phone, name: c.name },
    })) as unknown as BroadcastRecipient[]
    const { supabase, state } = setup({
      provider: 'cloud_api',
      contacts,
      recipients,
      rpc: () => ({ data: 'lease-1', error: null }),
      fetchHandler: (url, init, method) => {
        if (url === '/api/whatsapp/broadcast' && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as {
            recipients: { phone: string }[]
          }
          state.broadcastStatus = 'cancelled'
          return new Response(
            JSON.stringify({
              results: body.recipients.map((r) => ({
                phone: r.phone,
                status: 'sent',
                whatsapp_message_id: `w-${r.phone}`,
              })),
            }),
            { status: 200 },
          )
        }
        return undefined as never
      },
    })
    const { result } = renderHook(() => useBroadcastSending())

    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await advance(1000)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: 'cancelled' })

    const sends = vi
      .mocked(fetch)
      .mock.calls.filter(
        ([url, init]) =>
          String(url) === '/api/whatsapp/broadcast' && (init?.method ?? 'GET') === 'POST',
      )
    expect(sends).toHaveLength(1)
    const sentUpdates = supabase.calls.filter(
      (call) =>
        call.table === 'broadcast_recipients' &&
        hasOp(call, 'update') &&
        (findOp(call, 'update')!.args[0] as { status?: string }).status === 'sent',
    )
    expect(sentUpdates).toHaveLength(10)
    expect(
      supabase.calls.find(
        (call) => call.table === 'broadcasts' && hasOp(call, 'update'),
      ),
    ).toBeUndefined()
    expect(result.current.isProcessing).toBe(false)
  })
})
