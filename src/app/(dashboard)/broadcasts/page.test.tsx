// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, hasOp, type QueryCall } from '@/test/supabase-mock'
import type { Broadcast } from '@/types'
import BroadcastsPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acct-1' }) }))

function broadcast(overrides: Partial<Broadcast> = {}): Broadcast {
  return {
    id: 'bc-1',
    user_id: 'user-1',
    account_id: 'acct-1',
    name: 'Spring launch',
    template_name: 'promo_v1',
    template_language: 'en',
    status: 'sent',
    total_recipients: 4,
    sent_count: 4,
    delivered_count: 3,
    read_count: 2,
    replied_count: 0,
    failed_count: 0,
    scheduled_at: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as Broadcast
}

function setup(options: { rows?: Broadcast[]; error?: { message: string } | null } = {}) {
  const state = {
    rows: options.rows ?? [broadcast()],
    error: options.error ?? null,
  }
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'broadcasts') {
        return { data: state.rows, error: state.error }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return { supabase, state }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('BroadcastsPage', () => {
  it('loads broadcasts and renders name, template, recipients, status and rates', async () => {
    const { supabase } = setup({
      rows: [
        broadcast(),
        broadcast({
          id: 'bc-2',
          name: 'Draft campaign',
          template_name: 'draft_v1',
          status: 'draft',
          total_recipients: 0,
          delivered_count: 0,
          read_count: 0,
        }),
      ],
    })
    renderWithIntl(<BroadcastsPage />)

    expect(await screen.findByText('Spring launch')).toBeTruthy()
    expect(screen.getByText('promo_v1')).toBeTruthy()
    expect(screen.getByText('Sent')).toBeTruthy()
    // 3/4 delivered = 75%, 2/4 read = 50%.
    expect(screen.getByText('75%')).toBeTruthy()
    expect(screen.getByText('50%')).toBeTruthy()
    expect(screen.getByText('Draft')).toBeTruthy()
    // Zero recipients never divides by zero.
    expect(screen.getAllByText('0%')).toHaveLength(2)
    // Explicit account filter keeps the list query sargable under RLS.
    expect(
      supabase.calls.some(
        (call) => call.table === 'broadcasts' && hasOp(call, 'eq', 'account_id', 'acct-1'),
      ),
    ).toBe(true)
  })

  it('navigates to a broadcast detail when its row is clicked', async () => {
    setup()
    renderWithIntl(<BroadcastsPage />)

    fireEvent.click(await screen.findByText('Spring launch'))
    expect(mocks.push).toHaveBeenCalledWith('/broadcasts/bc-1')
  })

  it('shows the empty state with a create action', async () => {
    setup({ rows: [] })
    renderWithIntl(<BroadcastsPage />)

    expect(await screen.findByText('No broadcasts yet')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: /New Broadcast/ })[0])
    expect(mocks.push).toHaveBeenCalledWith('/broadcasts/new')
  })

  it('shows the in-progress bar only while a broadcast is sending', async () => {
    const { state } = setup({ rows: [broadcast({ status: 'sending' })] })
    const view = renderWithIntl(<BroadcastsPage />)

    expect(await screen.findByRole('progressbar', { name: 'Broadcast in progress' })).toBeTruthy()
    expect(screen.getByText('Sending')).toBeTruthy()

    view.unmount()
    state.rows = [broadcast({ status: 'sent' })]
    renderWithIntl(<BroadcastsPage />)
    expect(await screen.findByText('Sent')).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('shows the error state with a retry control when loading fails', async () => {
    setup({ error: { message: 'permission denied' } })
    renderWithIntl(<BroadcastsPage />)

    expect(await screen.findByText('Failed to load broadcasts')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('surfaces a thrown load error through the same error state', async () => {
    const supabase = createSupabaseMock({
      resolve: () => {
        throw new Error('network down')
      },
    })
    mocks.createClient.mockReturnValue(supabase.client)
    renderWithIntl(<BroadcastsPage />)

    await waitFor(() => expect(screen.getByText('network down')).toBeTruthy())
  })
})

describe('BroadcastsPage polling', () => {
  let visibility: DocumentVisibilityState = 'visible'

  function setVisibility(next: DocumentVisibilityState) {
    visibility = next
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
  }

  async function flush(ms = 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  function queryCount(supabase: ReturnType<typeof setup>['supabase']) {
    return supabase.calls.filter((call) => call.table === 'broadcasts').length
  }

  beforeEach(() => {
    visibility = 'visible'
    setVisibility('visible')
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    delete (document as unknown as { visibilityState?: unknown }).visibilityState
  })

  it('polls every 5 s while a broadcast is sending and stops once nothing is sending', async () => {
    const { supabase, state } = setup({ rows: [broadcast({ status: 'sending' })] })
    renderWithIntl(<BroadcastsPage />)
    await flush()
    await flush()
    expect(screen.getByRole('progressbar', { name: 'Broadcast in progress' })).toBeTruthy()
    expect(queryCount(supabase)).toBe(1)

    await flush(4999)
    expect(queryCount(supabase)).toBe(1)
    await flush(1)
    expect(queryCount(supabase)).toBe(2)

    state.rows = [broadcast({ status: 'sent' })]
    await flush(5000)
    expect(queryCount(supabase)).toBe(3)
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByText('Sent')).toBeTruthy()

    await flush(30000)
    expect(queryCount(supabase)).toBe(3)
  })

  it('does not poll at all when nothing is sending', async () => {
    const { supabase } = setup({ rows: [broadcast({ status: 'sent' })] })
    renderWithIntl(<BroadcastsPage />)
    await flush()
    await flush()
    expect(queryCount(supabase)).toBe(1)

    await flush(60000)
    expect(queryCount(supabase)).toBe(1)
  })

  it('pauses polling while the tab is hidden and refreshes immediately when visible again', async () => {
    const { supabase } = setup({ rows: [broadcast({ status: 'sending' })] })
    renderWithIntl(<BroadcastsPage />)
    await flush()
    await flush()
    expect(queryCount(supabase)).toBe(1)

    await flush(5000)
    expect(queryCount(supabase)).toBe(2)

    setVisibility('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush(30000)
    expect(queryCount(supabase)).toBe(2)

    setVisibility('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    await flush()
    expect(queryCount(supabase)).toBe(3)

    await flush(5000)
    expect(queryCount(supabase)).toBe(4)
  })

  it('never overlaps polls: a slow response delays the next poll instead of stacking', async () => {
    const { supabase } = setup({ rows: [broadcast({ status: 'sending' })] })
    const client = supabase.client as unknown as { from: (table: string) => unknown }
    const originalFrom = client.from
    let calls = 0
    let releaseSlow: (() => void) | null = null
    client.from = (table: string) => {
      calls++
      if (calls === 2) {
        const chain: Record<string, unknown> = {}
        chain.select = () => chain
        chain.eq = () => chain
        chain.order = () => chain
        chain.then = (onFulfilled: (value: unknown) => unknown) =>
          new Promise<void>((resolve) => {
            releaseSlow = resolve
          })
            .then(() => ({ data: [broadcast({ status: 'sending' })], error: null }))
            .then(onFulfilled)
        return chain
      }
      return originalFrom(table)
    }

    renderWithIntl(<BroadcastsPage />)
    await flush()
    await flush()
    expect(calls).toBe(1)

    await flush(5000)
    expect(calls).toBe(2)
    expect(releaseSlow).not.toBeNull()

    // Still in flight — no second poll may start on top of it.
    await flush(60000)
    expect(calls).toBe(2)

    releaseSlow!()
    await flush()
    await flush()
    await flush(4999)
    expect(calls).toBe(2)
    await flush(1)
    expect(calls).toBe(3)
  })

  it('backs off exponentially on failing polls, keeps the loaded table, and recovers on success', async () => {
    const { supabase, state } = setup({ rows: [broadcast({ status: 'sending' })] })
    renderWithIntl(<BroadcastsPage />)
    await flush()
    await flush()
    expect(screen.getByText('Spring launch')).toBeTruthy()
    expect(queryCount(supabase)).toBe(1)

    state.error = { message: 'network down' }
    await flush(5000) // failure 1 -> 10 s
    expect(queryCount(supabase)).toBe(2)
    // A failed background refresh keeps the loaded table on screen.
    expect(screen.getByText('Spring launch')).toBeTruthy()
    expect(screen.queryByText('Failed to load broadcasts')).toBeNull()

    await flush(9999)
    expect(queryCount(supabase)).toBe(2)
    await flush(1) // failure 2 -> 20 s
    expect(queryCount(supabase)).toBe(3)

    await flush(19999)
    expect(queryCount(supabase)).toBe(3)
    await flush(1) // failure 3 -> capped at 30 s
    expect(queryCount(supabase)).toBe(4)

    await flush(29999)
    expect(queryCount(supabase)).toBe(4)
    await flush(1) // failure 4 -> 30 s
    expect(queryCount(supabase)).toBe(5)

    state.error = null
    await flush(30000) // success resets the cadence to 5 s
    expect(queryCount(supabase)).toBe(6)

    await flush(5000)
    expect(queryCount(supabase)).toBe(7)

    state.rows = [broadcast({ status: 'sent' })]
    await flush(5000)
    expect(queryCount(supabase)).toBe(8)
    expect(screen.queryByRole('progressbar')).toBeNull()
    await flush(30000)
    expect(queryCount(supabase)).toBe(8)
  })

  it('clears the poll timer and visibility listener on unmount', async () => {
    const { supabase } = setup({ rows: [broadcast({ status: 'sending' })] })
    const view = renderWithIntl(<BroadcastsPage />)
    await flush()
    await flush()
    expect(queryCount(supabase)).toBe(1)

    view.unmount()
    await flush(30000)
    expect(queryCount(supabase)).toBe(1)

    setVisibility('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    expect(queryCount(supabase)).toBe(1)
  })
})
