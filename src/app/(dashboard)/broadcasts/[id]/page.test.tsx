// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  act,
  fireEvent,
  jsonResponse,
  renderWithIntl,
  screen,
  waitFor,
  within,
} from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import type { Broadcast, BroadcastRecipient } from '@/types'
import BroadcastDetailPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'bc-1' }),
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

function broadcast(overrides: Partial<Broadcast> = {}): Broadcast {
  return {
    id: 'bc-1',
    user_id: 'user-1',
    name: 'Summer Promo',
    template_name: 'summer_promo',
    template_language: 'en_US',
    status: 'sent',
    total_recipients: 2,
    sent_count: 2,
    delivered_count: 1,
    read_count: 1,
    replied_count: 0,
    failed_count: 1,
    created_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

function recipient(overrides: Partial<BroadcastRecipient> = {}): BroadcastRecipient {
  return {
    id: 'r1',
    broadcast_id: 'bc-1',
    contact_id: 'c1',
    status: 'sent',
    sent_at: '2027-01-01T10:05:00.000Z',
    contact: {
      id: 'c1',
      name: 'Ada Lovelace',
      phone: '+15550001111',
      wa_username: null,
    },
    ...overrides,
  } as BroadcastRecipient
}

const defaultRecipients: BroadcastRecipient[] = [
  recipient(),
  recipient({
    id: 'r2',
    contact_id: 'c2',
    status: 'failed',
    error_message: 'Recipient blocked',
    sent_at: undefined,
    contact: {
      id: 'c2',
      name: '123456789012345@lid',
      phone: '',
      wa_username: 'sweta_wa',
    },
  } as Partial<BroadcastRecipient>),
]

const idleQueue = {
  queue: { queued: 0, processing: 0, sent: 0, failed: 0, cancelled: 0, total: 0 },
  pending_recipients: 0,
  done: true,
  stale: false,
}

interface SetupOptions {
  broadcast?: Broadcast
  broadcastError?: { message: string } | null
  recipients?: BroadcastRecipient[]
  queue?: typeof idleQueue | { provider: string; queue: typeof idleQueue.queue; pending_recipients: number; done: boolean; stale: boolean }
  deliveryInFlight?: boolean
  resumeResponse?: unknown
  resumeOk?: boolean
  cancelResponse?: unknown
  cancelOk?: boolean
  deleteError?: { message: string } | null
}

function setup(options: SetupOptions = {}) {
  const state = {
    broadcast: options.broadcast ?? broadcast(),
    broadcastError: options.broadcastError ?? null,
    recipients: options.recipients ?? defaultRecipients,
    queue: options.queue ?? idleQueue,
    resumeResponse: options.resumeResponse ?? { resuming: 1, remaining: 0 },
    resumeOk: options.resumeOk ?? true,
    resumeBodies: [] as unknown[],
    cancelResponse: options.cancelResponse ?? { cancelled_recipients: 1 },
    cancelOk: options.cancelOk ?? true,
    cancelReject: false,
    cancelCalls: 0,
    queueGets: 0,
  }

  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'broadcasts') {
        if (hasOp(call, 'delete')) return { error: options.deleteError ?? null }
        return { data: state.broadcast, error: state.broadcastError }
      }
      if (call.table === 'broadcast_recipients') {
        const range = findOp(call, 'range')
        if (range && (range.args[0] as number) > 0) return { data: [], error: null }
        return { data: state.recipients, error: null }
      }
      return undefined
    },
    rpc: (call) => {
      if (call.fn === 'broadcast_delivery_in_flight') {
        return { data: options.deliveryInFlight ?? false, error: null }
      }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/whatsapp/broadcast/bc-1/queue') {
        state.queueGets++
        return jsonResponse(state.queue)
      }
      if (url === '/api/whatsapp/broadcast/bc-1/cancel') {
        state.cancelCalls++
        if (state.cancelReject) throw new Error('offline')
        if (!state.cancelOk) {
          return jsonResponse({ error: 'already running' }, 409)
        }
        return jsonResponse(state.cancelResponse)
      }
      if (url === '/api/whatsapp/broadcast/bc-1/resume') {
        state.resumeBodies.push(JSON.parse(String(init?.body ?? '{}')))
        if (!state.resumeOk) {
          return jsonResponse({ error: 'already running' }, 409)
        }
        return jsonResponse(state.resumeResponse)
      }
      return jsonResponse({})
    }),
  )

  return { supabase, state }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('BroadcastDetailPage', () => {
  it('renders header, stats, funnel and recipients with display-safe contact labels', async () => {
    setup()
    renderWithIntl(<BroadcastDetailPage />)

    expect(await screen.findByText('Summer Promo')).toBeTruthy()
    expect(screen.getByText('Template: summer_promo')).toBeTruthy()
    expect(screen.getAllByText('Sent').length).toBeGreaterThan(0)
    expect(screen.getByText('Total Recipients')).toBeTruthy()
    expect(screen.getByText('Funnel')).toBeTruthy()
    expect(screen.getByText('Recipients (2)')).toBeTruthy()
    expect(screen.getByText('Ada Lovelace')).toBeTruthy()
    expect(screen.getByText('+15550001111')).toBeTruthy()
    expect(screen.getAllByText('@sweta_wa').length).toBeGreaterThan(0)
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getByText('Recipient blocked')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Cancel broadcast/ })).toBeNull()
  })

  it('shows not-found state and returns to the broadcasts list when loading fails', async () => {
    setup({ broadcastError: { message: 'row missing' } })
    renderWithIntl(<BroadcastDetailPage />)

    expect(await screen.findByText('Broadcast not found')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to Broadcasts' }))
    expect(mocks.push).toHaveBeenCalledWith('/broadcasts')
  })

  it('shows the empty recipients state and disables CSV export', async () => {
    setup({ recipients: [], broadcast: broadcast({ total_recipients: 0 }) })
    renderWithIntl(<BroadcastDetailPage />)

    expect(await screen.findByText('No recipients found.')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: 'Export CSV' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('filters recipients by status through the status dropdown', async () => {
    setup()
    renderWithIntl(<BroadcastDetailPage />)

    await screen.findByText('Ada Lovelace')
    fireEvent.click(screen.getByRole('button', { name: /All statuses/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Failed' }))

    expect(await screen.findByText('Recipients (1 of 2)')).toBeTruthy()
    expect(screen.queryByText('Ada Lovelace')).toBeNull()
    expect(screen.getAllByText('@sweta_wa').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: /Failed/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Read' }))
    expect(await screen.findByText('No recipients match this filter.')).toBeTruthy()
  })

  it('exports recipients to a CSV using display-safe contact values', async () => {
    setup()
    const blobs: Blob[] = []
    const createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob)
      return 'blob:csv'
    })
    const revokeObjectURL = vi.fn()
    const originalCreate = URL.createObjectURL
    const originalRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    const clickedAnchors: HTMLAnchorElement[] = []
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clickedAnchors.push(this)
      })

    try {
      renderWithIntl(<BroadcastDetailPage />)
      await screen.findByText('Ada Lovelace')
      fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      const csv = await blobs[0].text()
      expect(csv).toContain('"Contact","Phone","Status","Sent","Delivered","Read","Error"')
      expect(csv).toContain('"Ada Lovelace","+15550001111","sent"')
      expect(csv).toContain('"@sweta_wa","@sweta_wa","failed"')
      expect(csv).toContain('"Recipient blocked"')
      expect(csv).not.toContain('@lid')
      expect(clickedAnchors).toHaveLength(1)
      expect(clickedAnchors[0].download).toBe('broadcast-summer-promo-bc-1.csv')
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:csv')
    } finally {
      clickSpy.mockRestore()
      URL.createObjectURL = originalCreate
      URL.revokeObjectURL = originalRevoke
    }
  })

  it('shows live queue progress while the worker is sending and disables delete', async () => {
    setup({
      broadcast: broadcast({ status: 'sending' }),
      queue: {
        queue: { queued: 2, processing: 1, sent: 5, failed: 0, cancelled: 0, total: 8 },
        pending_recipients: 2,
        done: false,
        stale: false,
      },
    })
    renderWithIntl(<BroadcastDetailPage />)

    expect(await screen.findByText('Sending in the background')).toBeTruthy()
    expect(screen.getByText('3 queued — this page updates automatically.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Force resume/ })).toBeNull()
    expect(screen.queryByText('Some recipients need another attempt')).toBeNull()
    const del = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement
    expect(del.disabled).toBe(true)
    expect(del.getAttribute('title')).toBe('Cannot delete while a broadcast is actively sending')
  })

  it('force-resumes a stalled queue and reports the re-queued count', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'sending' }),
      queue: {
        queue: { queued: 2, processing: 1, sent: 5, failed: 0, cancelled: 0, total: 8 },
        pending_recipients: 2,
        done: false,
        stale: true,
      },
      resumeResponse: { queued: 2 },
    })
    renderWithIntl(<BroadcastDetailPage />)

    expect(await screen.findByText('The background sender looks offline')).toBeTruthy()
    expect(
      screen.getByText(
        '3 messages are still queued but nothing is moving. Force resume re-queues them — a message already in flight may be delivered twice.',
      ),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Force resume/ }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Re-queued 2 recipients.'),
    )
    expect(state.resumeBodies).toEqual([{ scope: 'pending', force: true }])
  })

  it('offers resume for pending and retry for failed recipients', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'sent' }),
      recipients: [
        recipient({ id: 'r1', status: 'pending' }),
        recipient({ id: 'r2', status: 'failed', contact_id: 'c2' }),
      ],
    })
    renderWithIntl(<BroadcastDetailPage />)

    expect(await screen.findByText('Some recipients need another attempt')).toBeTruthy()
    expect(
      screen.getByText('1 recipients failed. Retrying sends them again from the server.'),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Retry failed \(1\)/ }))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Sending 1 recipients in the background.',
      ),
    )
    expect(state.resumeBodies[0]).toEqual({ scope: 'failed' })

    state.resumeResponse = { resuming: 1, remaining: 2 }
    fireEvent.click(screen.getByRole('button', { name: /Resume sending \(1\)/ }))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Sending 1 recipients in the background. 2 more will need another run.',
      ),
    )
    expect(state.resumeBodies[1]).toEqual({ scope: 'pending' })
  })

  it('labels a stalled campaign and surfaces resume failures', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'sending' }),
      recipients: [recipient({ id: 'r1', status: 'pending' })],
      resumeOk: false,
    })
    renderWithIntl(<BroadcastDetailPage />)

    expect(await screen.findByText('This campaign stopped part-way')).toBeTruthy()
    expect(
      screen.getByText(
        '1 recipients were never sent — the browser tab running this campaign was closed before it finished. Resuming completes it from the server.',
      ),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Resume sending \(1\)/ }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not resume: already running'),
    )
    expect(state.resumeBodies).toEqual([{ scope: 'pending' }])
  })

  it('hides resume controls while a server-side delivery pass holds the lease', async () => {
    setup({
      broadcast: broadcast({ status: 'sent' }),
      recipients: [recipient({ id: 'r1', status: 'pending' })],
      deliveryInFlight: true,
    })
    renderWithIntl(<BroadcastDetailPage />)

    await screen.findByText('Summer Promo')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Export CSV' })).toBeTruthy(),
    )
    expect(screen.queryByText('Some recipients need another attempt')).toBeNull()
    expect(screen.queryByRole('button', { name: /Resume sending/ })).toBeNull()
  })

  it('deletes after inline confirmation and navigates back to the list', async () => {
    const { supabase } = setup()
    renderWithIntl(<BroadcastDetailPage />)

    await screen.findByText('Summer Promo')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByText('Delete this broadcast?')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Delete this broadcast?')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Broadcast deleted'))
    const deleteCall = supabase.calls.find(
      (call) => call.table === 'broadcasts' && hasOp(call, 'delete'),
    )
    expect(deleteCall).toBeTruthy()
    expect(hasOp(deleteCall!, 'eq', 'id', 'bc-1')).toBe(true)
    expect(mocks.push).toHaveBeenCalledWith('/broadcasts')
  })

  it('reports delete failures without navigating away', async () => {
    setup({ deleteError: { message: 'permission denied' } })
    renderWithIntl(<BroadcastDetailPage />)

    await screen.findByText('Summer Promo')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to delete: permission denied'),
    )
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('cancels a broadcast after inline confirmation and refreshes the page', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'sending', total_recipients: 2 }),
      recipients: [
        recipient({ id: 'r1', status: 'pending' }),
        recipient({ id: 'r2', status: 'failed', contact_id: 'c2' }),
      ],
      cancelResponse: { cancelled_recipients: 1 },
    })
    renderWithIntl(<BroadcastDetailPage />)

    const cancelButton = await screen.findByRole('button', { name: /Cancel broadcast/ })
    expect(cancelButton.getAttribute('title')).toBe(
      'Stop this broadcast and cancel pending recipients',
    )
    const getsBefore = state.queueGets
    fireEvent.click(cancelButton)

    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel broadcast' })
    expect(
      within(dialog).getByText(
        '1 pending recipient will not be messaged. This cannot be undone.',
      ),
    ).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByRole('alertdialog', { name: 'Cancel broadcast' })).toBeNull(),
    )
    expect(state.cancelCalls).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: /Cancel broadcast/ }))
    fireEvent.click(
      within(await screen.findByRole('alertdialog', { name: 'Cancel broadcast' })).getByRole(
        'button',
        { name: 'Yes, cancel' },
      ),
    )

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'Broadcast cancelled. 1 pending recipient was not sent.',
      ),
    )
    expect(state.cancelCalls).toBe(1)
    const cancelCall = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => String(url) === '/api/whatsapp/broadcast/bc-1/cancel')
    expect(cancelCall![1]?.method).toBe('POST')
    await waitFor(() => expect(state.queueGets).toBeGreaterThan(getsBefore))
    expect(
      screen.queryByRole('alertdialog', { name: 'Cancel broadcast' }),
    ).toBeNull()
  })

  it('handles already-cancelled responses and cancel failures', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'scheduled' }),
      recipients: [recipient({ id: 'r1', status: 'sent' })],
      cancelResponse: { already_cancelled: true },
    })
    renderWithIntl(<BroadcastDetailPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Cancel broadcast/ }))
    let dialog = await screen.findByRole('alertdialog', { name: 'Cancel broadcast' })
    expect(
      within(dialog).getByText(
        'This broadcast will be marked cancelled. This cannot be undone.',
      ),
    ).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, cancel' }))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'This broadcast was already cancelled.',
      ),
    )

    state.cancelOk = false
    fireEvent.click(screen.getByRole('button', { name: /Cancel broadcast/ }))
    dialog = await screen.findByRole('alertdialog', { name: 'Cancel broadcast' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, cancel' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Could not cancel: already running',
      ),
    )
    expect(screen.getByRole('alertdialog', { name: 'Cancel broadcast' })).toBeTruthy()

    state.cancelReject = true
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, cancel' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not cancel: offline'),
    )
    expect(state.cancelCalls).toBe(3)
  })

  it('renders a terminal cancelled broadcast with a notice and no cancel/resume controls', async () => {
    setup({
      broadcast: broadcast({ status: 'cancelled' }),
      recipients: [
        recipient({ id: 'r1', status: 'cancelled' }),
        recipient({ id: 'r2', status: 'sent', contact_id: 'c2' }),
      ],
      queue: {
        queue: { queued: 2, processing: 1, sent: 5, failed: 0, cancelled: 1, total: 8 },
        pending_recipients: 0,
        done: false,
        stale: false,
      },
    })
    renderWithIntl(<BroadcastDetailPage />)

    expect(
      await screen.findByText('This broadcast was cancelled. 1 recipient was not sent.'),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Cancel broadcast/ })).toBeNull()
    expect(screen.queryByText('Sending in the background')).toBeNull()
    expect(screen.queryByRole('button', { name: /Force resume/ })).toBeNull()
    expect(screen.queryByText('Some recipients need another attempt')).toBeNull()
    expect(screen.queryByRole('button', { name: /Resume sending/ })).toBeNull()
    expect((screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    expect(screen.getAllByText('Cancelled').length).toBeGreaterThanOrEqual(1)

    fireEvent.click(screen.getByRole('button', { name: /All statuses/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Cancelled' }))
    expect(await screen.findByText('Recipients (1 of 2)')).toBeTruthy()
  })
})

describe('BroadcastDetailPage polling', () => {
  const activeQueue = {
    queue: { queued: 1, processing: 1, sent: 0, failed: 0, cancelled: 0, total: 2 },
    pending_recipients: 1,
    done: false,
    stale: false,
  }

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

  beforeEach(() => {
    visibility = 'visible'
    setVisibility('visible')
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    delete (document as unknown as { visibilityState?: unknown }).visibilityState
  })

  it('polls every 3 s while sending, reflects fresh rows, and stops once the broadcast finishes', async () => {
    const { state } = setup({
      broadcast: broadcast({
        status: 'sending',
        sent_count: 0,
        delivered_count: 0,
        read_count: 0,
        failed_count: 0,
        total_recipients: 2,
      }),
      queue: activeQueue,
    })
    renderWithIntl(<BroadcastDetailPage />)
    await flush()
    await flush()
    expect(screen.getByText('Sending in the background')).toBeTruthy()
    expect(state.queueGets).toBe(1)

    await flush(2999)
    expect(state.queueGets).toBe(1)
    await flush(1)
    expect(state.queueGets).toBe(2)

    state.broadcast = broadcast({
      status: 'sent',
      sent_count: 2,
      delivered_count: 1,
      read_count: 1,
      failed_count: 0,
      total_recipients: 2,
    })
    state.queue = idleQueue
    state.recipients = [
      ...defaultRecipients,
      recipient({
        id: 'r3',
        contact_id: 'c3',
        status: 'sent',
        contact: {
          id: 'c3',
          name: 'Grace Hopper',
          phone: '+15550002222',
          wa_username: null,
        } as unknown as BroadcastRecipient['contact'],
      }),
    ]
    await flush(3000)
    expect(state.queueGets).toBe(3)
    expect(screen.queryByText('Sending in the background')).toBeNull()
    expect(screen.getByText('Grace Hopper')).toBeTruthy()
    expect(screen.getByText('Recipients (3)')).toBeTruthy()

    // Once nothing is sending or queued the poll stops for good.
    await flush(30000)
    expect(state.queueGets).toBe(3)
  })

  it('never overlaps polls: a slow response delays the next poll instead of stacking', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'sending' }),
      queue: activeQueue,
    })
    const baseFetch = globalThis.fetch as typeof fetch
    let releaseSlowQueue: (() => void) | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/whatsapp/broadcast/bc-1/queue' && state.queueGets >= 1) {
          state.queueGets++
          await new Promise<void>((resolve) => {
            releaseSlowQueue = resolve
          })
          return jsonResponse(state.queue)
        }
        return baseFetch(input, init)
      }),
    )

    renderWithIntl(<BroadcastDetailPage />)
    await flush()
    await flush()
    expect(state.queueGets).toBe(1)

    await flush(3000)
    expect(state.queueGets).toBe(2)
    expect(releaseSlowQueue).not.toBeNull()

    // The slow poll is still in flight: no matter how much time passes, no
    // second poll may start on top of it.
    await flush(30000)
    expect(state.queueGets).toBe(2)

    releaseSlowQueue!()
    await flush()
    await flush()
    // The next poll is scheduled 3 s after the slow one settled.
    await flush(2999)
    expect(state.queueGets).toBe(2)
    await flush(1)
    expect(state.queueGets).toBe(3)
  })

  it('pauses polling while the tab is hidden and refreshes immediately when it becomes visible', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'sending' }),
      queue: activeQueue,
    })
    renderWithIntl(<BroadcastDetailPage />)
    await flush()
    await flush()
    expect(state.queueGets).toBe(1)

    await flush(3000)
    expect(state.queueGets).toBe(2)

    setVisibility('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush(15000)
    expect(state.queueGets).toBe(2)

    setVisibility('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    await flush()
    expect(state.queueGets).toBe(3)

    await flush(3000)
    expect(state.queueGets).toBe(4)
  })

  it('backs off exponentially on failing polls, keeps the loaded page, and recovers on success', async () => {
    const { supabase, state } = setup({
      broadcast: broadcast({ status: 'sending' }),
      queue: activeQueue,
    })
    renderWithIntl(<BroadcastDetailPage />)
    await flush()
    await flush()
    expect(screen.getByText('Summer Promo')).toBeTruthy()
    const bcQueries = () =>
      supabase.calls.filter(
        (call) => call.table === 'broadcasts' && call.ops.some((op) => op.method === 'select'),
      ).length
    expect(bcQueries()).toBe(1)

    state.broadcastError = { message: 'network down' }
    await flush(3000) // failure 1 -> next in 6 s
    expect(bcQueries()).toBe(2)
    // The transient failure must not replace the loaded broadcast with the
    // error screen.
    expect(screen.getByText('Summer Promo')).toBeTruthy()
    expect(screen.queryByText('Broadcast not found')).toBeNull()

    await flush(5999)
    expect(bcQueries()).toBe(2)
    await flush(1) // failure 2 -> 12 s
    expect(bcQueries()).toBe(3)

    await flush(11999)
    expect(bcQueries()).toBe(3)
    await flush(1) // failure 3 -> 24 s
    expect(bcQueries()).toBe(4)

    await flush(23999)
    expect(bcQueries()).toBe(4)
    await flush(1) // failure 4 -> capped at 30 s
    expect(bcQueries()).toBe(5)

    await flush(29999)
    expect(bcQueries()).toBe(5)
    await flush(1) // failure 5 -> 30 s
    expect(bcQueries()).toBe(6)

    state.broadcastError = null
    await flush(30000) // success resets the cadence to 3 s
    expect(bcQueries()).toBe(7)
    expect(state.queueGets).toBe(2)

    await flush(3000)
    expect(bcQueries()).toBe(8)
  })

  it('clears the poll timer and visibility listener on unmount', async () => {
    const { state } = setup({
      broadcast: broadcast({ status: 'sending' }),
      queue: activeQueue,
    })
    const view = renderWithIntl(<BroadcastDetailPage />)
    await flush()
    await flush()
    expect(state.queueGets).toBe(1)

    view.unmount()
    await flush(30000)
    expect(state.queueGets).toBe(1)

    setVisibility('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    expect(state.queueGets).toBe(1)
  })
})
