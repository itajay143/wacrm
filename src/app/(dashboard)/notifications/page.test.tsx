// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  act,
  fireEvent,
  renderWithIntl,
  screen,
  waitFor,
  within,
} from '@/test/dom'
import {
  createSupabaseMock,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import type { Notification } from '@/types'
import NotificationsPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
  accountId: 'acct-1' as string | null,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: mocks.accountId }),
}))
vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}))

function notification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: 'n1',
    account_id: 'acct-1',
    user_id: 'user-1',
    type: 'conversation_assigned',
    conversation_id: 'conv-1',
    contact_id: 'c1',
    actor_user_id: 'u-actor',
    title: 'legacy title',
    body: 'legacy body',
    read_at: undefined,
    created_at: new Date().toISOString(),
    ...overrides,
  }
}

interface SetupOptions {
  notifications?: Notification[]
  actors?: { user_id: string; full_name: string | null }[]
  contacts?: { id: string; name: string | null; phone: string; wa_username: string | null; wa_user_id: string | null }[]
  loadError?: { message: string } | null
  updateError?: { message: string } | null
}

function setup(options: SetupOptions = {}) {
  const state = {
    notifications: options.notifications ?? [notification()],
    loadError: options.loadError ?? null,
    updateError: options.updateError ?? null,
  }
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'notifications') {
        if (hasOp(call, 'update')) {
          return { data: null, error: state.updateError }
        }
        if (state.loadError) return { data: null, error: state.loadError }
        return { data: state.notifications, error: null }
      }
      if (call.table === 'profiles') {
        return {
          data: options.actors ?? [
            { user_id: 'u-actor', full_name: 'Grace Agent' },
          ],
          error: null,
        }
      }
      if (call.table === 'contacts') {
        return {
          data: options.contacts ?? [
            {
              id: 'c1',
              name: '123456789012345@lid',
              phone: '+15550001111',
              wa_username: null,
              wa_user_id: null,
            },
          ],
          error: null,
        }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return { supabase, state }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
  mocks.accountId = 'acct-1'
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('NotificationsPage', () => {
  it('loads notifications with translated copy, actor/contact names and unread markers', async () => {
    const { supabase } = setup({
      notifications: [
        notification(),
        notification({
          id: 'n2',
          read_at: '2027-01-01T12:00:00.000Z',
          actor_user_id: undefined,
          contact_id: undefined,
        }),
      ],
    })
    renderWithIntl(<NotificationsPage />)

    expect(await screen.findByText('Notifications')).toBeTruthy()
    expect(
      screen.getByText('Conversations other teammates assign to you show up here.'),
    ).toBeTruthy()

    expect(screen.getAllByText('New conversation assigned')).toHaveLength(2)
    expect(
      screen.getByText('Grace Agent assigned you a conversation with +15550001111'),
    ).toBeTruthy()
    expect(
      screen.getByText('Someone assigned you a conversation with a contact'),
    ).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getAllByLabelText('Unread')).toHaveLength(1)

    const contactsQuery = supabase.calls.find((call) => call.table === 'contacts')
    expect(contactsQuery!.ops.find((op) => op.method === 'in')?.args).toEqual([
      'id',
      ['c1'],
    ])
    const profilesQuery = supabase.calls.find((call) => call.table === 'profiles')
    expect(profilesQuery!.ops.find((op) => op.method === 'in')?.args).toEqual([
      'user_id',
      ['u-actor'],
    ])

    const markAll = screen.getByRole('button', { name: /Mark all as read/ }) as HTMLButtonElement
    expect(markAll.disabled).toBe(false)
  })

  it('marks a notification read on click and navigates to its conversation', async () => {
    const { supabase, state } = setup()
    renderWithIntl(<NotificationsPage />)

    const row = await screen.findByRole('button', { name: /New conversation assigned/ })
    fireEvent.click(row)

    expect(mocks.push).toHaveBeenCalledWith('/inbox?c=conv-1')
    await waitFor(() =>
      expect(
        supabase.calls.find(
          (call) => call.table === 'notifications' && hasOp(call, 'update'),
        ),
      ).toBeTruthy(),
    )
    const update = supabase.calls.find(
      (call) => call.table === 'notifications' && hasOp(call, 'update'),
    )!
    expect(hasOp(update, 'eq', 'id', 'n1')).toBe(true)
    expect(hasOp(update, 'is', 'read_at', null)).toBe(true)
    await waitFor(() => expect(screen.queryByLabelText('Unread')).toBeNull())

    supabase.calls.length = 0
    state.notifications = [notification({ read_at: '2027-01-01T12:00:00.000Z' })]
    fireEvent.click(screen.getByRole('button', { name: /New conversation assigned/ }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledTimes(2))
    expect(
      supabase.calls.find(
        (call) => call.table === 'notifications' && hasOp(call, 'update'),
      ),
    ).toBeUndefined()
  })

  it('marks a notification read without navigating when it has no conversation', async () => {
    setup({
      notifications: [notification({ conversation_id: undefined })],
    })
    renderWithIntl(<NotificationsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /New conversation assigned/ }))
    await waitFor(() => expect(screen.queryByLabelText('Unread')).toBeNull())
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('marks all notifications read and rolls back on failure', async () => {
    const { supabase, state } = setup({
      notifications: [
        notification(),
        notification({ id: 'n2', conversation_id: 'conv-2' }),
      ],
      updateError: { message: 'nope' },
    })
    renderWithIntl(<NotificationsPage />)

    const markAll = await screen.findByRole('button', { name: /Mark all as read/ })
    fireEvent.click(markAll)

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to mark all as read'),
    )
    const update = supabase.calls.find(
      (call) => call.table === 'notifications' && hasOp(call, 'update'),
    )!
    expect(hasOp(update, 'eq', 'account_id', 'acct-1')).toBe(true)
    expect(hasOp(update, 'is', 'read_at', null)).toBe(true)
    const loads = supabase.calls.filter(
      (call) => call.table === 'notifications' && hasOp(call, 'select'),
    )
    expect(loads.length).toBeGreaterThanOrEqual(2)
    expect(state.updateError).toBeTruthy()
  })

  it('surfaces per-row mark-read failures and reloads', async () => {
    const { supabase } = setup({ updateError: { message: 'nope' } })
    renderWithIntl(<NotificationsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /New conversation assigned/ }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to mark notification as read'),
    )
    const loads = supabase.calls.filter(
      (call) => call.table === 'notifications' && hasOp(call, 'select'),
    )
    expect(loads.length).toBeGreaterThanOrEqual(2)
  })

  it('reacts to realtime inserts, updates and deletes', async () => {
    const { supabase } = setup({
      notifications: [notification()],
    })
    renderWithIntl(<NotificationsPage />)
    await screen.findByText('New conversation assigned')

    await waitFor(() =>
      expect(
        supabase.channelHandlers.filter((h) => h.event === 'postgres_changes'),
      ).toHaveLength(1),
    )
    const handler = supabase.channelHandlers.find((h) => h.event === 'postgres_changes')!
    expect(handler.filter).toMatchObject({
      event: '*',
      schema: 'public',
      table: 'notifications',
    })

    await act(async () => {
      handler.callback({
        eventType: 'INSERT',
        new: notification({ id: 'n-insert', created_at: new Date().toISOString() }),
      })
    })
    await waitFor(() => expect(screen.getAllByLabelText('Unread').length).toBeGreaterThanOrEqual(1))
    expect(
      supabase.calls.filter((call) => call.table === 'notifications' && hasOp(call, 'select')).length,
    ).toBeGreaterThanOrEqual(2)

    await act(async () => {
      handler.callback({
        eventType: 'UPDATE',
        new: { ...notification(), read_at: '2027-01-02T00:00:00.000Z' },
      })
    })
    await waitFor(() => expect(screen.queryByLabelText('Unread')).toBeNull())

    await act(async () => {
      handler.callback({ eventType: 'DELETE', old: { id: 'n1' } })
    })
    await waitFor(() =>
      expect(screen.queryByText('Grace Agent assigned you a conversation with +15550001111')).toBeNull(),
    )
  })

  it('shows the empty state and error state', async () => {
    setup({ notifications: [] })
    const first = renderWithIntl(<NotificationsPage />)
    expect(await screen.findByText('No notifications yet')).toBeTruthy()
    expect(
      screen.getByText("You'll see an alert here when someone assigns you a conversation."),
    ).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: /Mark all as read/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    first.unmount()

    setup({ loadError: { message: 'permission denied' } })
    renderWithIntl(<NotificationsPage />)
    const errorText = await screen.findByText('permission denied')
    expect(errorText).toBeTruthy()
    expect(within(document.body).getByRole('button', { name: 'Retry' })).toBeTruthy()
  })
})
