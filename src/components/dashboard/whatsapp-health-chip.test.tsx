// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import { WhatsAppHealthChip } from './whatsapp-health-chip'

function stubHealth(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => jsonResponse(body, status))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('WhatsAppHealthChip', () => {
  it('shows the connected Baileys number and session state', async () => {
    stubHealth({
      state: 'connected',
      displayPhoneNumber: '+15551234567',
      quality: 'GREEN',
      limit: null,
      provider: 'baileys',
      session: {
        status: 'connected',
        phoneE164: '+15551234567',
        pushName: 'Sweta',
        lastConnectedAt: null,
        lastDisconnectCode: null,
        lastError: null,
        reconnectAttempts: 0,
      },
    })
    const { container } = renderWithIntl(<WhatsAppHealthChip />)

    await waitFor(() =>
      expect(screen.getByText('+15551234567 · Connected')).toBeTruthy(),
    )
    const link = screen.getByRole('link')
    expect(link.getAttribute('href')).toBe('/settings?tab=whatsapp')
    expect(link.getAttribute('title')).toBe('WhatsApp number health')
    expect(container.querySelector('.bg-status-good')).toBeTruthy()
  })

  it('shows the Baileys pairing state with a neutral dot', async () => {
    stubHealth({
      state: 'disconnected',
      displayPhoneNumber: null,
      quality: 'UNKNOWN',
      limit: null,
      provider: 'baileys',
      session: { status: 'pairing' },
    })
    const { container } = renderWithIntl(<WhatsAppHealthChip />)

    await waitFor(() => expect(screen.getByText('Pairing')).toBeTruthy())
    expect(container.querySelector('.bg-muted-foreground\\/60')).toBeTruthy()
    expect(screen.queryByText(/Connected/)).toBeNull()
  })

  it('shows a red dot and concrete label for Baileys session faults', async () => {
    const cases: Array<[string, string]> = [
      ['logged_out', 'Logged out'],
      ['banned', 'Banned'],
      ['conflict', 'Session conflict'],
      ['error', 'Session error'],
    ]
    for (const [status, label] of cases) {
      stubHealth({
        state: 'disconnected',
        displayPhoneNumber: null,
        quality: status === 'banned' ? 'RED' : 'UNKNOWN',
        limit: null,
        provider: 'baileys',
        session: { status },
      })
      const { container, unmount } = renderWithIntl(<WhatsAppHealthChip />)
      await waitFor(() => expect(screen.getByText(label)).toBeTruthy())
      expect(container.querySelector('.bg-status-critical')).toBeTruthy()
      unmount()
    }
  })

  it('renders nothing when the health endpoint fails', async () => {
    stubHealth({ error: 'boom' }, 500)
    const { container } = renderWithIntl(<WhatsAppHealthChip />)

    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled())
    expect(container.innerHTML).toBe('')
  })
})
