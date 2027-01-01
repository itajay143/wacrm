// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'

import { act, fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import { WhatsAppConfig } from './whatsapp-config'

const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(),
}))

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

interface HarnessOptions {
  canEditSettings?: boolean
  providerGet?: () => Response | Promise<Response>
  providerPatch?: (init?: RequestInit) => Response
}

function setup(options: HarnessOptions = {}) {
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
    if (url === '/api/whatsapp/provider' && method === 'GET') {
      return (
        (await options.providerGet?.()) ??
        jsonResponse({ provider: 'baileys', local_templates: true, enforce_24h_window: true })
      )
    }
    if (url === '/api/whatsapp/provider' && method === 'PATCH') {
      return (
        options.providerPatch?.(init) ??
        jsonResponse({ provider: 'baileys', local_templates: true, enforce_24h_window: false })
      )
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock }
}

beforeEach(() => {
  mocks.useAuth.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('WhatsAppConfig', () => {
  it('renders the WhatsApp Web panel with the guardrail switch and no provider selector', async () => {
    const { fetchMock } = setup()
    renderWithIntl(<WhatsAppConfig />)

    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())
    expect(screen.getByTestId('whatsapp-connect').textContent).toBe('connect-admin:true')
    expect(screen.queryByText('WhatsApp provider')).toBeNull()
    expect(screen.queryByText('Cloud API (Meta)')).toBeNull()
    expect(screen.queryByText('Save Configuration')).toBeNull()

    const guardrail = await screen.findByRole('switch', {
      name: 'Enforce the 24-hour reply window',
    })
    expect(guardrail.getAttribute('aria-checked')).toBe('true')
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url) === '/api/whatsapp/provider' && (init?.method ?? 'GET') === 'GET',
      ),
    ).toBe(true)
  })

  it('updates the 24-hour guardrail via PATCH and rolls back on failure', async () => {
    const first = setup()
    const view = renderWithIntl(<WhatsAppConfig />)
    const guardrail = await screen.findByRole('switch', {
      name: 'Enforce the 24-hour reply window',
    })
    await act(async () => {
      fireEvent.click(guardrail)
    })
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Reply window setting updated'),
    )
    const patchCall = first.fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/whatsapp/provider' && init?.method === 'PATCH',
    )
    expect(patchCall?.[1]?.body).toBe(JSON.stringify({ enforce_24h_window: false }))
    await waitFor(() => expect(guardrail.getAttribute('aria-checked')).toBe('false'))
    view.unmount()

    vi.mocked(toast.success).mockClear()
    setup({
      providerPatch: () => jsonResponse({ error: 'update failed' }, 500),
    })
    renderWithIntl(<WhatsAppConfig />)
    const retry = await screen.findByRole('switch', {
      name: 'Enforce the 24-hour reply window',
    })
    await act(async () => {
      fireEvent.click(retry)
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not update the reply window setting'),
    )
    expect(retry.getAttribute('aria-checked')).toBe('true')
  })

  it('hides the guardrail switch when the provider view fetch fails', async () => {
    setup({ providerGet: () => jsonResponse({ error: 'boom' }, 500) })
    renderWithIntl(<WhatsAppConfig />)

    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())
    expect(
      screen.queryByRole('switch', { name: 'Enforce the 24-hour reply window' }),
    ).toBeNull()
  })

  it('disables the guardrail and notes admin-only access for viewers', async () => {
    setup({ canEditSettings: false })
    renderWithIntl(<WhatsAppConfig />)

    await waitFor(() => expect(screen.getByTestId('whatsapp-connect')).toBeTruthy())
    expect(screen.getByTestId('whatsapp-connect').textContent).toBe('connect-admin:false')
    expect(screen.getByText('Only account admins can change WhatsApp settings.')).toBeTruthy()
    const guardrail = await screen.findByRole('switch', {
      name: 'Enforce the 24-hour reply window',
    })
    expect(guardrail.getAttribute('aria-disabled')).toBe('true')
    await act(async () => {
      fireEvent.click(guardrail)
    })
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(
          ([url, init]) => String(url) === '/api/whatsapp/provider' && init?.method === 'PATCH',
        ),
    ).toBe(false)
  })

  it('shows the connect panel immediately but hides the guardrail until the view loads', async () => {
    setup({ providerGet: () => new Promise<Response>(() => {}) })
    renderWithIntl(<WhatsAppConfig />)

    expect(screen.getByTestId('whatsapp-connect')).toBeTruthy()
    expect(
      screen.queryByRole('switch', { name: 'Enforce the 24-hour reply window' }),
    ).toBeNull()
  })
})
