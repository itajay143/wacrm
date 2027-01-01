// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  type QueryCall,
} from '@/test/supabase-mock'
import { SettingsOverview } from './settings-overview'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  useAuth: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: mocks.useAuth }))
vi.mock('@/hooks/use-theme', () => ({
  useTheme: () => ({ mode: 'dark', theme: 'violet' }),
}))

interface OverviewFixture {
  whatsappRow?: { provider?: string | null; phone_number_id?: string | null } | null
  configResponse?: Record<string, unknown>
  canManageMembers?: boolean
}

function setup(fixture: OverviewFixture = {}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'whatsapp_config') {
        return { data: fixture.whatsappRow ?? null, error: null }
      }
      if (call.table === 'message_templates') {
        const pending = call.ops.some((op) => op.method === 'eq' && op.args[0] === 'status')
        return { data: null, error: null, count: pending ? 1 : 4 }
      }
      if (call.table === 'tags') return { data: null, error: null, count: 3 }
      if (call.table === 'custom_fields') return { data: null, error: null, count: 2 }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  mocks.useAuth.mockReturnValue({
    user: { id: 'user-1' },
    profile: {
      id: 'profile-1',
      full_name: 'Sweta Patel',
      email: 'sweta@example.com',
      avatar_url: null,
      role: 'admin',
      beta_features: [],
      account_id: 'acct-1',
      account_role: 'admin',
    },
    accountId: 'acct-1',
    accountRole: 'admin',
    defaultCurrency: 'USD',
    canManageMembers: fixture.canManageMembers ?? true,
    loading: false,
    profileLoading: false,
  })
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/account/members') {
      return jsonResponse({ members: [{ user_id: 'u1' }, { user_id: 'u2' }] })
    }
    if (url === '/api/account/invitations') {
      return jsonResponse({ invitations: [{ id: 'i1' }] })
    }
    if (url === '/api/whatsapp/config') {
      return jsonResponse(fixture.configResponse ?? { connected: false })
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { supabase, fetchMock }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.useAuth.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SettingsOverview', () => {
  it('shows a connected Baileys account as Connected even without a phone_number_id', async () => {
    setup({
      whatsappRow: { provider: 'baileys', phone_number_id: null },
      configResponse: {
        connected: true,
        provider: 'baileys',
        session: { status: 'connected', phone_e164: '+15551234567', push_name: 'Sweta' },
      },
    })
    const onSelect = vi.fn()
    renderWithIntl(<SettingsOverview onSelect={onSelect} />)

    await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy())
    const tile = screen.getByText('Connected').closest('button')
    expect(tile).toBeTruthy()
    tile?.click()
    expect(onSelect).toHaveBeenCalledWith('whatsapp')
  })

  it('shows Not paired yet for an unpaired Baileys config row', async () => {
    setup({
      whatsappRow: { provider: 'baileys', phone_number_id: null },
      configResponse: {
        connected: false,
        provider: 'baileys',
        session: { status: 'pairing', phone_e164: null, push_name: null },
      },
    })
    renderWithIntl(<SettingsOverview onSelect={vi.fn()} />)

    await waitFor(() => expect(screen.getByText('Not paired yet')).toBeTruthy())
    expect(screen.queryByText('Not set up yet')).toBeNull()
  })

  it('shows Needs reconnecting when the Baileys session dropped', async () => {
    setup({
      whatsappRow: { provider: 'baileys', phone_number_id: null },
      configResponse: {
        connected: false,
        provider: 'baileys',
        session: { status: 'reconnecting', phone_e164: '+15551234567', push_name: 'Sweta' },
      },
    })
    renderWithIntl(<SettingsOverview onSelect={vi.fn()} />)

    await waitFor(() => expect(screen.getByText('Needs reconnecting')).toBeTruthy())
  })

  it('shows Not set up yet when no config row exists', async () => {
    setup({
      whatsappRow: null,
      configResponse: { connected: false, provider: 'cloud_api' },
    })
    renderWithIntl(<SettingsOverview onSelect={vi.fn()} />)

    await waitFor(() => expect(screen.getByText('Not set up yet')).toBeTruthy())
  })

  it('keeps Cloud API configured/connected detection based on phone_number_id', async () => {
    const first = setup({
      whatsappRow: { provider: 'cloud_api', phone_number_id: '1234567890' },
      configResponse: { connected: true, provider: 'cloud_api' },
    })
    const view = renderWithIntl(<SettingsOverview onSelect={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy())
    const configCall = first.supabase.calls.find((c) => c.table === 'whatsapp_config')
    expect(configCall).toBeTruthy()
    const selectOp = findOp(configCall!, 'select')
    expect(selectOp?.args[0]).toBe('provider, phone_number_id')
    view.unmount()

    setup({
      whatsappRow: { provider: 'cloud_api', phone_number_id: null },
      configResponse: { connected: false, provider: 'cloud_api' },
    })
    renderWithIntl(<SettingsOverview onSelect={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('Not set up yet')).toBeTruthy())
  })

  it('renders account counts, identity, role chip and navigates on tile click', async () => {
    setup()
    const onSelect = vi.fn()
    renderWithIntl(<SettingsOverview onSelect={onSelect} />)

    await waitFor(() => expect(screen.getByText('2 members · 1 pending invite')).toBeTruthy())
    expect(screen.getByText('Sweta Patel')).toBeTruthy()
    expect(screen.getByText('sweta@example.com')).toBeTruthy()
    expect(screen.getByText('4 templates · 1 pending review')).toBeTruthy()
    expect(screen.getByText('3 tags · 2 custom fields')).toBeTruthy()
    expect(screen.getByText(/Don't want to run your own server/)).toBeTruthy()

    screen.getByText('Team members').closest('button')?.click()
    expect(onSelect).toHaveBeenCalledWith('members')
  })

  it('hides the managed-version note for non-managers and shows member fallback copy', async () => {
    setup({ canManageMembers: false })
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/account/members') return jsonResponse({ error: 'forbidden' }, 403)
      if (url === '/api/whatsapp/config') return jsonResponse({ connected: false })
      return jsonResponse({})
    })
    renderWithIntl(<SettingsOverview onSelect={vi.fn()} />)

    await waitFor(() => expect(screen.getByText('View team members')).toBeTruthy())
    expect(screen.queryByText(/Don't want to run your own server/)).toBeNull()
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/account/invitations')).toBe(
      false,
    )
  })

  it('shows per-tile loading labels while queries are in flight', async () => {
    mocks.createClient.mockReturnValue(
      createSupabaseMock({ defaultResult: { data: null, error: null, count: null } }).client,
    )
    mocks.useAuth.mockReturnValue({
      user: { id: 'user-1' },
      profile: null,
      accountId: 'acct-1',
      accountRole: null,
      defaultCurrency: 'USD',
      canManageMembers: false,
      loading: false,
      profileLoading: false,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (input: RequestInfo | URL) =>
          new Promise<Response>((resolve) => {
            if (String(input) !== '/api/whatsapp/config') resolve(jsonResponse({ members: [] }))
          }),
      ),
    )
    const { unmount } = renderWithIntl(<SettingsOverview onSelect={vi.fn()} />)

    expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0)
    expect(screen.queryByText('Not set up yet')).toBeNull()
    unmount()
  })
})
