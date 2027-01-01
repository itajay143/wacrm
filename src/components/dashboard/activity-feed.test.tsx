// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen } from '@/test/dom'
import type { ActivityItem } from '@/lib/dashboard/types'
import { ActivityFeed } from './activity-feed'

function item(overrides: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: 'a1',
    kind: 'message',
    text: 'New message from Ada',
    at: new Date().toISOString(),
    href: '/inbox?c=1',
    ...overrides,
  }
}

describe('ActivityFeed', () => {
  it('renders skeletons while loading and links to the inbox', () => {
    const { container } = renderWithIntl(<ActivityFeed items={null} loading />)

    expect(screen.getByText('Recent Activity')).toBeTruthy()
    const viewAll = screen.getByRole('link', { name: 'View all →' })
    expect(viewAll.getAttribute('href')).toBe('/inbox')
    expect(container.querySelectorAll('.animate-pulse')).toHaveLength(5)
    expect(screen.queryByText('No activity yet')).toBeNull()
  })

  it('shows the load failure state with a retry button', () => {
    const onRetry = vi.fn()
    renderWithIntl(<ActivityFeed items={null} loading={false} error onRetry={onRetry} />)

    expect(screen.getByText('Could not load activity.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalled()
  })

  it('hides the retry button when no retry handler is provided', () => {
    renderWithIntl(<ActivityFeed items={[]} loading={false} error />)

    expect(screen.getByText('Could not load activity.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shows the empty state when there is no activity', () => {
    renderWithIntl(<ActivityFeed items={[]} loading={false} />)

    expect(screen.getByText('No activity yet')).toBeTruthy()
    expect(
      screen.getByText(
        'Activity from messages, deals, broadcasts, and automations will appear here.',
      ),
    ).toBeTruthy()
  })

  it('renders activity rows with relative times and links', () => {
    const now = Date.now()
    const items: ActivityItem[] = [
      item({
        id: 'a1',
        kind: 'message',
        text: 'New message from Ada',
        at: new Date(now - 30_000).toISOString(),
        href: '/inbox?c=1',
      }),
      item({
        id: 'a2',
        kind: 'contact',
        text: 'New contact: Grace',
        at: new Date(now - 5 * 60_000).toISOString(),
      }),
      item({
        id: 'a3',
        kind: 'deal',
        text: 'Deal "Renewal" updated',
        at: new Date(now - 2 * 3600_000).toISOString(),
        href: undefined,
      }),
      item({
        id: 'a4',
        kind: 'broadcast',
        text: 'Broadcast "Promo" sent to 42 contacts',
        at: new Date(now - 3 * 86400_000).toISOString(),
      }),
      item({
        id: 'a5',
        kind: 'automation',
        text: 'Automation "Welcome" triggered for Ada',
        at: new Date(now - 40 * 86400_000).toISOString(),
      }),
    ]
    renderWithIntl(<ActivityFeed items={items} loading={false} />)

    expect(screen.getByText('New message from Ada')).toBeTruthy()
    expect(screen.getByText('30s ago')).toBeTruthy()
    expect(screen.getByText('5m ago')).toBeTruthy()
    expect(screen.getByText('2h ago')).toBeTruthy()
    expect(screen.getByText('3d ago')).toBeTruthy()
    expect(screen.getByText('New contact: Grace')).toBeTruthy()

    const firstLink = screen.getByRole('link', { name: /New message from Ada/ })
    expect(firstLink.getAttribute('href')).toBe('/inbox?c=1')
    expect(screen.getByText('Deal "Renewal" updated').closest('a')).toBeNull()
    expect(
      screen.queryByRole('link', { name: /Deal "Renewal" updated/ }),
    ).toBeNull()
    expect(screen.getByText('Showing 5 of 5')).toBeTruthy()
  })

  it('keeps showing rows when an error arrives with loaded items', () => {
    renderWithIntl(
      <ActivityFeed items={[item({ text: 'Still here' })]} loading={false} error />,
    )

    expect(screen.getByText('Still here')).toBeTruthy()
    expect(screen.queryByText('Could not load activity.')).toBeNull()
  })

  it('paginates rows and enables only useful page sizes', () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      item({ id: `a${i}`, text: `Event ${i}`, at: new Date().toISOString() }),
    )
    renderWithIntl(<ActivityFeed items={items} loading={false} />)

    expect(screen.getByText('Event 0')).toBeTruthy()
    expect(screen.queryByText('Event 5')).toBeNull()
    expect(screen.getByText('Showing 5 of 12')).toBeTruthy()

    const sizeButton = (size: number) =>
      screen.getByRole('button', { name: String(size) }) as HTMLButtonElement
    expect(sizeButton(5).disabled).toBe(false)
    expect(sizeButton(10).disabled).toBe(false)
    expect(sizeButton(20).disabled).toBe(false)
    expect(sizeButton(50).disabled).toBe(true)

    fireEvent.click(sizeButton(10))
    expect(screen.getByText('Event 9')).toBeTruthy()
    expect(screen.queryByText('Event 10')).toBeNull()
    expect(screen.getByText('Showing 10 of 12')).toBeTruthy()

    fireEvent.click(sizeButton(20))
    expect(screen.getByText('Event 11')).toBeTruthy()
    expect(screen.getByText('Showing 12 of 12')).toBeTruthy()
    expect(sizeButton(50).disabled).toBe(true)
  })

  it('marks the total with a plus when 50 items are loaded', () => {
    const items = Array.from({ length: 50 }, (_, i) =>
      item({ id: `a${i}`, text: `Event ${i}`, at: new Date().toISOString() }),
    )
    renderWithIntl(<ActivityFeed items={items} loading={false} />)

    expect(screen.getByText('Showing 5 of 50+')).toBeTruthy()
  })
})
