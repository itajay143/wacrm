// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import FlowsPage from './page'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

interface FlowFixture {
  id: string
  name: string
  description: string | null
  status: 'draft' | 'active' | 'archived'
  trigger_type: 'keyword' | 'first_inbound_message' | 'manual'
  trigger_config: Record<string, unknown>
  execution_count: number
  last_executed_at: string | null
  created_at: string
  updated_at: string
}

function flow(overrides: Partial<FlowFixture> = {}): FlowFixture {
  return {
    id: 'flow-1',
    name: 'Welcome menu',
    description: 'Greets new customers',
    status: 'active',
    trigger_type: 'keyword',
    trigger_config: { keywords: ['hi', 'hello'] },
    execution_count: 1,
    last_executed_at: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

const templates = [
  {
    slug: 'welcome_menu',
    name: 'Welcome menu',
    description: 'A friendly menu with buttons.',
    icon: 'MessageSquare',
    trigger_type: 'keyword',
    node_count: 3,
  },
]

interface FetchHandlers {
  flows?: FlowFixture[] | 'error'
  templates?: typeof templates | 'not-found'
  create?: (body: Record<string, unknown>) => { ok: boolean; status?: number; json?: unknown }
  delete?: (url: string) => { ok: boolean }
}

function stubFetch(handlers: FetchHandlers = {}) {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    calls.push({ url, method, body })

    if (url === '/api/flows' && method === 'GET') {
      if (handlers.flows === 'error') {
        return { ok: false, status: 500, json: async () => ({}) } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ flows: handlers.flows ?? [flow()] }),
      } as Response
    }
    if (url === '/api/flows/templates') {
      if (handlers.templates === 'not-found') {
        return { ok: false, status: 404, json: async () => ({}) } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ templates: handlers.templates ?? templates }),
      } as Response
    }
    if (url === '/api/flows' && method === 'POST') {
      const result = handlers.create?.(body ?? {}) ?? { ok: true, json: { flow: { id: 'flow-new' } } }
      return {
        ok: result.ok,
        status: result.status ?? (result.ok ? 200 : 500),
        json: async () => result.json ?? {},
      } as Response
    }
    if (method === 'DELETE') {
      const result = handlers.delete?.(url) ?? { ok: true }
      return { ok: result.ok, status: result.ok ? 200 : 500, json: async () => ({}) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

beforeEach(() => {
  mocks.push.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  vi.stubGlobal('confirm', vi.fn(() => true))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('FlowsPage', () => {
  it('loads flows and renders status, trigger summary and run count', async () => {
    stubFetch({
      flows: [
        flow(),
        flow({
          id: 'flow-2',
          name: 'First touch',
          description: null,
          status: 'draft',
          trigger_type: 'first_inbound_message',
          trigger_config: {},
          execution_count: 2,
        }),
        flow({
          id: 'flow-3',
          name: 'Manual playbook',
          description: null,
          status: 'archived',
          trigger_type: 'manual',
          trigger_config: {},
          execution_count: 0,
        }),
      ],
    })
    renderWithIntl(<FlowsPage />)

    expect(await screen.findByText('Welcome menu')).toBeTruthy()
    expect(screen.getByText('Beta')).toBeTruthy()
    expect(screen.getByText('Greets new customers')).toBeTruthy()
    expect(screen.getByText('Active')).toBeTruthy()
    expect(screen.getByText('1 run')).toBeTruthy()
    expect(screen.getByText('First touch')).toBeTruthy()
    expect(screen.getByText('Triggers on a contact\'s first-ever inbound message')).toBeTruthy()
    expect(screen.getByText('Draft')).toBeTruthy()
    expect(screen.getByText('2 runs')).toBeTruthy()
    expect(screen.getByText('Manual playbook')).toBeTruthy()
    expect(screen.getByText('Manual trigger')).toBeTruthy()
    expect(screen.getByText('Archived')).toBeTruthy()
  })

  it('shows the empty state and opens the create dialog from it', async () => {
    stubFetch({ flows: [] })
    renderWithIntl(<FlowsPage />)

    expect(await screen.findByText('No flows yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Create your first flow/ }))
    expect(await screen.findByText('Create a new flow')).toBeTruthy()
  })

  it('creates a blank flow from the dialog and navigates to the editor', async () => {
    const { calls } = stubFetch()
    renderWithIntl(<FlowsPage />)

    await screen.findByText('Welcome menu')
    fireEvent.click(screen.getByRole('button', { name: /New flow/ }))
    const createButton = await screen.findByRole('button', { name: 'Create blank flow' })
    expect((createButton as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('e.g. Welcome menu'), {
      target: { value: '  Support triage  ' },
    })
    fireEvent.click(createButton)

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/flows/flow-new'))
    expect(calls.find((c) => c.method === 'POST')).toEqual({
      url: '/api/flows',
      method: 'POST',
      body: { name: 'Support triage', trigger_type: 'keyword', trigger_config: { keywords: [] } },
    })
  })

  it('clones a flow from a template and surfaces clone failures', async () => {
    let allow = false
    const { calls } = stubFetch({
      create: () =>
        allow
          ? { ok: true, json: { flow: { id: 'flow-tpl' } } }
          : { ok: false, status: 409, json: { error: 'Template unavailable' } },
    })
    renderWithIntl(<FlowsPage />)

    await screen.findByText('Welcome menu')
    fireEvent.click(screen.getByRole('button', { name: /New flow/ }))
    const templateButton = await screen.findByRole('button', { name: /A friendly menu with buttons/ })
    expect(templateButton.textContent).toContain('3 nodes')

    fireEvent.click(templateButton)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Template unavailable'))

    allow = true
    fireEvent.click(templateButton)
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/flows/flow-tpl'))
    expect(calls.filter((c) => c.method === 'POST')[0].body).toEqual({ template_slug: 'welcome_menu' })
  })

  it('navigates to the editor from a card and deletes after confirmation', async () => {
    const { calls } = stubFetch()
    renderWithIntl(<FlowsPage />)

    await screen.findByText('Welcome menu')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(mocks.push).toHaveBeenCalledWith('/flows/flow-1')

    // Cancelled confirm keeps the flow.
    ;(window.confirm as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Flow deleted.'))
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/flows/flow-1')).toBe(true)
    expect(screen.queryByText('Welcome menu')).toBeNull()
  })

  it('reports create and delete failures', async () => {
    stubFetch({
      create: () => ({ ok: false, status: 500 }),
      delete: () => ({ ok: false }),
    })
    renderWithIntl(<FlowsPage />)

    await screen.findByText('Welcome menu')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't delete flow."))

    fireEvent.click(screen.getByRole('button', { name: /New flow/ }))
    fireEvent.change(await screen.findByPlaceholderText('e.g. Welcome menu'), {
      target: { value: 'Broken' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create blank flow' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't create flow."))
  })

  it('reports load failures and tolerates a missing templates endpoint', async () => {
    stubFetch({ flows: 'error' })
    const first = renderWithIntl(<FlowsPage />)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't load flows."))
    expect(await screen.findByText('No flows yet')).toBeTruthy()
    first.unmount()

    stubFetch({ templates: 'not-found' })
    renderWithIntl(<FlowsPage />)
    await screen.findByText('Welcome menu')
    fireEvent.click(screen.getByRole('button', { name: /New flow/ }))
    await screen.findByText('Create a new flow')
    expect(screen.queryByText('Start from a template')).toBeNull()
  })
})
