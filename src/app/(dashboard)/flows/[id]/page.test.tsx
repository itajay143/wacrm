// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import FlowEditorPage from './page'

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
vi.mock('@/components/flows/flow-editor-shell', () => ({
  FlowEditorShell: ({
    initialFlow,
    initialNodes,
  }: {
    initialFlow: { id: string; name: string }
    initialNodes: unknown[]
  }) => (
    <div>
      flow-editor {initialFlow.id} {initialFlow.name} nodes:{initialNodes.length}
    </div>
  ),
}))

function stubFetch(response: Response | (() => Response)) {
  const fetchMock = vi.fn(async () =>
    typeof response === 'function' ? response() : response
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  mocks.push.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('FlowEditorPage', () => {
  it('loads the flow and nodes and hands them to the editor shell', async () => {
    const fetchMock = stubFetch({
      ok: true,
      status: 200,
      json: async () => ({
        flow: { id: 'flow-1', name: 'Welcome menu' },
        nodes: [{ id: 'n1' }, { id: 'n2' }],
      }),
    } as Response)
    renderWithIntl(<FlowEditorPage />)

    expect(await screen.findByText('flow-editor flow-1 Welcome menu nodes:2')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/flows/flow-1')
  })

  it('shows the not-found view on 404 and links back to flows', async () => {
    stubFetch({ ok: false, status: 404, json: async () => ({}) } as Response)
    renderWithIntl(<FlowEditorPage />)

    expect(await screen.findByText('Flow not found.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '← Back to flows' }))
    expect(mocks.push).toHaveBeenCalledWith('/flows')
  })

  it('toasts on server errors and falls back to the not-found view', async () => {
    stubFetch({ ok: false, status: 500, json: async () => ({}) } as Response)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      renderWithIntl(<FlowEditorPage />)
      await waitFor(() =>
        expect(mocks.toastError).toHaveBeenCalledWith("Couldn't load flow."),
      )
      expect(screen.getByText('Flow not found.')).toBeTruthy()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('treats a response without a flow as not found', async () => {
    stubFetch({ ok: true, status: 200, json: async () => ({ nodes: [] }) } as Response)
    renderWithIntl(<FlowEditorPage />)

    expect(await screen.findByText('Flow not found.')).toBeTruthy()
  })

  it('defaults missing nodes to an empty list', async () => {
    stubFetch({
      ok: true,
      status: 200,
      json: async () => ({ flow: { id: 'flow-1', name: 'No nodes' } }),
    } as Response)
    renderWithIntl(<FlowEditorPage />)

    expect(await screen.findByText('flow-editor flow-1 No nodes nodes:0')).toBeTruthy()
  })
})
