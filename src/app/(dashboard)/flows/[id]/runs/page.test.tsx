// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import FlowRunsPage from './page'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'flow-1' }),
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: vi.fn() },
}))

interface RunFixture {
  id: string
  status: string
  current_node_key: string | null
  started_at: string
  last_advanced_at: string
  ended_at: string | null
  end_reason: string | null
  vars: Record<string, unknown>
  reprompt_count: number
  contact: { id: string; name: string | null; phone: string } | null
}

function run(overrides: Partial<RunFixture> = {}): RunFixture {
  return {
    id: 'run-1',
    status: 'active',
    current_node_key: 'ask_name',
    started_at: '2027-01-02T10:00:00.000Z',
    last_advanced_at: '2027-01-02T10:01:00.000Z',
    ended_at: null,
    end_reason: null,
    vars: { name: 'Ada' },
    reprompt_count: 0,
    contact: { id: 'c1', name: 'Ada Lovelace', phone: '+15550001111' },
    ...overrides,
  }
}

function setup(options: {
  status?: number
  runs?: RunFixture[]
  events?: Record<string, unknown>[]
  flow?: { id: string; name: string } | null
} = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/flows/flow-1/runs') {
      const status = options.status ?? 200
      if (status === 404) return jsonResponse({ error: 'not found' }, 404)
      if (status !== 200) return jsonResponse({ error: 'boom' }, status)
      return jsonResponse({
        flow: options.flow === undefined ? { id: 'flow-1', name: 'Welcome flow' } : options.flow,
        runs: options.runs ?? [run()],
        events: options.events ?? [],
      })
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.push.mockReset()
  mocks.toastError.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
  vi.unstubAllGlobals()
})

describe('FlowRunsPage', () => {
  it('loads runs, renders statuses with safe contact labels and expands event timelines', async () => {
    setup({
      runs: [
        run(),
        run({
          id: 'run-2',
          status: 'completed',
          current_node_key: null,
          ended_at: '2027-01-02T10:05:00.000Z',
          reprompt_count: 2,
          vars: {},
          contact: { id: 'c2', name: '123456789012345@lid', phone: '+15550002222' },
        }),
        run({
          id: 'run-3',
          status: 'handed_off',
          current_node_key: null,
          contact: null,
        }),
        run({
          id: 'run-4',
          status: 'timed_out',
          current_node_key: null,
          contact: { id: 'c4', name: 'Grace Hopper', phone: '+15550004444' },
        }),
        run({
          id: 'run-5',
          status: 'paused_by_agent',
          current_node_key: null,
          contact: { id: 'c5', name: 'Linus Torvalds', phone: '+15550005555' },
        }),
        run({
          id: 'run-6',
          status: 'cancelled',
          current_node_key: null,
          contact: { id: 'c6', name: 'Margaret Hamilton', phone: '+15550006666' },
        }),
        run({
          id: 'run-7',
          status: 'failed',
          current_node_key: null,
          contact: { id: 'c7', name: 'Alan Turing', phone: '+15550007777' },
        }),
      ],
      events: [
        {
          flow_run_id: 'run-1',
          event_type: 'started',
          node_key: null,
          payload: {},
          created_at: '2027-01-02T10:00:00.000Z',
        },
        {
          flow_run_id: 'run-1',
          event_type: 'reply_received',
          node_key: 'ask_name',
          payload: { reply_id: 'yes', ignored: 'x' },
          created_at: '2027-01-02T10:01:00.000Z',
        },
      ],
    })
    renderWithIntl(<FlowRunsPage />)

    expect(await screen.findByText('Runs')).toBeTruthy()
    expect(
      screen.getByText("The 50 most recent times this flow ran. Expand a row to see the engine's per-step log."),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: /Welcome flow/ })).toBeTruthy()

    expect(screen.getByText('Ada Lovelace')).toBeTruthy()
    expect(screen.getByText('+15550002222')).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getByText('Unknown contact')).toBeTruthy()

    expect(screen.getByText('Active')).toBeTruthy()
    expect(screen.getByText('at ask_name')).toBeTruthy()
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.getByText('Handed off')).toBeTruthy()
    expect(screen.getByText('Timed out')).toBeTruthy()
    expect(screen.getByText('Paused by agent')).toBeTruthy()
    expect(screen.getByText('Cancelled')).toBeTruthy()
    expect(screen.getByText('Failed')).toBeTruthy()

    expect(screen.getByText('· 2 re-prompts')).toBeTruthy()
    expect(screen.getByText('· ran for 5 minutes')).toBeTruthy()
    expect(screen.getAllByText(/^Started /).length).toBe(7)

    const firstRun = screen.getByText('Ada Lovelace').closest('button')!
    fireEvent.click(firstRun)
    expect(await screen.findByText('reply_received')).toBeTruthy()
    expect(screen.getByText('started')).toBeTruthy()
    expect(screen.getByText('ask_name')).toBeTruthy()
    expect(screen.getByText('reply_id=yes')).toBeTruthy()
    expect(screen.getByText('Captured vars (1)')).toBeTruthy()
    expect(screen.getByText(/"name": "Ada"/)).toBeTruthy()

    fireEvent.click(firstRun)
    await waitFor(() => expect(screen.queryByText('reply_received')).toBeNull())

    fireEvent.click(screen.getByText('+15550002222').closest('button')!)
    expect(await screen.findByText('No events recorded for this run.')).toBeTruthy()
  })

  it('shows the empty state when the flow has no runs', async () => {
    setup({ runs: [], events: [] })
    renderWithIntl(<FlowRunsPage />)

    expect(
      await screen.findByText(
        'No runs yet. Trigger the flow from a personal WhatsApp number to see it appear here.',
      ),
    ).toBeTruthy()
  })

  it('navigates to the flow editor from the header link', async () => {
    setup()
    renderWithIntl(<FlowRunsPage />)
    fireEvent.click(await screen.findByRole('button', { name: /Welcome flow/ }))
    expect(mocks.push).toHaveBeenCalledWith('/flows/flow-1')
  })

  it('shows not found for a 404 response and links back to flows', async () => {
    setup({ status: 404 })
    renderWithIntl(<FlowRunsPage />)

    expect(await screen.findByText('Flow not found.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '← Back to flows' }))
    expect(mocks.push).toHaveBeenCalledWith('/flows')
  })

  it('toasts on server errors and falls back to the not-found view', async () => {
    setup({ status: 500 })
    renderWithIntl(<FlowRunsPage />)

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't load runs."),
    )
    expect(consoleErrorSpy).toHaveBeenCalled()
    expect(await screen.findByText('Flow not found.')).toBeTruthy()
  })
})
