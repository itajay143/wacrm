// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import QRCode from 'qrcode'
import { toast } from 'sonner'

import {
  act,
  fireEvent,
  jsonResponse,
  renderWithIntl,
  screen,
  waitFor as rtlWaitFor,
} from '@/test/dom'
import type { WorkerSessionSnapshot } from '@/lib/whatsapp/worker-protocol'
import { WhatsAppConnect } from './whatsapp-connect'

const waitFor: typeof rtlWaitFor = (callback, options) =>
  rtlWaitFor(callback, { timeout: 3000, ...options })

vi.mock('qrcode', () => ({
  default: {
    toDataURL: vi.fn(async (value: string) => `data:image/png;base64,${btoa(value)}`),
  },
}))

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))

const qrToDataUrl = vi.mocked(QRCode.toDataURL)

function snapshot(overrides: Partial<WorkerSessionSnapshot> = {}): WorkerSessionSnapshot {
  return {
    accountId: 'acct-1',
    provider: 'baileys',
    status: 'disconnected',
    qr: null,
    meJid: null,
    meLid: null,
    phoneE164: null,
    pushName: null,
    lastConnectedAt: null,
    lastDisconnectCode: null,
    lastError: null,
    reconnectAttempts: 0,
    workerId: 'worker-1',
    updatedAt: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

interface WorkerStatusFixture {
  configured: boolean
  reachable: boolean
  error: string | null
}

const READY_WORKER: WorkerStatusFixture = { configured: true, reachable: true, error: null }

function statusResponse(
  session: WorkerSessionSnapshot | null,
  worker = READY_WORKER,
  provider: 'baileys' | 'cloud_api' = 'baileys',
) {
  return jsonResponse({ provider, session, worker })
}

function stubFetch(
  status: WorkerSessionSnapshot | null | (() => Response),
  overrides: {
    action?: (url: string, init?: RequestInit) => Response
    worker?: WorkerStatusFixture
  } = {},
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/whatsapp/session/status') {
      if (typeof status === 'function') return status()
      return statusResponse(status, overrides.worker ?? READY_WORKER)
    }
    if (overrides.action) return overrides.action(url, init)
    return jsonResponse({ success: true, session: snapshot({ status: 'connected' }) })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('WhatsAppConnect', () => {
  beforeEach(() => {
    vi.stubGlobal('confirm', vi.fn(() => true))
    qrToDataUrl.mockClear()
  })

  it('shows an admin-only notice and skips polling for non-admins', () => {
    const fetchMock = stubFetch(snapshot())
    renderWithIntl(<WhatsAppConnect isAdmin={false} />)

    expect(screen.getByText('Admin access required')).toBeTruthy()
    expect(screen.getByText(/Only account admins can connect/)).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('renders a loading spinner while the first status poll is in flight', async () => {
    let resolveStatus: (res: Response) => void = () => {}
    const pending = new Promise<Response>((resolve) => {
      resolveStatus = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(() => pending),
    )
    renderWithIntl(<WhatsAppConnect isAdmin />)

    expect(screen.queryByText('Disconnected')).toBeNull()
    await act(async () => {
      resolveStatus(statusResponse(snapshot()))
    })
    await waitFor(() => expect(screen.getByText('Disconnected')).toBeTruthy())
  })

  it('renders disconnected state with guidance, connect button and diagnostics', async () => {
    stubFetch(
      snapshot({
        lastDisconnectCode: 428,
        reconnectAttempts: 3,
        lastError: 'connection lost',
        updatedAt: '2027-01-01T10:00:00.000Z',
      }),
    )
    renderWithIntl(<WhatsAppConnect isAdmin />)

    await waitFor(() => expect(screen.getByText('Disconnected')).toBeTruthy())
    expect(screen.getByText(/Click Connect WhatsApp to generate a pairing QR code/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Connect WhatsApp/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Restart/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Disconnect/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Log out/ })).toBeNull()
    expect(screen.getByText('Last error')).toBeTruthy()
    expect(
      screen.getByText(
        'WhatsApp connection closed — The WhatsApp Web socket closed. Reconnecting with the same credentials.',
      ),
    ).toBeTruthy()
    expect(screen.getByText('Diagnostics')).toBeTruthy()
    expect(screen.getByText('428')).toBeTruthy()
    expect(screen.getByText('3')).toBeTruthy()
  })

  it('falls back to the stored error text for unknown disconnect codes', async () => {
    stubFetch(
      snapshot({
        lastDisconnectCode: 9999,
        lastError: 'connection lost',
      }),
    )
    renderWithIntl(<WhatsAppConnect isAdmin />)

    await waitFor(() => expect(screen.getByText('Disconnected')).toBeTruthy())
    expect(screen.getByText('Last error')).toBeTruthy()
    expect(screen.getByText('connection lost')).toBeTruthy()
  })

  it('renders the pairing QR code, countdown and QR actions', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    const fetchMock = stubFetch(
      snapshot({
        status: 'pairing',
        qr: { value: 'qr-payload-1', expiresAt },
      }),
    )
    renderWithIntl(<WhatsAppConnect isAdmin />)

    await waitFor(() => expect(screen.getByText('Waiting for QR scan')).toBeTruthy())
    const img = await screen.findByAltText('WhatsApp pairing QR code')
    expect(qrToDataUrl).toHaveBeenCalledWith(
      'qr-payload-1',
      expect.objectContaining({ width: 256, margin: 1, errorCorrectionLevel: 'M' }),
    )
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${btoa('qr-payload-1')}`)
    expect(screen.getByText(/QR expires in \d+s/)).toBeTruthy()
    expect(screen.getByText(/never stored on the server or written to logs/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Refresh QR code/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Disconnect/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Connect WhatsApp/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Log out/ })).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/whatsapp/session/status', { cache: 'no-store' })
  })

  it('shows the expired-QR state when the pairing code has lapsed', async () => {
    const expiresAt = new Date(Date.now() - 5_000).toISOString()
    stubFetch(snapshot({ status: 'pairing', qr: { value: 'qr-old', expiresAt } }))
    renderWithIntl(<WhatsAppConnect isAdmin />)

    await waitFor(() =>
      expect(screen.getByText('QR code expired — click Refresh QR code.')).toBeTruthy(),
    )
    expect(screen.queryByText(/QR expires in/)).toBeNull()
  })

  it('shows a spinner while the QR image is still being generated', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    let resolveQr: (url: string) => void = () => {}
    qrToDataUrl.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveQr = resolve
        }),
    )
    stubFetch(snapshot({ status: 'pairing', qr: { value: 'qr-late', expiresAt } }))
    renderWithIntl(<WhatsAppConnect isAdmin />)

    await waitFor(() => expect(screen.getByText('Waiting for QR scan')).toBeTruthy())
    expect(screen.queryByAltText('WhatsApp pairing QR code')).toBeNull()
    await act(async () => {
      resolveQr('data:image/png;base64,qr-late')
    })
    await waitFor(() =>
      expect(screen.getByAltText('WhatsApp pairing QR code').getAttribute('src')).toBe(
        'data:image/png;base64,qr-late',
      ),
    )
  })

  it('refreshes the QR code through the restart command and reports success', async () => {
    const expiresAt = new Date(Date.now() - 1_000).toISOString()
    const fetchMock = stubFetch(snapshot({ status: 'pairing', qr: { value: 'qr-old', expiresAt } }))
    renderWithIntl(<WhatsAppConnect isAdmin />)

    const refresh = await screen.findByRole('button', { name: /Refresh QR code/ })
    fireEvent.click(refresh)

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Generating a new QR code'))
    const actionCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/api/whatsapp/session/restart'),
    )
    expect(actionCall).toBeTruthy()
    expect(actionCall?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
  })

  it('shows connected identity and wires restart/disconnect controls', async () => {
    const connected = snapshot({
      status: 'connected',
      phoneE164: '+15551234567',
      pushName: 'Sweta',
      lastConnectedAt: '2027-01-01T09:00:00.000Z',
    })
    const fetchMock = stubFetch(connected)
    renderWithIntl(<WhatsAppConnect isAdmin />)

    await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy())
    expect(screen.getByText('+15551234567')).toBeTruthy()
    expect(screen.getByText('Sweta')).toBeTruthy()
    expect(screen.getByText(/This number is connected/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Connect WhatsApp/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Restart/ }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restart requested'))
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/whatsapp/session/restart'),
    ).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /^Disconnect$/ }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Disconnect requested'))
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/whatsapp/session/disconnect'),
    ).toBe(true)
  })

  it('asks for confirmation before logging out and respects cancel', async () => {
    const confirmMock = vi.fn(() => false)
    vi.stubGlobal('confirm', confirmMock)
    const fetchMock = stubFetch(snapshot({ status: 'connected', phoneE164: '+15550001' }))
    renderWithIntl(<WhatsAppConnect isAdmin />)

    const logout = await screen.findByRole('button', { name: /Log out/ })
    fireEvent.click(logout)
    expect(confirmMock).toHaveBeenCalledWith(
      expect.stringContaining('Logging out unlinks this device'),
    )
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/api/whatsapp/session/logout')),
    ).toBe(false)

    confirmMock.mockReturnValue(true)
    fireEvent.click(logout)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logged out'))
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/whatsapp/session/logout'),
    ).toBe(true)
  })

  it('offers connect and logout for logged_out/banned/error states', async () => {
    for (const status of ['logged_out', 'banned', 'conflict', 'error'] as const) {
      vi.unstubAllGlobals()
      stubFetch(snapshot({ status }))
      const { unmount } = renderWithIntl(<WhatsAppConnect isAdmin />)
      await waitFor(() => expect(screen.getByRole('button', { name: /Connect WhatsApp/ })).toBeTruthy())
      expect(screen.getByRole('button', { name: /Log out/ })).toBeTruthy()
      unmount()
    }
  })

  it('surfaces action failures as an error toast with the server message', async () => {
    stubFetch(snapshot({ status: 'connected' }), {
      action: () => jsonResponse({ error: 'WhatsApp Web is not enabled for this account' }, 400),
    })
    renderWithIntl(<WhatsAppConnect isAdmin />)

    const restart = await screen.findByRole('button', { name: /Restart/ })
    fireEvent.click(restart)
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('WhatsApp Web is not enabled for this account', {
        duration: 8000,
      }),
    )
  })

  it('surfaces a status fetch failure with the server error', async () => {
    stubFetch(() => jsonResponse({ error: 'session lookup failed' }, 500))
    renderWithIntl(<WhatsAppConnect isAdmin />)

    await waitFor(() => expect(screen.getByText('Could not load session status')).toBeTruthy())
    expect(screen.getByText('session lookup failed')).toBeTruthy()
  })

  it('shows a removal alert for legacy cloud_api accounts without worker or connect controls', async () => {
    stubFetch(() =>
      jsonResponse({
        provider: 'cloud_api',
        session: null,
        worker: { configured: true, reachable: false, error: null },
        reason: 'cloud_api_removed',
        message: 'WhatsApp Cloud API is no longer supported. Connect your WhatsApp number via WhatsApp Web in Settings → WhatsApp.',
      }),
    )
    renderWithIntl(<WhatsAppConnect isAdmin />)
    await waitFor(() =>
      expect(screen.getByText('WhatsApp Cloud API was removed')).toBeTruthy(),
    )
    expect(
      screen.getByText(/WhatsApp Cloud API is no longer supported/),
    ).toBeTruthy()
    expect(screen.queryByText('WhatsApp worker unreachable')).toBeNull()
    expect(screen.queryByRole('button', { name: /Connect WhatsApp/ })).toBeNull()
  })

  it('shows worker not-configured and unreachable banners', async () => {
    stubFetch(snapshot(), {
      worker: { configured: false, reachable: false, error: 'WhatsApp worker is not configured' },
    })
    const first = renderWithIntl(<WhatsAppConnect isAdmin />)
    await waitFor(() => expect(screen.getByText('WhatsApp worker not configured')).toBeTruthy())
    expect(screen.getByText('WhatsApp worker is not configured')).toBeTruthy()
    first.unmount()

    stubFetch(snapshot(), {
      worker: { configured: true, reachable: false, error: 'connect ECONNREFUSED' },
    })
    renderWithIntl(<WhatsAppConnect isAdmin />)
    await waitFor(() => expect(screen.getByText('WhatsApp worker unreachable')).toBeTruthy())
    expect(screen.getByText('connect ECONNREFUSED')).toBeTruthy()
  })

  it('polls again after the idle interval and speeds up while pairing', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = stubFetch(snapshot({ status: 'disconnected' }))
      renderWithIntl(<WhatsAppConnect isAdmin />)

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)

      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/whatsapp/session/status') {
          return statusResponse(
            snapshot({
              status: 'pairing',
              qr: { value: 'qr-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
            }),
          )
        }
        return jsonResponse({ success: true })
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
      })
      const afterPairing = fetchMock.mock.calls.length

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(afterPairing)
    } finally {
      vi.useRealTimers()
    }
  })
})
