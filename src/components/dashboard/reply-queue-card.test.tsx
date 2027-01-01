// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import type { DashboardOverview, QueueItem } from '@/lib/dashboard/overview'
import { ReplyQueueCard } from './reply-queue-card'

function queueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    conversationId: 'conv-1',
    contactName: 'Ada Lovelace',
    contactPhone: '+15550001111',
    avatarUrl: null,
    preview: 'Can you help with my order?',
    waitingSince: new Date(Date.now() - 45 * 60_000).toISOString(),
    windowClosesAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    assignedAgentId: null,
    handedOff: false,
    ...overrides,
  }
}

function overview(queue: QueueItem[]): DashboardOverview {
  return {
    replyTargetMinutes: 10,
    replies: {
      team: [{ userId: 'u1', name: 'Ada Agent' }],
    },
    attention: { queue },
  } as unknown as DashboardOverview
}

function stubProvider(enforce = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/whatsapp/provider') {
        return jsonResponse({
          provider: 'baileys',
          local_templates: true,
          enforce_24h_window: enforce,
        })
      }
      return jsonResponse({})
    }),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ReplyQueueCard', () => {
  it('renders header and skeletons while loading', () => {
    stubProvider()
    const { container } = renderWithIntl(<ReplyQueueCard data={null} now={Date.now()} />)

    expect(screen.getByText('Reply queue')).toBeTruthy()
    expect(screen.getByText('Longest wait first')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open inbox' }).getAttribute('href')).toBe(
      '/inbox?filter=waiting',
    )
    expect(container.querySelectorAll('.animate-pulse')).toHaveLength(5)
  })

  it('shows the caught-up empty state when nobody is waiting', () => {
    stubProvider()
    renderWithIntl(<ReplyQueueCard data={overview([])} now={Date.now()} />)

    expect(screen.getByText("You're all caught up")).toBeTruthy()
    expect(screen.getByText('No customer is waiting for a reply.')).toBeTruthy()
  })

  it('renders queue rows with wait time, assignee, preview and safe contact names', async () => {
    stubProvider()
    const now = Date.now()
    renderWithIntl(
      <ReplyQueueCard
        data={overview([
          queueItem({
            conversationId: 'conv-1',
            waitingSince: new Date(now - 45 * 60_000).toISOString(),
            assignedAgentId: 'u1',
            windowClosesAt: new Date(now + 10 * 60_000).toISOString(),
          }),
          queueItem({
            conversationId: 'conv-2',
            contactName: '123456789012345@lid',
            contactPhone: '+15550002222',
            preview: null,
            waitingSince: new Date(now - 5 * 60_000).toISOString(),
            assignedAgentId: 'unknown-agent',
            windowClosesAt: new Date(now + 5 * 60_000).toISOString(),
          }),
          queueItem({
            conversationId: 'conv-3',
            contactName: null,
            contactPhone: null,
            preview: 'Need pricing',
            waitingSince: new Date(now - 20 * 60_000).toISOString(),
            windowClosesAt: new Date(now + 5 * 3600_000).toISOString(),
            handedOff: true,
          }),
        ])}
        now={now}
      />,
    )

    const first = screen.getByRole('link', { name: /Ada Lovelace/ })
    expect(first.getAttribute('href')).toBe('/inbox?c=conv-1')
    expect(screen.getByText('Can you help with my order?')).toBeTruthy()
    expect(screen.getByText('45 min')).toBeTruthy()
    expect(screen.getByText('Ada Agent')).toBeTruthy()

    const second = screen.getByRole('link', { name: /\+15550002222/ })
    expect(second.getAttribute('href')).toBe('/inbox?c=conv-2')
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getByText('No preview')).toBeTruthy()
    expect(screen.getByText('5 min')).toBeTruthy()
    expect(screen.getByText('Assigned')).toBeTruthy()

    const third = screen.getByRole('link', { name: /Unknown contact/ })
    expect(third.getAttribute('href')).toBe('/inbox?c=conv-3')
    expect(screen.getByText('Need pricing')).toBeTruthy()
    expect(screen.getByText('Unassigned')).toBeTruthy()
    expect(await screen.findByText('Handed over by AI')).toBeTruthy()
  })

  it('shows the window-left badge only when enforced and closing soon', async () => {
    stubProvider(true)
    const now = Date.now()
    renderWithIntl(
      <ReplyQueueCard
        data={overview([
          queueItem({
            conversationId: 'conv-1',
            windowClosesAt: new Date(now + 60 * 60_000).toISOString(),
            handedOff: false,
          }),
          queueItem({
            conversationId: 'conv-2',
            windowClosesAt: new Date(now + 5 * 60 * 60_000).toISOString(),
            handedOff: true,
          }),
          queueItem({
            conversationId: 'conv-3',
            windowClosesAt: new Date(now - 60_000).toISOString(),
            handedOff: true,
          }),
        ])}
        now={now}
      />,
    )

    expect(await screen.findByText('1 h left to reply for free')).toBeTruthy()
    expect(screen.getAllByText(/left to reply for free/)).toHaveLength(1)
    expect(screen.getAllByText('Handed over by AI')).toHaveLength(2)
  })

  it('hides the window-left badge when the guardrail is disabled', async () => {
    stubProvider(false)
    const now = Date.now()
    renderWithIntl(
      <ReplyQueueCard
        data={overview([
          queueItem({
            conversationId: 'conv-1',
            windowClosesAt: new Date(now + 60 * 60_000).toISOString(),
            handedOff: true,
          }),
        ])}
        now={now}
      />,
    )

    expect(await screen.findByText('Handed over by AI')).toBeTruthy()
    await waitFor(() =>
      expect(screen.queryByText(/left to reply for free/)).toBeNull(),
    )
  })
})
