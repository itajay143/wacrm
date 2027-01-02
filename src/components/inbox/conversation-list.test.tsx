// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, hasOp } from '@/test/supabase-mock'
import type { Contact, Conversation } from '@/types'
import { ConversationList } from './conversation-list'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acct-1' }) }))

function makeContact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'contact-1',
    user_id: 'user-1',
    account_id: 'acct-1',
    phone: '+15551234567',
    name: 'Ada Lovelace',
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv-1',
    user_id: 'user-1',
    contact_id: 'contact-1',
    status: 'open',
    unread_count: 0,
    last_message_text: 'See you soon',
    last_message_at: new Date().toISOString(),
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    contact: makeContact(),
    ...overrides,
  }
}

function setup(options: {
  conversations?: Conversation[]
  enforced?: boolean
  queryError?: unknown
  queryPending?: boolean
} = {}) {
  const supabase = createSupabaseMock({
    resolve: (call) => {
      if (call.table === 'conversations') {
        if (options.queryError) return { data: null, error: options.queryError }
        return { data: options.conversations ?? [], error: null }
      }
      if (call.table === 'tags') return { data: [], error: null }
      return { data: null, error: null }
    },
  })
  if (options.queryPending) {
    const pending: Record<string, unknown> = {
      eq: () => pending,
      order: () => pending,
      then: () => new Promise(() => {}),
    }
    pending.select = () => pending
    supabase.client.from = vi.fn(() => pending) as never
  }
  mocks.createClient.mockReturnValue(supabase.client)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/whatsapp/config') {
        return jsonResponse({
          enforce_24h_window: options.enforced !== false,
        })
      }
      return jsonResponse({})
    }),
  )
  return { supabase }
}

function renderList(props: Partial<Parameters<typeof ConversationList>[0]> = {}) {
  const onSelect = vi.fn()
  const onConversationsLoaded = vi.fn()
  const view = renderWithIntl(
    <ConversationList
      activeConversationId={null}
      onSelect={onSelect}
      conversations={props.conversations ?? [makeConversation()]}
      onConversationsLoaded={onConversationsLoaded}
      {...props}
    />,
  )
  return { view, onSelect, onConversationsLoaded }
}

beforeEach(() => {
  mocks.createClient.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ConversationList', () => {
  it('renders display names through the contact display chain and hides raw LID names', async () => {
    const conversations = [
      makeConversation({
        id: 'conv-lid',
        contact: makeContact({
          id: 'c-lid',
          name: '123456789012345@lid',
          phone: '',
          wa_lid: '123456789012345@lid',
          wa_username: 'sweta_wa',
        }),
      }),
      makeConversation({
        id: 'conv-jid',
        contact: makeContact({
          id: 'c-jid',
          name: '15550001111@s.whatsapp.net',
          phone: '',
          wa_jid: '15550001111@s.whatsapp.net',
        }),
      }),
      makeConversation({
        id: 'conv-unknown',
        contact: makeContact({ id: 'c-unknown', name: undefined, phone: '' }),
        unread_count: 4,
      }),
    ]
    setup({ conversations })
    const { view, onSelect } = renderList({ conversations })

    await waitFor(() => expect(screen.getByText('@sweta_wa')).toBeTruthy())
    expect(screen.getAllByText('Unknown')).toHaveLength(2)
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.queryByText(/@s\.whatsapp\.net/)).toBeNull()
    expect(screen.getByText('4')).toBeTruthy()

    fireEvent.click(screen.getByText('@sweta_wa'))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-lid' }))
    expect(view.container).toBeTruthy()
  })

  it('searches by name, handle, username and last message', async () => {
    const conversations = [
      makeConversation({
        id: 'conv-ada',
        contact: makeContact({ name: 'Ada Lovelace', phone: '+15551234567', wa_username: 'ada_wa' }),
        last_message_text: 'Order shipped',
      }),
      makeConversation({
        id: 'conv-other',
        contact: makeContact({ id: 'c2', name: 'Grace Hopper', phone: '+15559998888' }),
        last_message_text: 'Compiler ready',
      }),
    ]
    const { supabase } = setup({ conversations })
    renderList({ conversations })
    await screen.findByText('Ada Lovelace')

    const listCall = supabase.calls.find((call) => call.table === 'conversations')
    expect(hasOp(listCall!, 'eq', 'account_id', 'acct-1')).toBe(true)

    const search = screen.getByPlaceholderText('Search conversations...')
    expect(screen.getByLabelText('Search conversations...')).toBe(search)
    fireEvent.change(search, { target: { value: 'ada_wa' } })
    expect(screen.getByText('Ada Lovelace')).toBeTruthy()
    expect(screen.queryByText('Grace Hopper')).toBeNull()

    fireEvent.change(search, { target: { value: '9998888' } })
    expect(screen.getByText('Grace Hopper')).toBeTruthy()
    expect(screen.queryByText('Ada Lovelace')).toBeNull()

    fireEvent.change(search, { target: { value: 'shipped' } })
    expect(screen.getByText('Ada Lovelace')).toBeTruthy()

    fireEvent.change(search, { target: { value: 'nobody-here' } })
    expect(screen.getByText('No conversations found')).toBeTruthy()
  })

  it('hides the expiring filter and matches nothing when the guardrail is off', async () => {
    const lastInboundAt = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const conversations = [
      makeConversation({
        id: 'conv-expiring',
        last_inbound_at: lastInboundAt,
        last_reply_at: null,
      }),
    ]
    setup({ conversations, enforced: false })
    renderList({ conversations, initialFilter: 'expiring' })

    await waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/whatsapp/config', {
        cache: 'no-store',
      }),
    )
    await waitFor(() => expect(screen.getByText('No conversations found')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /All/ }))
    await screen.findByRole('menuitem', { name: 'Unread' })
    expect(screen.queryByRole('menuitem', { name: 'Reply window closing' })).toBeNull()
  })

  it('shows the expiring filter and closing conversations when the guardrail is enforced', async () => {
    const lastInboundAt = new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString()
    const conversations = [
      makeConversation({
        id: 'conv-expiring',
        contact: makeContact({ name: 'Closing Soon' }),
        last_inbound_at: lastInboundAt,
        last_reply_at: null,
      }),
      makeConversation({
        id: 'conv-fresh',
        contact: makeContact({ id: 'c2', name: 'Just Replied' }),
        last_inbound_at: lastInboundAt,
        last_reply_at: new Date().toISOString(),
      }),
    ]
    setup({ conversations, enforced: true })
    renderList({ conversations, initialFilter: 'expiring' })

    await waitFor(() => expect(screen.getByText('Closing Soon')).toBeTruthy())
    expect(screen.queryByText('Just Replied')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Reply window closing/ }))
    expect(await screen.findByRole('menuitem', { name: 'Reply window closing' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'All' })).toBeTruthy()
  })

  it('shows a loading spinner while conversations load', async () => {
    setup({ queryPending: true })
    const { view } = renderList({ conversations: [] })

    expect(screen.queryByText('No conversations found')).toBeNull()
    expect(view.container.querySelector('.animate-spin')).toBeTruthy()
  })

  it('calls onConversationsLoaded with normalized rows and stops loading on fetch error', async () => {
    const conversations = [makeConversation()]
    const first = setup({ conversations })
    const loaded = renderList({ conversations: [] })
    await waitFor(() =>
      expect(loaded.onConversationsLoaded).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: 'conv-1' })]),
      ),
    )
    expect(first.supabase.calls.some((call) => call.table === 'conversations')).toBe(true)
    loaded.view.unmount()

    setup({ queryError: { message: 'boom', details: '', hint: '', code: 'PGRST' } })
    renderList({ conversations: [] })
    await waitFor(() => expect(screen.getByText('No conversations found')).toBeTruthy())
  })

  it('invokes onNewConversation from the new-message button', async () => {
    setup({ conversations: [] })
    const onNewConversation = vi.fn()
    renderList({ conversations: [], onNewConversation })

    fireEvent.click(await screen.findByRole('button', { name: 'New message' }))
    expect(onNewConversation).toHaveBeenCalled()
  })

  it('re-evaluates the expiring filter on the 60 s clock tick', async () => {
    vi.useFakeTimers()
    try {
      const base = new Date('2027-01-02T12:00:00.000Z').getTime()
      vi.setSystemTime(base)
      // The 24 h reply window closes 2 h 30 s after `base`, i.e. 30 s past
      // the 2-hour "expiring" threshold — not expiring at base, expiring
      // once the list's 60 s clock tick advances.
      const lastInboundAt = new Date(base - 22 * 60 * 60 * 1000 + 30 * 1000).toISOString()
      const conversations = [
        makeConversation({
          id: 'conv-expiring',
          contact: makeContact({ name: 'Closing Soon' }),
          last_inbound_at: lastInboundAt,
          last_reply_at: null,
        }),
      ]
      setup({ conversations, enforced: true })
      renderList({ conversations, initialFilter: 'expiring' })
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve()
      })

      expect(screen.queryByText('Closing Soon')).toBeNull()
      expect(screen.getByText('No conversations found')).toBeTruthy()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(screen.getByText('Closing Soon')).toBeTruthy()
      expect(screen.queryByText('No conversations found')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
