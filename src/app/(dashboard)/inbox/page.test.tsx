// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, findOp, type QueryCall } from '@/test/supabase-mock'
import InboxPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  replace: vi.fn(),
  searchParams: '',
  isConnected: true,
  realtimeOptions: null as null | {
    onMessageEvent: (event: unknown) => void
    onConversationEvent: (event: unknown) => void
  },
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  convFixtures: [] as Record<string, unknown>[],
  hydratedRows: {} as Record<string, Record<string, unknown>>,
  hydrateError: null as { message: string } | null,
  healthState: 'connected' as string | null,
  healthFailure: null as 'http' | 'network' | null,
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.searchParams),
}))
vi.mock('@/hooks/use-realtime', () => ({
  useRealtime: (options: {
    onMessageEvent: (event: unknown) => void
    onConversationEvent: (event: unknown) => void
  }) => {
    mocks.realtimeOptions = options
    return { isConnected: mocks.isConnected }
  },
}))
vi.mock('@/lib/inbox/conversations', () => ({
  CONVERSATION_SELECT: '*',
  normalizeConversation: (row: Record<string, unknown>) => row,
}))
vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}))

vi.mock('@/components/inbox/conversation-list', () => ({
  ConversationList: ({
    conversations,
    activeConversationId,
    onSelect,
    onConversationsLoaded,
    resyncToken,
    initialFilter,
    onNewConversation,
  }: {
    conversations: Record<string, unknown>[]
    activeConversationId: string | null
    onSelect: (c: Record<string, unknown>) => void
    onConversationsLoaded: (c: Record<string, unknown>[]) => void
    resyncToken: number
    initialFilter: string
    onNewConversation: () => void
  }) => (
    <div>
      <p>
        list active={activeConversationId ?? 'none'} resync={resyncToken} filter=
        {initialFilter}
      </p>
      <p>
        list data=
        {JSON.stringify(
          conversations.map((c) => ({
            id: c.id,
            unread: c.unread_count,
            text: c.last_message_text,
            status: c.status,
            assigned: c.assigned_agent_id,
          })),
        )}
      </p>
      <button
        type="button"
        onClick={() => onConversationsLoaded(mocks.convFixtures)}
      >
        load-convs
      </button>
      <button type="button" onClick={() => onSelect(mocks.convFixtures[0])}>
        select-conv1
      </button>
      <button type="button" onClick={() => onSelect(mocks.convFixtures[1])}>
        select-conv2
      </button>
      <button type="button" onClick={onNewConversation}>
        new-conv
      </button>
    </div>
  ),
}))

vi.mock('@/components/inbox/message-thread', () => ({
  MessageThread: ({
    conversation,
    contact,
    messages,
    onMessagesLoaded,
    onNewMessage,
    onStatusChange,
    onAssignChange,
    onBack,
    resyncToken,
    onRefresh,
    onToggleContactPanel,
  }: {
    conversation: Record<string, unknown> | null
    contact: Record<string, unknown> | null
    messages: Record<string, unknown>[]
    onMessagesLoaded: (m: Record<string, unknown>[], id: string) => void
    onNewMessage: (m: Record<string, unknown>) => void
    onStatusChange: (id: string, status: string) => void
    onAssignChange: (id: string, agent: string | null) => void
    onBack: () => void
    resyncToken: number
    onRefresh: () => void
    onToggleContactPanel: () => void
  }) => (
    <div>
      <p>
        thread conv={conversation ? `${conversation.id}:${conversation.status}` : 'none'} contact=
        {contact ? String(contact.name) : 'none'} resync={resyncToken}
      </p>
      <p>
        thread messages=
        {JSON.stringify(
          messages.map((m) => ({
            id: m.id,
            status: m.status,
            text: m.content_text,
          })),
        )}
      </p>
      <button
        type="button"
        onClick={() =>
          onMessagesLoaded(
            [
              {
                id: 'm1',
                conversation_id: conversation?.id ?? 'conv-1',
                content_text: 'First',
                status: 'sent',
              },
            ],
            String(conversation?.id ?? 'conv-1'),
          )
        }
      >
        messages-loaded
      </button>
      <button
        type="button"
        onClick={() =>
          onNewMessage({
            id: 'm-local',
            conversation_id: conversation?.id ?? 'conv-1',
            content_text: 'Local send',
            status: 'sending',
          })
        }
      >
        new-message
      </button>
      <button
        type="button"
        onClick={() => onStatusChange(String(conversation?.id), 'closed')}
      >
        status-change
      </button>
      <button
        type="button"
        onClick={() => onAssignChange(String(conversation?.id), 'u-9')}
      >
        assign-change
      </button>
      <button type="button" onClick={onBack}>
        back
      </button>
      <button type="button" onClick={onRefresh}>
        refresh
      </button>
      <button type="button" onClick={onToggleContactPanel}>
        toggle-panel
      </button>
    </div>
  ),
}))

vi.mock('@/components/inbox/contact-sidebar', () => ({
  ContactSidebar: ({ contact }: { contact: Record<string, unknown> | null }) => (
    <div>sidebar contact={contact ? String(contact.name) : 'none'}</div>
  ),
}))

vi.mock('@/components/inbox/new-conversation-dialog', () => ({
  NewConversationDialog: ({
    open,
    onConversationReady,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onConversationReady: (id: string) => void
  }) => (
    <div>
      <p>new-conv-dialog open={String(open)}</p>
      <button type="button" onClick={() => onConversationReady('conv-1')}>
        ready-conv1
      </button>
      <button type="button" onClick={() => onConversationReady('conv-3')}>
        ready-conv3
      </button>
      <button type="button" onClick={() => onConversationReady('conv-err')}>
        ready-err
      </button>
    </div>
  ),
}))

function conv(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: 'open',
    unread_count: 0,
    last_message_text: `last ${id}`,
    last_message_at: '2027-01-02T10:00:00.000Z',
    assigned_agent_id: null,
    contact: {
      id: `contact-${id}`,
      name: `Contact ${id}`,
      phone: '+15550001111',
      wa_username: null,
      wa_user_id: null,
    },
    ...overrides,
  }
}

function setup(
  options: {
    healthState?: string | null
    healthFailure?: 'http' | 'network' | null
  } = {}
) {
  mocks.healthState =
    options.healthState === undefined ? 'connected' : options.healthState
  mocks.healthFailure = options.healthFailure ?? null
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url === '/api/whatsapp/health') {
      if (mocks.healthFailure === 'network') throw new Error('network down')
      if (mocks.healthFailure === 'http') {
        return { ok: false, status: 503, json: async () => ({}) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ state: mocks.healthState }),
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  })
  vi.stubGlobal('fetch', fetchMock)
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'conversations') {
        const eq = findOp(call, 'eq')
        const id = String(eq?.args[1] ?? '')
        if (mocks.hydrateError) return { data: null, error: mocks.hydrateError }
        return { data: mocks.hydratedRows[id] ?? null, error: null }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return { ...supabase, fetchMock }
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.replace.mockReset()
  mocks.searchParams = ''
  mocks.isConnected = true
  mocks.realtimeOptions = null
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.hydrateError = null
  mocks.convFixtures = [
    conv('conv-1', { unread_count: 2 }),
    conv('conv-2', { unread_count: 5 }),
  ]
  mocks.hydratedRows = {
    'conv-3': conv('conv-3', {
      contact: {
        id: 'contact-conv-3',
        name: 'Hydrated Contact',
        phone: '+15550003333',
        wa_username: null,
        wa_user_id: null,
      },
    }),
    'conv-4': conv('conv-4'),
  }
  window.localStorage.clear()
  window.matchMedia = ((query: string) => ({
    matches: query === '(min-width: 64rem)',
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
  vi.unstubAllGlobals()
})

function loadConversations() {
  fireEvent.click(screen.getByRole('button', { name: 'load-convs' }))
}

describe('InboxPage', () => {
  it('loads the list, selects a conversation and checks WhatsApp connection through the health endpoint', async () => {
    const { fetchMock } = setup()
    renderWithIntl(<InboxPage />)

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/whatsapp/health', {
        cache: 'no-store',
      }),
    )
    expect(screen.queryByText(/WhatsApp® is not connected/)).toBeNull()

    loadConversations()
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":2,"text":"last conv-1","status":"open","assigned":null},{"id":"conv-2","unread":5,"text":"last conv-2","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'select-conv1' }))
    expect(screen.getByText('thread conv=conv-1:open contact=Contact conv-1 resync=0')).toBeTruthy()
    expect(screen.getByText('sidebar contact=Contact conv-1')).toBeTruthy()
    expect(mocks.replace).toHaveBeenCalledWith('/inbox?c=conv-1', { scroll: false })
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":0,"text":"last conv-1","status":"open","assigned":null},{"id":"conv-2","unread":5,"text":"last conv-2","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()
  })

  it('shows the WhatsApp connection banner when the account is disconnected or the health check fails', async () => {
    setup({ healthState: 'disconnected' })
    const first = renderWithIntl(<InboxPage />)
    expect(
      await screen.findByText(
        'WhatsApp® is not connected. Go to Settings to connect your account.',
      ),
    ).toBeTruthy()
    first.unmount()

    setup({ healthFailure: 'http' })
    const second = renderWithIntl(<InboxPage />)
    expect(
      await screen.findByText(
        'WhatsApp® is not connected. Go to Settings to connect your account.',
      ),
    ).toBeTruthy()
    second.unmount()

    setup({ healthFailure: 'network' })
    renderWithIntl(<InboxPage />)
    expect(
      await screen.findByText(
        'WhatsApp® is not connected. Go to Settings to connect your account.',
      ),
    ).toBeTruthy()
  })

  it('increments unread only for inbound customer messages on inactive conversations', async () => {
    setup()
    renderWithIntl(<InboxPage />)
    loadConversations()
    fireEvent.click(screen.getByRole('button', { name: 'select-conv1' }))

    const emitMessage = (event: Record<string, unknown>) =>
      act(() => {
        mocks.realtimeOptions!.onMessageEvent(event)
      })

    emitMessage({
      eventType: 'INSERT',
      new: {
        id: 'm-c1',
        conversation_id: 'conv-2',
        sender_type: 'customer',
        content_text: 'Customer ping',
        created_at: '2027-01-02T11:00:00.000Z',
      },
    })
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":0,"text":"last conv-1","status":"open","assigned":null},{"id":"conv-2","unread":6,"text":"Customer ping","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()

    emitMessage({
      eventType: 'INSERT',
      new: {
        id: 'm-a1',
        conversation_id: 'conv-2',
        sender_type: 'agent',
        content_text: 'Agent reply',
        created_at: '2027-01-02T11:01:00.000Z',
      },
    })
    emitMessage({
      eventType: 'INSERT',
      new: {
        id: 'm-b1',
        conversation_id: 'conv-2',
        sender_type: 'bot',
        content_text: 'Bot reply',
        created_at: '2027-01-02T11:02:00.000Z',
      },
    })
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":0,"text":"last conv-1","status":"open","assigned":null},{"id":"conv-2","unread":6,"text":"Bot reply","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()
  })

  it('appends inbound messages to the active thread without bumping its unread count', async () => {
    setup()
    renderWithIntl(<InboxPage />)
    loadConversations()
    fireEvent.click(screen.getByRole('button', { name: 'select-conv1' }))

    act(() => {
      mocks.realtimeOptions!.onMessageEvent({
        eventType: 'INSERT',
        new: {
          id: 'm-active',
          conversation_id: 'conv-1',
          sender_type: 'customer',
          content_text: 'Live message',
          created_at: '2027-01-02T11:05:00.000Z',
        },
      })
    })

    expect(
      screen.getByText('thread messages=[{"id":"m-active","text":"Live message"}]'),
    ).toBeTruthy()
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":0,"text":"Live message","status":"open","assigned":null},{"id":"conv-2","unread":5,"text":"last conv-2","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()
  })

  it('hydrates unknown conversations once when a realtime message arrives first', async () => {
    const supabase = setup()
    renderWithIntl(<InboxPage />)
    loadConversations()

    await act(async () => {
      mocks.realtimeOptions!.onMessageEvent({
        eventType: 'INSERT',
        new: {
          id: 'm-new-conv',
          conversation_id: 'conv-3',
          sender_type: 'customer',
          content_text: 'Hi from a new number',
          created_at: '2027-01-02T12:00:00.000Z',
        },
      })
      mocks.realtimeOptions!.onMessageEvent({
        eventType: 'INSERT',
        new: {
          id: 'm-new-conv-2',
          conversation_id: 'conv-3',
          sender_type: 'customer',
          content_text: 'Second message',
          created_at: '2027-01-02T12:00:01.000Z',
        },
      })
    })

    await waitFor(() =>
      expect(screen.getByText(/list data=.*"id":"conv-3"/)).toBeTruthy(),
    )
    const hydrationCalls = supabase.calls.filter(
      (call) =>
        call.table === 'conversations' && findOp(call, 'eq')?.args[1] === 'conv-3',
    )
    expect(hydrationCalls).toHaveLength(1)
  })

  it('applies conversation updates, suppresses unread on the active thread and updates status/assignee', async () => {
    const supabase = setup()
    renderWithIntl(<InboxPage />)
    loadConversations()
    fireEvent.click(screen.getByRole('button', { name: 'select-conv1' }))

    act(() => {
      mocks.realtimeOptions!.onConversationEvent({
        eventType: 'UPDATE',
        new: conv('conv-1', { unread_count: 4, status: 'closed' }),
        old: {},
      })
    })
    expect(screen.getByText(/thread conv=conv-1:closed/)).toBeTruthy()
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":0,"text":"last conv-1","status":"closed","assigned":null},{"id":"conv-2","unread":5,"text":"last conv-2","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()

    act(() => {
      mocks.realtimeOptions!.onConversationEvent({
        eventType: 'UPDATE',
        new: conv('conv-2', { unread_count: 7 }),
        old: {},
      })
    })
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":0,"text":"last conv-1","status":"closed","assigned":null},{"id":"conv-2","unread":7,"text":"last conv-2","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'status-change' }))
    fireEvent.click(screen.getByRole('button', { name: 'assign-change' }))
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":0,"text":"last conv-1","status":"closed","assigned":"u-9"},{"id":"conv-2","unread":7,"text":"last conv-2","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()

    await act(async () => {
      mocks.realtimeOptions!.onConversationEvent({
        eventType: 'UPDATE',
        new: conv('conv-4', { unread_count: 1 }),
        old: {},
      })
    })
    await waitFor(() =>
      expect(screen.getByText(/list data=.*"id":"conv-4"/)).toBeTruthy(),
    )
    expect(
      supabase.calls.some(
        (call) =>
          call.table === 'conversations' && findOp(call, 'eq')?.args[1] === 'conv-4',
      ),
    ).toBe(true)
  })

  it('deep-links to ?c= once, clears its unread count and does not snap back', () => {
    mocks.searchParams = 'c=conv-2&filter=waiting'
    mocks.replace.mockImplementation((url: string) => {
      const idx = url.indexOf('?')
      mocks.searchParams = idx >= 0 ? url.slice(idx + 1) : ''
    })
    setup()
    const { rerender } = renderWithIntl(<InboxPage />)

    expect(screen.getByText(/list active=none resync=0 filter=waiting/)).toBeTruthy()
    loadConversations()

    expect(screen.getByText('thread conv=conv-2:open contact=Contact conv-2 resync=0')).toBeTruthy()
    expect(screen.getByText('thread messages=[]')).toBeTruthy()
    expect(
      screen.getByText(
        'list data=[{"id":"conv-1","unread":2,"text":"last conv-1","status":"open","assigned":null},{"id":"conv-2","unread":0,"text":"last conv-2","status":"open","assigned":null}]',
      ),
    ).toBeTruthy()
    expect(mocks.replace).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'select-conv1' }))
    expect(mocks.replace).toHaveBeenCalledWith('/inbox?c=conv-1', { scroll: false })
    rerender(<InboxPage />)
    expect(screen.getByText('thread conv=conv-1:open contact=Contact conv-1 resync=0')).toBeTruthy()

    loadConversations()
    expect(screen.getByText('thread conv=conv-1:open contact=Contact conv-1 resync=0')).toBeTruthy()
  })

  it('closes the active thread and clears the ?c= parameter', () => {
    setup()
    renderWithIntl(<InboxPage />)
    loadConversations()
    fireEvent.click(screen.getByRole('button', { name: 'select-conv1' }))

    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(screen.getByText('thread conv=none contact=none resync=0')).toBeTruthy()
    expect(mocks.replace).toHaveBeenLastCalledWith('/inbox', { scroll: false })
  })

  it('opens conversations from the new-conversation dialog, fetching unknown ones and toasting failures', async () => {
    setup()
    renderWithIntl(<InboxPage />)
    loadConversations()

    expect(screen.getByText('new-conv-dialog open=false')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'new-conv' }))
    expect(screen.getByText('new-conv-dialog open=true')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'ready-conv1' }))
    expect(screen.getByText(/thread conv=conv-1:open/)).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ready-conv3' }))
    })
    await waitFor(() => expect(screen.getByText(/thread conv=conv-3:open/)).toBeTruthy())
    expect(screen.getByText(/list data=.*"id":"conv-3".*"id":"conv-1"/)).toBeTruthy()

    mocks.hydrateError = { message: 'nope' }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ready-err' }))
    })
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn't open the conversation. Refresh the inbox and try again.",
      ),
    )
  })

  it('merges loaded messages, local sends and realtime message updates', async () => {
    setup()
    renderWithIntl(<InboxPage />)
    loadConversations()
    fireEvent.click(screen.getByRole('button', { name: 'select-conv1' }))

    fireEvent.click(screen.getByRole('button', { name: 'messages-loaded' }))
    expect(
      screen.getByText('thread messages=[{"id":"m1","status":"sent","text":"First"}]'),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'new-message' }))
    expect(
      screen.getByText(
        'thread messages=[{"id":"m1","status":"sent","text":"First"},{"id":"m-local","status":"sending","text":"Local send"}]',
      ),
    ).toBeTruthy()

    act(() => {
      mocks.realtimeOptions!.onMessageEvent({
        eventType: 'UPDATE',
        new: { id: 'm1', status: 'delivered', content_text: 'First' },
      })
    })
    expect(
      screen.getByText(
        'thread messages=[{"id":"m1","status":"delivered","text":"First"},{"id":"m-local","status":"sending","text":"Local send"}]',
      ),
    ).toBeTruthy()
  })

  it('bumps the resync token on refresh, visibility and reconnect, and toggles the contact panel', () => {
    setup()
    const { rerender } = renderWithIntl(<InboxPage />)

    fireEvent.click(screen.getByRole('button', { name: 'refresh' }))
    expect(screen.getByText('thread conv=none contact=none resync=1')).toBeTruthy()

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByText('thread conv=none contact=none resync=2')).toBeTruthy()

    mocks.isConnected = false
    rerender(<InboxPage />)
    mocks.isConnected = true
    rerender(<InboxPage />)
    expect(screen.getByText('thread conv=none contact=none resync=3')).toBeTruthy()

    expect(screen.getByText('sidebar contact=none')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'toggle-panel' }))
    expect(screen.queryByText('sidebar contact=none')).toBeNull()
    expect(window.localStorage.getItem('wacrm:inbox:contact-panel-open')).toBe('false')
  })
})
