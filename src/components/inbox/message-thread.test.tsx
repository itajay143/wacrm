// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'

import { act, fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  type QueryCall,
  type QueryResult,
} from '@/test/supabase-mock'
import type { Contact, Conversation, Message } from '@/types'
import { MessageThread } from './message-thread'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  useAuth: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: mocks.useAuth }))
vi.mock('@/hooks/use-presence', () => ({
  usePresence: () => ({
    getPresence: () => 'offline',
    getRow: () => null,
    now: Date.now(),
  }),
}))
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))
vi.mock('@/lib/storage/upload-media', () => ({
  deleteAccountMedia: vi.fn(async () => {}),
}))

vi.mock('./message-composer', () => ({
  CHAT_MEDIA_BUCKET: 'chat-media',
  MessageComposer: (props: {
    sessionExpired: boolean
    provider: string
    replyTo?: { id: string; authorLabel: string; preview: string } | null
    onSend: (text: string, replyToId?: string) => void
    onSendInteractive: (payload: unknown, replyToId?: string) => void
    onOpenTemplates: () => void
  }) => (
    <div
      data-testid="composer"
      data-expired={String(props.sessionExpired)}
      data-provider={props.provider}
      data-reply-to={props.replyTo?.id ?? ''}
    >
      <button type="button" onClick={() => props.onSend('Hi there')}>
        send-text
      </button>
      <button type="button" onClick={() => props.onSend('Reply text', 'msg-1')}>
        send-reply
      </button>
      <button
        type="button"
        onClick={() =>
          props.onSendInteractive(
            { kind: 'buttons', body: 'Pick', buttons: [{ id: 'a', title: 'A' }] },
            'msg-1',
          )
        }
      >
        send-interactive
      </button>
      <button type="button" onClick={props.onOpenTemplates}>
        open-templates
      </button>
    </div>
  ),
}))

vi.mock('./template-picker', () => ({
  TemplatePicker: (props: {
    open: boolean
    onSelect: (template: unknown, values: unknown) => void
  }) =>
    props.open ? (
      <div data-testid="template-picker">
        <button
          type="button"
          onClick={() =>
            props.onSelect(
              {
                id: 'tpl-1',
                name: 'welcome',
                language: 'en_US',
                body_text: 'Hello {{1}}',
                header_type: null,
                header_media_url: null,
                buttons: null,
              },
              { body: ['Ada'], headerText: 'Head', buttonParams: { 1: 'promo' } },
            )
          }
        >
          pick-template
        </button>
      </div>
    ) : null,
}))

vi.mock('./ai-thread-banner', () => ({
  AiThreadBanner: (props: { conversationId: string; disabled: boolean }) => (
    <div data-testid="ai-banner" data-conversation={props.conversationId} data-disabled={String(props.disabled)} />
  ),
}))

vi.mock('./message-bubble', () => ({
  MessageBubble: ({ message }: { message: Message }) => (
    <div data-testid={`bubble-${message.id}`}>{message.content_text}</div>
  ),
}))

vi.mock('./message-actions', () => ({
  MessageActions: ({
    message,
    children,
    onReply,
    onReact,
  }: {
    message: Message
    children: React.ReactNode
    onReply: (message: Message) => void
    onReact: (emoji: string) => void
  }) => (
    <div>
      {children}
      <button type="button" onClick={() => onReply(message)}>
        reply-{message.id}
      </button>
      <button type="button" onClick={() => onReact('👍')}>
        react-{message.id}
      </button>
    </div>
  ),
}))

vi.mock('./media-lightbox', () => ({ MediaLightbox: () => null }))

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
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    sender_type: 'customer',
    content_type: 'text',
    content_text: 'Hello!',
    status: 'sent',
    created_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

interface HarnessOptions {
  contact?: Contact | null
  conversation?: Conversation | null
  messages?: Message[]
  providerView?: Record<string, unknown> | (() => Response)
  sendResponse?: (init?: RequestInit) => Response
  reactResponse?: () => Response
  statusError?: unknown
  storedAssignedAgentId?: string | null
  profiles?: Array<{ id: string; user_id: string; full_name: string }>
}

function setup(options: HarnessOptions = {}) {
  const state = {
    statusError: options.statusError ?? null,
    storedAssignedAgentId:
      options.storedAssignedAgentId === undefined ? null : options.storedAssignedAgentId,
  }
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall): QueryResult => {
      if (call.table === 'profiles') {
        return {
          data: options.profiles ?? [
            { id: 'profile-2', user_id: 'user-2', full_name: 'Agent Two' },
          ],
          error: null,
        }
      }
      if (call.table === 'messages') return { data: [], error: null }
      if (call.table === 'message_reactions') return { data: [], error: null }
      if (call.table === 'message_templates') return { data: [], error: null }
      if (call.table === 'conversations') {
        const update = findOp(call, 'update')
        if (!update) return { data: [], error: null }
        const patch = update.args[0] as Record<string, unknown>
        if ('status' in patch) {
          return { data: null, error: state.statusError }
        }
        if ('assigned_agent_id' in patch) {
          if (patch.assigned_agent_id === state.storedAssignedAgentId) {
            return { data: { assigned_agent_id: state.storedAssignedAgentId }, error: null }
          }
          return { data: { assigned_agent_id: state.storedAssignedAgentId }, error: null }
        }
        return { data: null, error: null }
      }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  mocks.useAuth.mockReturnValue({ user: { id: 'user-1' } })

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/whatsapp/provider') {
      if (typeof options.providerView === 'function') return options.providerView()
      return jsonResponse(
        options.providerView ?? {
          provider: 'cloud_api',
          local_templates: false,
          enforce_24h_window: true,
        },
      )
    }
    if (url === '/api/whatsapp/send') {
      return (
        options.sendResponse?.(init) ??
        jsonResponse({ success: true, message_id: 'real-1', whatsapp_message_id: 'wa-1' })
      )
    }
    if (url === '/api/whatsapp/react') {
      return options.reactResponse?.() ?? jsonResponse({ success: true })
    }
    if (url === '/api/automations/engine') {
      return jsonResponse({ ok: true })
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { supabase, fetchMock, state }
}

function renderThread(options: HarnessOptions = {}, propOverrides: Partial<Parameters<typeof MessageThread>[0]> = {}) {
  const harness = setup(options)
  const props = {
    conversation: options.conversation === undefined ? makeConversation() : options.conversation,
    contact: options.contact === undefined ? makeContact() : options.contact,
    messages: options.messages ?? [],
    onMessagesLoaded: vi.fn(),
    onOlderMessagesLoaded: vi.fn(),
    onNewMessage: vi.fn<(message: Message) => void>(),
    onUpdateMessage: vi.fn<(id: string, updates: Partial<Message>) => void>(),
    onStatusChange: vi.fn(),
    onAssignChange: vi.fn(),
    ...propOverrides,
  }
  const view = renderWithIntl(<MessageThread {...props} />)
  return { ...harness, props, view }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.useAuth.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('MessageThread identity display', () => {
  it('hides raw LID names and falls back to the WhatsApp username', async () => {
    const contact = makeContact({
      name: '123456789012345@lid',
      phone: '',
      wa_lid: '123456789012345@lid',
      wa_username: 'sweta_wa',
    })
    renderThread({ contact })

    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('@sweta_wa')
    expect(screen.getAllByText('@sweta_wa').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.queryByText('123456789012345')).toBeNull()
  })

  it('shows a BSUID handle for a contact without name, phone or username', () => {
    const contact = makeContact({
      name: undefined,
      phone: '',
      wa_user_id: 'US.1349120865',
    })
    renderThread({ contact })

    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('US.1349120865')
  })

  it('falls back to the generic Customer label when no identity exists', () => {
    const contact = makeContact({ name: undefined, phone: '', wa_username: null, wa_user_id: null })
    renderThread({ contact })

    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Customer')
  })

  it('renders the empty state when no conversation is selected', () => {
    renderThread({ conversation: null, contact: null })

    expect(screen.getByText('Select a conversation')).toBeTruthy()
    expect(screen.getByText('Choose a conversation from the left to start messaging')).toBeTruthy()
  })
})

describe('MessageThread session guardrail', () => {
  it('marks the Cloud API window expired after 24 hours', async () => {
    const lastInboundAt = new Date(Date.now() - 25 * 3600 * 1000).toISOString()
    renderThread({
      conversation: makeConversation({ last_inbound_at: lastInboundAt }),
      providerView: { provider: 'cloud_api', enforce_24h_window: true },
    })

    await waitFor(() => expect(screen.getByText('Expired')).toBeTruthy())
    await waitFor(() =>
      expect(screen.getByTestId('composer').getAttribute('data-expired')).toBe('true'),
    )
    expect(screen.getByTestId('composer').getAttribute('data-provider')).toBe('cloud_api')
  })

  it('shows the remaining hours for a recent customer message', async () => {
    const lastInboundAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    renderThread({
      conversation: makeConversation({ last_inbound_at: lastInboundAt }),
      providerView: { provider: 'cloud_api', enforce_24h_window: true },
    })

    await waitFor(() => expect(screen.getByText('22h remaining')).toBeTruthy())
    expect(screen.getByTestId('composer').getAttribute('data-expired')).toBe('false')
  })

  it('shows No customer messages when there is no inbound timestamp', async () => {
    renderThread({
      conversation: makeConversation(),
      providerView: { provider: 'cloud_api', enforce_24h_window: true },
    })

    await waitFor(() => expect(screen.getByText('No customer messages')).toBeTruthy())
    expect(screen.getByTestId('composer').getAttribute('data-expired')).toBe('true')
  })

  it('falls back to the loaded customer message when conversation.last_inbound_at is absent', async () => {
    const createdAt = new Date(Date.now() - 30 * 3600 * 1000).toISOString()
    renderThread({
      conversation: makeConversation({ last_inbound_at: null }),
      messages: [makeMessage({ id: 'old-1', created_at: createdAt })],
      providerView: { provider: 'cloud_api', enforce_24h_window: true },
    })

    await waitFor(() => expect(screen.getByText('Expired')).toBeTruthy())
  })

  it('disables the guardrail for Baileys accounts with the switch off', async () => {
    const lastInboundAt = new Date(Date.now() - 30 * 3600 * 1000).toISOString()
    renderThread({
      conversation: makeConversation({ last_inbound_at: lastInboundAt }),
      providerView: { provider: 'baileys', enforce_24h_window: false },
    })

    await waitFor(() =>
      expect(screen.getByText('Window guardrail off')).toBeTruthy(),
    )
    expect(screen.getByTestId('composer').getAttribute('data-expired')).toBe('false')
    await waitFor(() =>
      expect(screen.getByTestId('composer').getAttribute('data-provider')).toBe('baileys'),
    )
  })

  it('keeps the remaining time visible when the guardrail is off but the window is still open', async () => {
    const lastInboundAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    renderThread({
      conversation: makeConversation({ last_inbound_at: lastInboundAt }),
      providerView: { provider: 'baileys', enforce_24h_window: false },
    })

    await waitFor(() => expect(screen.getByText('22h remaining')).toBeTruthy())
    expect(screen.getByTestId('composer').getAttribute('data-expired')).toBe('false')
  })

  it('fails safe to the enforced Cloud API guardrail when the provider lookup fails', async () => {
    const lastInboundAt = new Date(Date.now() - 30 * 3600 * 1000).toISOString()
    renderThread({
      conversation: makeConversation({ last_inbound_at: lastInboundAt }),
      providerView: () => jsonResponse({ error: 'down' }, 500),
    })

    await waitFor(() => expect(screen.getByText('Expired')).toBeTruthy())
    expect(screen.getByTestId('composer').getAttribute('data-provider')).toBe('cloud_api')
  })
})

describe('MessageThread outbound wiring', () => {
  it('sends text optimistically and marks it sent on success', async () => {
    const { props, fetchMock } = renderThread({ messages: [makeMessage()] })

    await act(async () => {
      fireEvent.click(screen.getByText('send-text'))
    })
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/whatsapp/send')).toBe(true))

    const optimistic = vi.mocked(props.onNewMessage).mock.calls[0][0] as Message
    expect(optimistic.id.startsWith('temp-')).toBe(true)
    expect(optimistic).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'agent',
      content_type: 'text',
      content_text: 'Hi there',
      status: 'sending',
    })
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/whatsapp/send')!
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      conversation_id: 'conv-1',
      message_type: 'text',
      content_text: 'Hi there',
      reply_to_message_id: undefined,
    })
    await waitFor(() =>
      expect(props.onUpdateMessage).toHaveBeenCalledWith(optimistic.id, {
        status: 'sent',
        id: 'real-1',
      }),
    )
  })

  it('passes reply_to_message_id for replies and surfaces send failures', async () => {
    const { props, fetchMock } = renderThread(
      {
        messages: [makeMessage()],
        sendResponse: () => jsonResponse({ error: 'window_expired' }, 403),
      },
    )

    await act(async () => {
      fireEvent.click(screen.getByText('send-reply'))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to send: window_expired'),
    )
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/whatsapp/send')!
    expect(JSON.parse(String((call[1] as RequestInit).body))).toMatchObject({
      message_type: 'text',
      content_text: 'Reply text',
      reply_to_message_id: 'msg-1',
    })
    const optimistic = vi.mocked(props.onNewMessage).mock.calls[0][0] as Message
    expect(props.onUpdateMessage).toHaveBeenCalledWith(optimistic.id, { status: 'failed' })
  })

  it('sends interactive payloads with the reply target', async () => {
    const { fetchMock } = renderThread({ messages: [makeMessage()] })

    await act(async () => {
      fireEvent.click(screen.getByText('send-interactive'))
    })
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/whatsapp/send')).toBe(true),
    )
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/whatsapp/send')!
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      conversation_id: 'conv-1',
      message_type: 'interactive',
      interactive_payload: { kind: 'buttons', body: 'Pick', buttons: [{ id: 'a', title: 'A' }] },
      reply_to_message_id: 'msg-1',
    })
  })

  it('sends templates with body, header and button params and renders the optimistic body', async () => {
    const { props, fetchMock } = renderThread({ messages: [makeMessage()] })

    fireEvent.click(screen.getByText('open-templates'))
    await waitFor(() => expect(screen.getByTestId('template-picker')).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByText('pick-template'))
    })
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/whatsapp/send')).toBe(true),
    )

    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/whatsapp/send')!
    const body = JSON.parse(String((call[1] as RequestInit).body))
    expect(body).toMatchObject({
      conversation_id: 'conv-1',
      message_type: 'template',
      template_name: 'welcome',
      template_language: 'en_US',
      template_params: ['Ada'],
      template_message_params: {
        body: ['Ada'],
        headerText: 'Head',
        buttonParams: { 1: 'promo' },
      },
      content_text: 'Hello Ada',
    })
    const optimistic = vi.mocked(props.onNewMessage).mock.calls[0][0] as Message
    expect(optimistic).toMatchObject({
      content_type: 'template',
      template_name: 'welcome',
      content_text: 'Hello Ada',
      status: 'sending',
    })
  })

  it('surfaces template send failures and marks the bubble failed', async () => {
    const { props } = renderThread({
      messages: [makeMessage()],
      sendResponse: () => jsonResponse({ error: 'template_not_found' }, 400),
    })

    fireEvent.click(screen.getByText('open-templates'))
    await waitFor(() => expect(screen.getByTestId('template-picker')).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByText('pick-template'))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to send template: template_not_found'),
    )
    const optimistic = vi.mocked(props.onNewMessage).mock.calls[0][0] as Message
    expect(props.onUpdateMessage).toHaveBeenCalledWith(optimistic.id, { status: 'failed' })
  })

  it('posts reactions for real messages and rejects temp messages locally', async () => {
    const { fetchMock } = renderThread({
      messages: [makeMessage({ id: 'msg-1' }), makeMessage({ id: 'temp-2', status: 'sending' })],
      reactResponse: () => jsonResponse({ error: 'react.invalidEmoji' }, 400),
    })

    await screen.findByText('react-msg-1')
    await act(async () => {
      fireEvent.click(screen.getByText('react-msg-1'))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Reaction failed: react.invalidEmoji'),
    )
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/whatsapp/react')!
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      message_id: 'msg-1',
      emoji: '👍',
    })

    vi.mocked(toast.error).mockClear()
    fireEvent.click(screen.getByText('react-temp-2'))
    expect(toast.error).toHaveBeenCalledWith('Wait for the message to finish sending')
  })

  it('starts a reply quote from a message action', async () => {
    renderThread({ messages: [makeMessage({ id: 'msg-1', content_text: 'Hello!' })] })
    await screen.findByText('reply-msg-1')
    fireEvent.click(screen.getByText('reply-msg-1'))
    expect(screen.getByTestId('composer').getAttribute('data-reply-to')).toBe('msg-1')
  })
})

describe('MessageThread conversation actions', () => {
  it('updates conversation status via Supabase and calls onStatusChange', async () => {
    const { props, supabase } = renderThread({ messages: [makeMessage()] })

    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Closed' }))

    await waitFor(() => expect(props.onStatusChange).toHaveBeenCalledWith('conv-1', 'closed'))
    const updateCall = supabase.calls.find(
      (call) =>
        call.table === 'conversations' && call.ops.some((op) => op.method === 'update'),
    )
    expect(findOp(updateCall!, 'update')?.args[0]).toEqual({ status: 'closed' })
  })

  it('toasts and skips onStatusChange when the status update fails', async () => {
    const { props } = renderThread({
      messages: [makeMessage()],
      statusError: { message: 'permission denied' },
    })

    fireEvent.click(screen.getByRole('button', { name: /Open/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Closed' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not update conversation status.'),
    )
    expect(props.onStatusChange).not.toHaveBeenCalled()
  })

  it('assigns a teammate and dispatches the conversation_assigned automation trigger', async () => {
    const { props, fetchMock } = renderThread({
      messages: [makeMessage()],
      storedAssignedAgentId: 'user-2',
    })

    fireEvent.click(screen.getByRole('button', { name: /^Assign$/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Agent Two/ }))

    await waitFor(() => expect(props.onAssignChange).toHaveBeenCalledWith('conv-1', 'user-2'))
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url) === '/api/automations/engine'),
      ).toBe(true),
    )
    const engineCall = fetchMock.mock.calls.find(
      ([url]) => String(url) === '/api/automations/engine',
    )!
    expect(JSON.parse(String((engineCall[1] as RequestInit).body))).toEqual({
      trigger_type: 'conversation_assigned',
      contact_id: 'contact-1',
      context: { conversation_id: 'conv-1', agent_id: 'user-2' },
    })
  })

  it('rejects a stale assignee, refreshes profiles and skips the automation trigger', async () => {
    const { props, fetchMock } = renderThread({
      messages: [makeMessage()],
      storedAssignedAgentId: null,
    })

    fireEvent.click(screen.getByRole('button', { name: /^Assign$/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Agent Two/ }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'That teammate is no longer a member of this account',
      ),
    )
    expect(props.onAssignChange).toHaveBeenCalledWith('conv-1', null)
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/automations/engine'),
    ).toBe(false)
  })

  it('unassigns without firing the automation trigger', async () => {
    const { props, fetchMock } = renderThread({
      messages: [makeMessage()],
      conversation: makeConversation({ assigned_agent_id: 'user-2' }),
      storedAssignedAgentId: null,
    })

    fireEvent.click(await screen.findByRole('button', { name: /Agent Two/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Unassign' }))

    await waitFor(() => expect(props.onAssignChange).toHaveBeenCalledWith('conv-1', null))
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/automations/engine'),
    ).toBe(false)
  })

  it('resets unread_count when the active conversation has unread messages', async () => {
    const { supabase } = renderThread({
      conversation: makeConversation({ unread_count: 3 }),
      messages: [makeMessage()],
    })

    await waitFor(() => {
      const updateCall = supabase.calls.find(
        (call) =>
          call.table === 'conversations' &&
          call.ops.some((op) => op.method === 'update'),
      )
      expect(findOp(updateCall!, 'update')?.args[0]).toEqual({ unread_count: 0 })
    })
  })
})
