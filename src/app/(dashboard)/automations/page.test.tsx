// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, hasOp, type QueryCall } from '@/test/supabase-mock'
import type { Automation } from '@/types'
import AutomationsPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acct-1' }) }))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

function automation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-1',
    account_id: 'acct-1',
    user_id: 'user-1',
    name: 'Welcome message',
    description: 'Greets new contacts',
    trigger_type: 'new_message_received',
    trigger_config: {},
    is_active: true,
    execution_count: 1,
    last_executed_at: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as Automation
}

function setup(options: { rows?: Automation[]; loadError?: { message: string } | null } = {}) {
  const state = {
    rows: options.rows ?? [automation()],
    loadError: options.loadError ?? null,
    loads: 0,
  }
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'automations') {
        state.loads += 1
        return { data: state.rows, error: state.loadError }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return { supabase, state }
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => { ok: boolean; status?: number; json?: () => Promise<unknown> }
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const result = handler(String(input), init)
    return {
      ok: result.ok,
      status: result.status ?? (result.ok ? 200 : 500),
      json: result.json ?? (async () => ({})),
    } as Response
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AutomationsPage', () => {
  it('loads automations with trigger labels, run counts and last-run text', async () => {
    const { supabase } = setup({
      rows: [
        automation(),
        automation({
          id: 'auto-2',
          name: 'Tag follow-up',
          description: undefined,
          trigger_type: 'tag_added',
          is_active: false,
          execution_count: 4,
        }),
      ],
    })
    renderWithIntl(<AutomationsPage />)

    expect(await screen.findByText('Welcome message')).toBeTruthy()
    expect(screen.getByText('Greets new contacts')).toBeTruthy()
    expect(screen.getByText('New Message Received')).toBeTruthy()
    expect(screen.getByText('1 run')).toBeTruthy()
    expect(
      supabase.calls.some((call) => call.table === 'automations' && hasOp(call, 'eq', 'account_id', 'acct-1'))
    ).toBe(true)
    expect(screen.getAllByText('last never')).toHaveLength(2)
    expect(screen.getByText('Tag follow-up')).toBeTruthy()
    expect(screen.getByText('Tag Added')).toBeTruthy()
    expect(screen.getByText('4 runs')).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Deactivate' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Activate' })).toBeTruthy()
  })

  it('shows quick-start templates only while fewer than three automations exist', async () => {
    const { state } = setup({ rows: [] })
    const view = renderWithIntl(<AutomationsPage />)

    expect(await screen.findByText('No automations yet')).toBeTruthy()
    expect(screen.getByText('Quick-start templates')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Welcome Message/ }))
    expect(mocks.push).toHaveBeenCalledWith('/automations/new?template=welcome_message')

    view.unmount()
    state.rows = [
      automation({ id: 'a1' }),
      automation({ id: 'a2', name: 'Second' }),
      automation({ id: 'a3', name: 'Third' }),
    ]
    renderWithIntl(<AutomationsPage />)
    expect(await screen.findByText('Third')).toBeTruthy()
    expect(screen.queryByText('Quick-start templates')).toBeNull()
  })

  it('toggles active optimistically and rolls back on failure', async () => {
    setup({ rows: [automation({ is_active: true })] })
    const fetchMock = stubFetch(() => ({
      ok: false,
      json: async () => ({ error: 'update rejected' }),
    }))
    renderWithIntl(<AutomationsPage />)

    const toggle = await screen.findByRole('switch', { name: 'Deactivate' })
    fireEvent.click(toggle)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('update rejected'))
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/automations/auto-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ is_active: false }),
      }),
    )
    // Rolled back to the original active state.
    expect(await screen.findByRole('switch', { name: 'Deactivate' })).toBeTruthy()
  })

  it('duplicates an automation and reloads the list', async () => {
    const { state } = setup()
    stubFetch((url, init) => {
      if (url === '/api/automations/auto-1/duplicate' && init?.method === 'POST') {
        state.rows = [...state.rows, automation({ id: 'auto-copy', name: 'Welcome message (copy)' })]
        return { ok: true }
      }
      return { ok: false }
    })
    renderWithIntl(<AutomationsPage />)

    await screen.findByText('Welcome message')
    const row = screen.getByText('Welcome message').closest('li')!
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Automation duplicated'),
    )
    expect(await screen.findByText('Welcome message (copy)')).toBeTruthy()
    expect(row).toBeTruthy()
  })

  it('opens edit and logs routes from the card and menu', async () => {
    setup()
    renderWithIntl(<AutomationsPage />)

    fireEvent.click(await screen.findByText('Welcome message'))
    expect(mocks.push).toHaveBeenCalledWith('/automations/auto-1/edit')

    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'View Logs' }))
    expect(mocks.push).toHaveBeenCalledWith('/automations/auto-1/logs')

    fireEvent.click(screen.getByRole('button', { name: /Create Automation/ }))
    expect(mocks.push).toHaveBeenCalledWith('/automations/new')
  })

  it('confirms deletion, deletes the automation and reloads; keeps it on failure', async () => {
    const { state } = setup()
    let failDelete = true
    const fetchMock = stubFetch((url, init) => {
      if (url === '/api/automations/auto-1' && init?.method === 'DELETE') {
        if (failDelete) return { ok: false, json: async () => ({ error: 'delete failed' }) }
        state.rows = []
        return { ok: true }
      }
      return { ok: false }
    })
    renderWithIntl(<AutomationsPage />)

    await screen.findByText('Welcome message')
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    expect(await screen.findByText('Delete automation')).toBeTruthy()
    expect(
      screen.getByText(
        'This permanently removes Welcome message and its execution history. This cannot be undone.',
      ),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('delete failed'))
    expect(screen.getByText('Delete automation')).toBeTruthy()

    failDelete = false
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Automation deleted'),
    )
    expect(await screen.findByText('No automations yet')).toBeTruthy()
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
    ).toHaveLength(2)
  })

  it('shows the error state with retry when loading fails', async () => {
    setup({ loadError: { message: 'boom' } })
    renderWithIntl(<AutomationsPage />)

    expect(await screen.findByText('Failed to load automations')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })
})
