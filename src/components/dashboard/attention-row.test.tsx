// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  fireEvent,
  jsonResponse,
  renderWithIntl,
  screen,
  waitFor,
  within,
} from '@/test/dom'
import type { DashboardOverview } from '@/lib/dashboard/overview'
import { AttentionRow } from './attention-row'

function overview(overrides: Partial<DashboardOverview['attention']> = {}): DashboardOverview {
  return {
    attention: {
      waiting: 3,
      oldestWaitingSince: new Date(Date.now() - 45 * 60_000).toISOString(),
      waitingOverTarget: 2,
      unassigned: 1,
      windowsClosing: 2,
      failed: 3,
      failedMessages: [
        {
          id: 'fm-1',
          conversationId: 'conv-1',
          contactName: '123456789012345@lid',
          contactPhone: null,
          preview: 'Your order has shipped',
          errorCode: 132000,
          errorTitle: 'Template rejected',
          at: '2027-01-02T14:05:00.000Z',
        },
      ],
      queue: [],
      ...overrides,
    },
  } as unknown as DashboardOverview
}

function stubProvider(options: { enforce?: boolean; fail?: boolean } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/whatsapp/provider') {
        if (options.fail) throw new Error('offline')
        return jsonResponse({
          provider: 'baileys',
          local_templates: true,
          enforce_24h_window: options.enforce ?? true,
        })
      }
      return jsonResponse({})
    }),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AttentionRow', () => {
  it('renders four skeletons while data is loading', () => {
    stubProvider()
    const { container } = renderWithIntl(
      <AttentionRow data={null} now={Date.now()} onlineCount={0} />,
    )

    expect(container.querySelectorAll('.animate-pulse')).toHaveLength(4)
    expect(screen.queryByText('Waiting for a reply')).toBeNull()
  })

  it('renders attention tiles with links, counts and duration meta', async () => {
    stubProvider()
    const now = Date.now()
    renderWithIntl(
      <AttentionRow
        data={overview({ oldestWaitingSince: new Date(now - 45 * 60_000).toISOString() })}
        now={now}
        onlineCount={1}
      />,
    )

    const waitingLink = screen.getByRole('link', { name: /Waiting for a reply/ })
    expect(waitingLink.getAttribute('href')).toBe('/inbox?filter=waiting')
    expect(within(waitingLink).getByText('3')).toBeTruthy()
    expect(screen.getByText('Oldest 45 min · 2 over target')).toBeTruthy()

    const unassignedLink = screen.getByRole('link', { name: /Unassigned/ })
    expect(unassignedLink.getAttribute('href')).toBe('/inbox?filter=unassigned')
    expect(screen.getByText('1 teammate online')).toBeTruthy()

    const closingLink = await screen.findByRole('link', {
      name: /Reply windows closing/,
    })
    expect(closingLink.getAttribute('href')).toBe('/inbox?filter=expiring')
    expect(screen.getByText('Free replies end within 2 hours')).toBeTruthy()

    const failedTile = screen.getByRole('button', { name: /Failed messages/ })
    expect(failedTile.textContent).toContain('Last 24 hours · see why')
  })

  it('shows waiting fallbacks and pluralized online counts', () => {
    stubProvider()
    renderWithIntl(
      <AttentionRow
        data={overview({ oldestWaitingSince: null, waiting: 0 })}
        now={Date.now()}
        onlineCount={0}
      />,
    )

    expect(screen.getByText('Everyone has a reply')).toBeTruthy()
    expect(screen.getByText('No teammates online')).toBeTruthy()
  })

  it('hides the reply-windows tile when the guardrail is disabled', async () => {
    stubProvider({ enforce: false })
    renderWithIntl(<AttentionRow data={overview()} now={Date.now()} onlineCount={2} />)

    await waitFor(() =>
      expect(screen.queryByText('Reply windows closing')).toBeNull(),
    )
    expect(screen.queryByRole('link', { name: /Reply windows closing/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Failed messages/ })).toBeTruthy()
  })

  it('fails safe to enforcing the window tile when the provider lookup fails', async () => {
    stubProvider({ fail: true })
    renderWithIntl(<AttentionRow data={overview()} now={Date.now()} onlineCount={2} />)

    await waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/whatsapp/provider', {
        cache: 'no-store',
      }),
    )
    expect(screen.getByText('Reply windows closing')).toBeTruthy()
  })

  it('opens the failed messages dialog with display-safe contact labels', async () => {
    stubProvider()
    renderWithIntl(
      <AttentionRow
        data={overview({
          failed: 3,
          failedMessages: [
            {
              id: 'fm-1',
              conversationId: 'conv-1',
              contactName: '123456789012345@lid',
              contactPhone: null,
              preview: 'Your order has shipped',
              errorCode: 132000,
              errorTitle: 'Template rejected',
              at: '2027-01-02T14:05:00.000Z',
            },
            {
              id: 'fm-2',
              conversationId: 'conv-2',
              contactName: 'Ada Lovelace',
              contactPhone: '+15550001111',
              preview: null,
              errorCode: null,
              errorTitle: null,
              at: '2027-01-02T13:05:00.000Z',
            },
          ],
        })}
        now={Date.now()}
        onlineCount={0}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Failed messages/ }))

    expect(
      await screen.findByText("Messages WhatsApp didn't deliver in the last 24 hours."),
    ).toBeTruthy()
    expect(screen.getByText('Template rejected (error 132000)')).toBeTruthy()
    expect(screen.getByText("WhatsApp didn't give a reason.")).toBeTruthy()
    expect(screen.getByText('Your order has shipped')).toBeTruthy()
    expect(screen.getByText('Ada Lovelace')).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getByText('Showing the latest 2 of 3.')).toBeTruthy()
  })
})
