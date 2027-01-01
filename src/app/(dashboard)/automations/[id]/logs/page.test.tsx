// @vitest-environment jsdom
import { Suspense } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, type QueryCall } from '@/test/supabase-mock'
import type { Automation, AutomationLog } from '@/types'
import AutomationLogsPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))

function log(overrides: Partial<AutomationLog> = {}): AutomationLog {
  return {
    id: 'log-1',
    automation_id: 'auto-1',
    user_id: 'user-1',
    contact_id: 'c1',
    trigger_event: 'keyword_match',
    steps_executed: [
      { step_id: 's1', step_type: 'send_message', status: 'success', detail: 'sent' },
      { step_id: 's2', step_type: 'wait', status: 'failed', detail: 'timeout' },
    ],
    status: 'success',
    error_message: null,
    created_at: new Date().toISOString(),
    contact: {
      id: 'c1',
      name: '123456789012345@lid',
      phone: '+15550001111',
    } as AutomationLog['contact'],
    ...overrides,
  }
}

function setup(options: {
  automation?: Automation | null
  logs?: AutomationLog[]
  error?: { message: string } | null
} = {}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (options.error) return { data: null, error: options.error }
      if (call.table === 'automations') {
        return {
          data:
            options.automation === undefined
              ? { id: 'auto-1', name: 'Welcome flow' }
              : options.automation,
          error: null,
        }
      }
      if (call.table === 'automation_logs') {
        return { data: options.logs ?? [log()], error: null }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

async function renderPage() {
  const params = Promise.resolve({ id: 'auto-1' })
  await act(async () => {
    renderWithIntl(
      <Suspense fallback={<div>suspense-fallback</div>}>
        <AutomationLogsPage params={params} />
      </Suspense>,
    )
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AutomationLogsPage', () => {
  it('loads automation logs with safe contact names, step counts and relative time', async () => {
    setup({
      logs: [
        log(),
        log({
          id: 'log-2',
          contact_id: null,
          contact: undefined,
          status: 'failed',
          trigger_event: 'time_based',
          steps_executed: [],
          error_message: 'Webhook returned 500',
          created_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
        }),
        log({
          id: 'log-3',
          status: 'partial',
          trigger_event: 'tag_added',
          steps_executed: [{ step_id: 's3', step_type: 'add_tag', status: 'success' }],
          created_at: new Date(Date.now() - 2 * 86400_000).toISOString(),
          contact: {
            id: 'c3',
            name: 'Grace Hopper',
            phone: '+15550003333',
          } as AutomationLog['contact'],
        }),
      ],
    })
    await renderPage()

    expect(await screen.findByText('Welcome flow')).toBeTruthy()
    expect(screen.getByText('Execution logs')).toBeTruthy()

    expect(screen.getByText('+15550001111')).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getByText('Unknown contact')).toBeTruthy()
    expect(screen.getByText('keyword_match · 2 steps')).toBeTruthy()
    expect(screen.getByText('time_based · 0 steps')).toBeTruthy()
    expect(screen.getByText('tag_added · 1 step')).toBeTruthy()

    expect(screen.getAllByText('success').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('partial')).toBeTruthy()
    expect(screen.getAllByText('failed').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('just now')).toBeTruthy()
    expect(screen.getByText('3h ago')).toBeTruthy()
    expect(screen.getByText('2d ago')).toBeTruthy()
  })

  it('expands a log to show error and step results, and collapses it', async () => {
    setup({
      logs: [
        log({
          status: 'failed',
          error_message: 'Webhook returned 500',
        }),
      ],
    })
    await renderPage()

    const row = await screen.findByRole('button', { name: /keyword_match/ })
    fireEvent.click(row)

    expect(await screen.findByText('Webhook returned 500')).toBeTruthy()
    expect(screen.getByText('send_message')).toBeTruthy()
    expect(screen.getByText('— sent')).toBeTruthy()
    expect(screen.getByText('wait')).toBeTruthy()
    expect(screen.getByText('— timeout')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /keyword_match/ }))
    await waitFor(() =>
      expect(screen.queryByText('Webhook returned 500')).toBeNull(),
    )
  })

  it('shows the no-steps message for logs without step results', async () => {
    setup({
      logs: [log({ steps_executed: [], status: 'success' })],
    })
    await renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /keyword_match/ }))
    expect(await screen.findByText('No steps recorded.')).toBeTruthy()
  })

  it('shows the empty state when the automation has not run', async () => {
    setup({ logs: [] })
    await renderPage()

    expect(await screen.findByText('No executions yet')).toBeTruthy()
    expect(screen.getByText('Trigger this automation to see runs here.')).toBeTruthy()
  })

  it('navigates back from the header and from the error state', async () => {
    setup({ error: { message: 'row missing' } })
    await renderPage()

    expect(await screen.findByText('Failed to load logs')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.push).toHaveBeenCalledWith('/automations')
  })

  it('navigates back from the loaded header arrow', async () => {
    setup()
    await renderPage()
    await screen.findByText('Welcome flow')

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.push).toHaveBeenCalledWith('/automations')
  })
})
