// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, type QueryCall } from '@/test/supabase-mock'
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
    setup({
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
