// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'

import { act, fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  type QueryCall,
  type QueryResult,
} from '@/test/supabase-mock'
import { WhatsAppConfig } from './whatsapp-config'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  useAuth: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: mocks.useAuth }))
vi.mock('./whatsapp-connect', () => ({
  WhatsAppConnect: ({ isAdmin }: { isAdmin: boolean }) => (
    <div data-testid="whatsapp-connect">connect-admin:{String(isAdmin)}</div>
  ),
}))
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))

interface ConfigRow {
  id: string
  user_id: string
  provider: string
  phone_number_id: string | null
  waba_id: string | null
  status: string | null
  connected_at: string | null
  registered_at: string | null
  subscribed_apps_at: string | null
  last_registration_error: string | null
  mirror_inbound_media: boolean | null
}

const BAILEYS_ROW: ConfigRow = {
  id: 'cfg-1',
  user_id: 'user-1',
  provider: 'baileys',
  phone_number_id: null,
  waba_id: null,
  status: 'disconnected',
  connected_at: null,
  registered_at: null,
  subscribed_apps_at: null,
  last_registration_error: null,
  mirror_inbound_media: true,
}

const CLOUD_ROW: ConfigRow = {
  id: 'cfg-1',
  user_id: 'user-1',
  provider: 'cloud_api',
  phone_number_id: '1234567890',
  waba_id: '9876543210',
  status: 'connected',
  connected_at: '2027-01-01T10:00:00.000Z',
  registered_at: '2027-01-01T10:00:00.000Z',
  subscribed_apps_at: '2027-01-01T10:00:00.000Z',
  last_registration_error: null,
  mirror_inbound_media: true,
}

interface HarnessOptions {
  row?: ConfigRow | null
  canEditSettings?: boolean
  configGet?: (url: string, init?: RequestInit) => Response
  providerGet?: () => Response
  providerPatch?: (init?: RequestInit) => Response
  configPatch?: (init?: RequestInit) => Response
  updateResult?: QueryResult
}

function setup(options: HarnessOptions = {}) {
  let updateResult: QueryResult = options.updateResult ?? { error: null }
  const row = options.row === undefined ? BAILEYS_ROW : options.row
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'whatsapp_config') {
        const isUpdate = call.ops.some((op) => op.method === 'update')
        if (isUpdate) return updateResult
        return { data: row, error: null }
      }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  mocks.useAuth.mockReturnValue({
    user: { id: 'user-1' },
    accountId: 'acct-1',
    loading: false,
    profileLoading: false,
    canEditSettings: options.canEditSettings ?? true,
  })

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url === '/api/whatsapp/config' && method === 'GET') {
      return (
        options.configGet?.(url, init) ??
        jsonResponse(
          row?.provider === 'baileys'
            ? {
                connected: true,
                provider: 'baileys',
                session: { status: 'connected', phone_e164: '+15551234567', push_name: 'Sweta' },
                has_verify_token: false,
              }
            : {
                connected: true,
                provider: 'cloud_api',
                has_verify_token: true,
                waba_subscription: null,
              },
        )
      )
    }
    if (url === '/api/whatsapp/provider' && method === 'GET') {
      return (
        options.providerGet?.() ??
        jsonResponse({ provider: 'baileys', local_templates: true, enforce_24h_window: true })
      )
    }
    if (url === '/api/whatsapp/provider' && method === 'PATCH') {
      return (
        options.providerPatch?.(init) ??
        jsonResponse({ provider: 'baileys', local_templates: true, enforce_24h_window: false })
      )
    }
    if (url === '/api/whatsapp/config' && method === 'PATCH') {
      return options.configPatch?.(init) ?? jsonResponse({ success: true, provider: 'cloud_api' })
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { supabase, fetchMock, setUpdateResult: (r: QueryResult) => (updateResult = r) }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.useAuth.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('WhatsAppConfig provider-aware settings', () => {
  it('renders the WhatsApp Web panel for Baileys accounts with provider selector, guardrail switch and media note', async () => {
    const { fetchMock } = setup()
    renderWithIntl(<WhatsAppConfig />)

    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())
    expect(screen.getByTestId('whatsapp-connect').textContent).toBe('connect-admin:true')
    expect(screen.getByText('WhatsApp provider')).toBeTruthy()
    expect(screen.getByText('WhatsApp Web (QR)')).toBeTruthy()
    expect(screen.getByText('Inbound media is always saved')).toBeTruthy()
    expect(
      screen.getByText(/WhatsApp Web downloads received images, video, audio and documents/),
    ).toBeTruthy()
    // Cloud API Meta form is not rendered on the Baileys branch.
    expect(screen.queryByText('Save Configuration')).toBeNull()
    expect(screen.queryByText('Keep inbound attachments')).toBeNull()

    const guardrail = await screen.findByRole('switch', { name: 'Enforce 24-hour window' })
    expect(guardrail.getAttribute('aria-checked')).toBe('true')
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/whatsapp/provider' && (init?.method ?? 'GET') === 'GET',
      ),
    ).toBe(true)
  })

  it('updates the 24-hour guardrail via PATCH and rolls back on failure', async () => {
    const first = setup()
    const view = renderWithIntl(<WhatsAppConfig />)
    const guardrail = await screen.findByRole('switch', { name: 'Enforce 24-hour window' })
    await act(async () => {
      fireEvent.click(guardrail)
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('24-hour guardrail updated'))
    const patchCall = first.fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/whatsapp/provider' && init?.method === 'PATCH',
    )
    expect(patchCall?.[1]?.body).toBe(JSON.stringify({ enforce_24h_window: false }))
    await waitFor(() => expect(guardrail.getAttribute('aria-checked')).toBe('false'))
    view.unmount()

    vi.mocked(toast.success).mockClear()
    const second = setup({
      providerPatch: () => jsonResponse({ error: 'update failed' }, 500),
    })
    renderWithIntl(<WhatsAppConfig />)
    const retry = await screen.findByRole('switch', { name: 'Enforce 24-hour window' })
    await act(async () => {
      fireEvent.click(retry)
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Couldn’t update the 24-hour guardrail'),
    )
    expect(retry.getAttribute('aria-checked')).toBe('true')
    expect(second.supabase.calls.some((c) => c.table === 'whatsapp_config')).toBe(true)
  })

  it('hides the guardrail switch when the provider view fetch fails', async () => {
    setup({ providerGet: () => jsonResponse({ error: 'boom' }, 500) })
    renderWithIntl(<WhatsAppConfig />)

    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())
    expect(screen.queryByRole('switch', { name: 'Enforce 24-hour window' })).toBeNull()
  })

  it('switches provider through PATCH /api/whatsapp/config and refetches', async () => {
    const { fetchMock } = setup({
      configPatch: () => jsonResponse({ success: true, provider: 'cloud_api' }),
    })
    renderWithIntl(<WhatsAppConfig />)
    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())

    const cloudButton = screen.getByRole('button', { name: 'Cloud API (Meta)' })
    await act(async () => {
      fireEvent.click(cloudButton)
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('WhatsApp provider updated'))
    const patchCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/whatsapp/config' && init?.method === 'PATCH',
    )
    expect(patchCall?.[1]?.body).toBe(JSON.stringify({ provider: 'cloud_api' }))
    // Refetches the config row + health after a successful switch.
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/api/whatsapp/config' && (init?.method ?? 'GET') === 'GET',
      ).length,
    ).toBeGreaterThanOrEqual(2)
  })

  it('surfaces provider switch errors without changing the provider', async () => {
    setup({
      configPatch: () => jsonResponse({ error: 'Meta credentials are required' }, 400),
    })
    renderWithIntl(<WhatsAppConfig />)
    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cloud API (Meta)' }))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Meta credentials are required', {
        duration: 8000,
      }),
    )
    expect(screen.getByTestId('whatsapp-connect')).toBeTruthy()
  })

  it('disables provider controls and notes admin-only access for viewers', async () => {
    setup({ canEditSettings: false })
    renderWithIntl(<WhatsAppConfig />)

    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())
    expect(screen.getByTestId('whatsapp-connect').textContent).toBe('connect-admin:false')
    expect(screen.getByText('Only account admins can change the WhatsApp provider.')).toBeTruthy()
    const buttons = screen.getAllByRole('button', { name: /Cloud API|WhatsApp Web/ })
    for (const button of buttons) expect((button as HTMLButtonElement).disabled).toBe(true)
  })

  it('renders the Cloud API Meta form with the mirror toggle and saves it optimistically', async () => {
    const harness = setup({ row: CLOUD_ROW })
    renderWithIntl(<WhatsAppConfig />)

    await waitFor(() => expect(screen.getByText('Keep inbound attachments')).toBeTruthy())
    expect(screen.getByText('Save Configuration')).toBeTruthy()
    expect(screen.getByDisplayValue('1234567890')).toBeTruthy()
    expect(screen.getByDisplayValue('9876543210')).toBeTruthy()
    expect(screen.queryByTestId('whatsapp-connect')).toBeNull()

    const mirror = screen.getByRole('switch', { name: 'Keep inbound attachments' })
    expect(mirror.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      fireEvent.click(mirror)
    })
    await waitFor(() => expect(mirror.getAttribute('aria-checked')).toBe('false'))
    expect(
      screen.getByText(
        'New attachments will stop being copied and will become unavailable about 30 days after they arrive.',
      ),
    ).toBeTruthy()
    const updateCall = harness.supabase.calls.find(
      (call) =>
        call.table === 'whatsapp_config' && call.ops.some((op) => op.method === 'update'),
    )
    expect(updateCall).toBeTruthy()
    const updateOp = updateCall!.ops.find((op) => op.method === 'update')
    expect(updateOp?.args[0]).toEqual({ mirror_inbound_media: false })
  })

  it('rolls back the mirror toggle and toasts when the update fails', async () => {
    setup({
      row: CLOUD_ROW,
      updateResult: { error: { message: 'permission denied' } },
    })
    renderWithIntl(<WhatsAppConfig />)

    const mirror = await screen.findByRole('switch', { name: 'Keep inbound attachments' })
    await act(async () => {
      fireEvent.click(mirror)
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not update the attachment setting.'),
    )
    expect(mirror.getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByText(/New attachments will stop being copied/)).toBeNull()
  })

  it('shows the loading state while the config row is being loaded', async () => {
    const supabase = createSupabaseMock({
      resolve: () => ({ data: null, error: null }),
    })
    // Never settle the first query so the loading branch stays mounted.
    supabase.client.from = vi.fn(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => new Promise(() => {}),
        }),
      }),
    })) as never
    mocks.createClient.mockReturnValue(supabase.client)
    mocks.useAuth.mockReturnValue({
      user: { id: 'user-1' },
      accountId: 'acct-1',
      loading: false,
      profileLoading: false,
      canEditSettings: true,
    })
    renderWithIntl(<WhatsAppConfig />)

    expect(screen.queryByTestId('whatsapp-connect')).toBeNull()
    expect(screen.queryByText('WhatsApp provider')).toBeNull()
  })
})
