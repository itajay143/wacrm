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
    body_text: 'Hello {{1}}',
    footer_text: null,
    buttons: null,
    status: 'APPROVED',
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

  it('rejects when the audience has no contacts', async () => {
    const { supabase } = setup({ contacts: [] })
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
    setup({ contacts: [contact()], session: null })
    const { result, rerender } = renderHook(() => useBroadcastSending())
    let promise!: Promise<BroadcastSendOutcome>
    act(() => {
      promise = result.current.createAndSendBroadcast(payload())
    })
    await expect(settle(promise)).rejects.toThrow('You are not signed in.')

    setup({ contacts: [contact()] })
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

  it('stops polling at the five-minute deadline when the queue never drains', async () => {
    let polls = 0
    setup({
      contacts: [contact()],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          return new Response(JSON.stringify({ queued: 1 }), { status: 200 })
        }
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'GET') {
          polls++
          return new Response(
            JSON.stringify(
              queuePoll({ status: 'sending', total: 1, queueTotal: 1, pending: 1, done: false }),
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
    await advance(5 * 60 * 1000 + 4000)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })
    expect(result.current.progress).toBe(100)
    expect(result.current.isProcessing).toBe(false)
    const pollsAtDeadline = polls
    expect(pollsAtDeadline).toBeGreaterThan(100)

    // Once the deadline passes, no further queue polls fire.
    await advance(60_000)
    expect(polls).toBe(pollsAtDeadline)
  })
})

describe('useBroadcastSending enqueue paging (Phase 22.4)', () => {
  it('keeps POSTing the queue endpoint until remaining recipients are queued', async () => {
    let queuePosts = 0
    const { fetchMock } = setup({
      contacts: [contact()],
      fetchHandler: (url, _init, method) => {
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && method === 'POST') {
          queuePosts++
          return new Response(
            JSON.stringify(
              queuePosts === 1
                ? { queued: 5000, remaining: 5000 }
                : { queued: 5000, remaining: 0 }
            ),
            { status: 200 },
          )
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
      promise = result.current.createAndSendBroadcast(payload())
    })
    await advance(2000)
    const outcome = await settle(promise)
    expect(outcome).toEqual({ broadcastId: 'bc-1', interruption: null })
    const posts = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url) === '/api/whatsapp/broadcast/bc-1/queue' &&
        ((init?.method ?? 'GET') as string).toUpperCase() === 'POST',
    )
    expect(posts).toHaveLength(2)
    expect(queuePosts).toBe(2)
  })
})
