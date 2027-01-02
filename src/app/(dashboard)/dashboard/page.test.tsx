// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, renderWithIntl, screen } from '@/test/dom'
import type { DashboardOverview } from '@/lib/dashboard/overview'
import type { ActivityItem } from '@/lib/dashboard/types'
import DashboardPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(() => ({})),
  replace: vi.fn(),
  searchParams: 'range=7',
  loadOverview: vi.fn(),
  loadActivity: vi.fn(),
  realtimeOptions: null as null | Record<string, unknown>,
  defaultCurrency: 'USD',
  profile: { full_name: 'Ada Lovelace' } as { full_name: string | null } | null,
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.searchParams),
}))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({
    defaultCurrency: mocks.defaultCurrency,
    profile: mocks.profile,
  }),
}))
vi.mock('@/lib/dashboard/queries', () => ({
  loadActivity: (...args: unknown[]) => mocks.loadActivity(...args),
}))
vi.mock('@/lib/dashboard/overview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/dashboard/overview')>()
  return {
    ...actual,
    loadOverview: (...args: unknown[]) => mocks.loadOverview(...args),
  }
})
vi.mock('@/hooks/use-realtime', () => ({
  useRealtime: (options: Record<string, unknown>) => {
    mocks.realtimeOptions = options
    return { isConnected: true }
  },
}))

vi.mock('@/components/dashboard/overview-header', () => ({
  OverviewHeader: ({
    data,
    range,
    name,
    onRangeChange,
  }: {
    data: DashboardOverview | null
    range: number
    name: string | null
    onRangeChange: (range: 30) => void
  }) => (
    <div>
      <p>
        header data={data ? data.days : 'none'} range={range} name={name ?? 'none'}
      </p>
      <button type="button" onClick={() => onRangeChange(30)}>
        change-range
      </button>
    </div>
  ),
}))
vi.mock('@/components/dashboard/setup-checklist', () => ({
  SetupChecklist: () => <div>setup-checklist</div>,
}))
vi.mock('@/components/dashboard/attention-row', () => ({
  AttentionRow: ({
    data,
    onlineCount,
  }: {
    data: DashboardOverview | null
    onlineCount: number
  }) => (
    <div>
      attention data={data ? 'yes' : 'none'} online={onlineCount}
    </div>
  ),
}))
vi.mock('@/components/dashboard/kpi-row', () => ({
  KpiRow: ({ data, currency }: { data: unknown; currency: string }) => (
    <div>
      kpi data={data ? 'yes' : 'none'} currency={currency}
    </div>
  ),
}))
vi.mock('@/components/dashboard/message-volume-card', () => ({
  MessageVolumeCard: () => <div>volume-card</div>,
}))
vi.mock('@/components/dashboard/reply-queue-card', () => ({
  ReplyQueueCard: () => <div>queue-card</div>,
}))
vi.mock('@/components/dashboard/pipeline-card', () => ({
  PipelineCard: ({ currency }: { currency: string }) => (
    <div>pipeline-card currency={currency}</div>
  ),
}))
vi.mock('@/components/dashboard/team-card', () => ({
  TeamCard: () => <div>team-card</div>,
}))
vi.mock('@/components/dashboard/campaigns-card', () => ({
  CampaignsCard: () => <div>campaigns-card</div>,
}))
vi.mock('@/components/dashboard/activity-feed', () => ({
  ActivityFeed: ({
    items,
    loading,
    error,
    onRetry,
  }: {
    items: ActivityItem[] | null
    loading: boolean
    error?: boolean
    onRetry?: () => void
  }) => (
    <div>
      <p>
        activity items={items ? items.length : 'none'} loading={String(loading)} error=
        {String(Boolean(error))}
      </p>
      <button type="button" onClick={onRetry}>
        retry-activity
      </button>
    </div>
  ),
}))

function overview(overrides: Partial<DashboardOverview> = {}): DashboardOverview {
  const now = new Date().toISOString()
  return {
    generatedAt: now,
    timeZone: 'UTC',
    days: 7,
    unit: 'day',
    periodStart: now,
    previousStart: now,
    previousEnd: now,
    replyTargetMinutes: 10,
    attention: {
      waiting: 0,
      oldestWaitingSince: null,
      waitingOverTarget: 0,
      unassigned: 0,
      windowsClosing: 0,
      failed: 0,
      failedMessages: [],
      queue: [],
    },
    replies: {
      medianHuman: null,
      medianHumanPrevious: null,
      team: [
        {
          userId: 'u1',
          name: 'Grace',
          avatarUrl: null,
          role: 'agent',
          presence: 'online',
          lastSeenAt: now,
          open: 1,
          replies: 3,
          medianMinutes: 5,
        },
        {
          userId: 'u2',
          name: 'Offline',
          avatarUrl: null,
          role: 'agent',
          presence: null,
          lastSeenAt: null,
          open: 0,
          replies: 0,
          medianMinutes: null,
        },
      ],
      ai: { replies: 0, medianMinutes: null },
    },
    volume: { series: [], hourly: [] },
    kpis: {
      newConversations: 0,
      newConversationsPrevious: 0,
      resolved: 0,
      resolvedPrevious: 0,
      dealsWon: 0,
      dealsWonPrevious: 0,
      dealsWonValue: 0,
      broadcastDelivered: 0,
      broadcastRead: 0,
      broadcastDeliveredPrevious: 0,
      broadcastReadPrevious: 0,
    },
    pipeline: { pipelines: [], stages: [], stats: [] },
    campaigns: {
      latestBroadcast: null,
      automationRuns: 0,
      automationFailed: 0,
      flowFailed: 0,
      topFailingFlow: null,
      templatesApproved: 0,
      templatesRejected: 0,
    },
    setup: {
      whatsappConnected: true,
      hasContacts: true,
      hasApprovedTemplate: true,
      memberCount: 2,
      hasConversations: true,
    },
    ...overrides,
  }
}

const activityItems: ActivityItem[] = [
  { id: 'a1', kind: 'message', text: 'New message', at: new Date().toISOString() },
  { id: 'a2', kind: 'contact', text: 'New contact', at: new Date().toISOString() },
]

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.replace.mockReset()
  mocks.searchParams = 'range=7'
  mocks.loadOverview.mockReset()
  mocks.loadActivity.mockReset()
  mocks.realtimeOptions = null
  mocks.defaultCurrency = 'USD'
  mocks.profile = { full_name: 'Ada Lovelace' }
  mocks.loadOverview.mockResolvedValue(overview())
  mocks.loadActivity.mockResolvedValue(activityItems)
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  consoleErrorSpy.mockRestore()
  vi.unstubAllGlobals()
})

describe('DashboardPage', () => {
  it('loads the overview and activity, passing derived props to the widgets', async () => {
    renderWithIntl(<DashboardPage />)

    expect(await screen.findByText('header data=7 range=7 name=Ada Lovelace')).toBeTruthy()
    expect(mocks.loadOverview).toHaveBeenCalledWith(
      expect.anything(),
      7,
      expect.any(String),
    )
    expect(mocks.loadActivity).toHaveBeenCalledWith(expect.anything(), 50)
    expect(await screen.findByText('attention data=yes online=1')).toBeTruthy()
    expect(screen.getByText('kpi data=yes currency=USD')).toBeTruthy()
    expect(screen.getByText('pipeline-card currency=USD')).toBeTruthy()
    expect(await screen.findByText('volume-card')).toBeTruthy()
    expect(screen.getByText('queue-card')).toBeTruthy()
    expect(screen.getByText('team-card')).toBeTruthy()
    expect(screen.getByText('campaigns-card')).toBeTruthy()
    expect(screen.getByText('activity items=2 loading=false error=false')).toBeTruthy()
    expect(screen.queryByText('setup-checklist')).toBeNull()
    expect(mocks.realtimeOptions).toMatchObject({
      channelName: 'dashboard-overview',
      onMessageEvent: expect.any(Function),
      onConversationEvent: expect.any(Function),
    })
  })

  it('shows the setup checklist instead of the dashboard widgets during onboarding', async () => {
    mocks.loadOverview.mockResolvedValue(
      overview({
        setup: {
          whatsappConnected: false,
          hasContacts: false,
          hasApprovedTemplate: false,
          memberCount: 1,
          hasConversations: false,
        },
      }),
    )
    renderWithIntl(<DashboardPage />)

    expect(await screen.findByText('setup-checklist')).toBeTruthy()
    expect(screen.queryByText(/attention data/)).toBeNull()
    expect(screen.queryByText('activity items=')).toBeNull()
  })

  it('hides overview widgets when the loaded overview is for a different range', async () => {
    mocks.searchParams = 'range=30'
    mocks.loadOverview.mockResolvedValue(overview({ days: 7 }))
    renderWithIntl(<DashboardPage />)

    expect(
      await screen.findByText('header data=none range=30 name=Ada Lovelace'),
    ).toBeTruthy()
    expect(screen.getByText('attention data=none online=1')).toBeTruthy()
    expect(screen.getByText('kpi data=none currency=USD')).toBeTruthy()
  })

  it('shows the overview error state and retries on demand', async () => {
    mocks.loadOverview
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(overview())
    renderWithIntl(<DashboardPage />)

    expect(await screen.findByText("Couldn't load the dashboard.")).toBeTruthy()
    expect(consoleErrorSpy).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('header data=7 range=7 name=Ada Lovelace')).toBeTruthy()
    expect(mocks.loadOverview).toHaveBeenCalledTimes(2)
  })

  it('passes activity errors to the feed and retries loading activity', async () => {
    mocks.loadActivity
      .mockRejectedValueOnce(new Error('activity down'))
      .mockResolvedValueOnce(activityItems)
    renderWithIntl(<DashboardPage />)

    expect(
      await screen.findByText('activity items=0 loading=false error=true'),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'retry-activity' }))
    expect(
      await screen.findByText('activity items=2 loading=false error=false'),
    ).toBeTruthy()
    expect(mocks.loadActivity).toHaveBeenCalledTimes(2)
  })

  it('updates the range query parameter when the header range changes', async () => {
    mocks.searchParams = 'range=7&foo=bar'
    renderWithIntl(<DashboardPage />)
    await screen.findByText('header data=7 range=7 name=Ada Lovelace')

    fireEvent.click(screen.getByRole('button', { name: 'change-range' }))
    expect(mocks.replace).toHaveBeenCalledWith('/dashboard?range=30&foo=bar', {
      scroll: false,
    })
  })

  it('refreshes overview and activity on realtime events (debounced) and on the poll tick', async () => {
    vi.useFakeTimers()
    mocks.loadOverview.mockResolvedValue(overview())
    mocks.loadActivity.mockResolvedValue(activityItems)

    await act(async () => {
      renderWithIntl(<DashboardPage />)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.loadOverview).toHaveBeenCalledTimes(1)
    expect(mocks.loadActivity).toHaveBeenCalledTimes(1)

    const onMessageEvent = mocks.realtimeOptions?.onMessageEvent as () => void
    act(() => {
      onMessageEvent()
      onMessageEvent()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(mocks.loadOverview).toHaveBeenCalledTimes(2)
    expect(mocks.loadActivity).toHaveBeenCalledTimes(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(mocks.loadOverview).toHaveBeenCalledTimes(3)
    expect(mocks.loadActivity).toHaveBeenCalledTimes(3)
  })

  it('skips the poll tick while the tab is hidden and resumes when it becomes visible', async () => {
    vi.useFakeTimers()
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    try {
      await act(async () => {
        renderWithIntl(<DashboardPage />)
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(mocks.loadOverview).toHaveBeenCalledTimes(1)
      expect(mocks.loadActivity).toHaveBeenCalledTimes(1)

      visibility = 'hidden'
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(mocks.loadOverview).toHaveBeenCalledTimes(1)
      expect(mocks.loadActivity).toHaveBeenCalledTimes(1)

      visibility = 'visible'
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(mocks.loadOverview).toHaveBeenCalledTimes(2)
      expect(mocks.loadActivity).toHaveBeenCalledTimes(2)
    } finally {
      delete (document as unknown as { visibilityState?: unknown }).visibilityState
    }
  })

  it('clears the poll interval and the pending realtime debounce on unmount', async () => {
    vi.useFakeTimers()
    let view: ReturnType<typeof renderWithIntl> | null = null
    await act(async () => {
      view = renderWithIntl(<DashboardPage />)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.loadOverview).toHaveBeenCalledTimes(1)
    const onMessageEvent = mocks.realtimeOptions?.onMessageEvent as () => void
    act(() => {
      onMessageEvent()
    })
    view!.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    expect(mocks.loadOverview).toHaveBeenCalledTimes(1)
    expect(mocks.loadActivity).toHaveBeenCalledTimes(1)
  })

  it('drops a stale overview response that resolves after a newer refresh', async () => {
    vi.useFakeTimers()
    let resolveFirst!: (value: DashboardOverview) => void
    let resolveSecond!: (value: DashboardOverview) => void
    mocks.loadOverview
      .mockImplementationOnce(() => new Promise<DashboardOverview>((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise<DashboardOverview>((resolve) => { resolveSecond = resolve }))
    const base = overview()
    const makeOverview = (online: number) =>
      overview({
        replies: {
          ...base.replies,
          team: base.replies.team.map((member, index) =>
            index < online
              ? { ...member, presence: 'online' as const, lastSeenAt: new Date().toISOString() }
              : { ...member, presence: null, lastSeenAt: null },
          ),
        },
      })

    await act(async () => {
      renderWithIntl(<DashboardPage />)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.loadOverview).toHaveBeenCalledTimes(1)

    const onMessageEvent = mocks.realtimeOptions?.onMessageEvent as () => void
    act(() => {
      onMessageEvent()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(mocks.loadOverview).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveSecond(makeOverview(1))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText('attention data=yes online=1')).toBeTruthy()

    // The older request resolving late must not flip the UI back.
    await act(async () => {
      resolveFirst(makeOverview(2))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText('attention data=yes online=1')).toBeTruthy()
  })

  it('drops a stale activity response that resolves after a newer refresh', async () => {
    vi.useFakeTimers()
    let resolveFirst!: (value: ActivityItem[]) => void
    let resolveSecond!: (value: ActivityItem[]) => void
    mocks.loadActivity
      .mockImplementationOnce(() => new Promise<ActivityItem[]>((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise<ActivityItem[]>((resolve) => { resolveSecond = resolve }))

    await act(async () => {
      renderWithIntl(<DashboardPage />)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.loadActivity).toHaveBeenCalledTimes(1)

    const onMessageEvent = mocks.realtimeOptions?.onMessageEvent as () => void
    act(() => {
      onMessageEvent()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(mocks.loadActivity).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveSecond(activityItems)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText('activity items=2 loading=false error=false')).toBeTruthy()

    await act(async () => {
      resolveFirst([activityItems[0]])
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText('activity items=2 loading=false error=false')).toBeTruthy()
  })
})
