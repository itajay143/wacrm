// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fireEvent,
  jsonResponse,
  renderWithIntl,
  screen,
  waitFor,
  within,
} from '@/test/dom'
import { blankButtonsPayload } from '@/components/interactive/interactive-builder'
import type { QuickReply } from '@/types'
import { QuickRepliesManager } from './quick-replies-manager'

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}))

function quickReply(overrides: Partial<QuickReply> = {}): QuickReply {
  return {
    id: 'qr-1',
    account_id: 'acct-1',
    user_id: 'user-1',
    title: 'Business hours',
    kind: 'text',
    content_text: 'We are open 9-5',
    interactive_payload: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

interface SetupOptions {
  items?: QuickReply[]
  getFails?: boolean
  saveResponse?: { status?: number; body?: unknown; reject?: boolean }
  deleteResponse?: { status?: number; body?: unknown; reject?: boolean }
}

function setup(options: SetupOptions = {}) {
  const state = {
    items: options.items ?? [quickReply()],
    getFails: options.getFails ?? false,
    saveResponse: options.saveResponse ?? { status: 200, body: {} },
    deleteResponse: options.deleteResponse ?? { status: 200, body: {} },
    requests: [] as { url: string; method: string; body?: unknown }[],
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url === '/api/quick-replies' && method === 'GET') {
      state.requests.push({ url, method })
      if (state.getFails) return jsonResponse({ error: 'boom' }, 500)
      return jsonResponse({ quick_replies: state.items })
    }
    if (url === '/api/quick-replies' && method === 'POST') {
      state.requests.push({ url, method, body: JSON.parse(String(init?.body)) })
      if (state.saveResponse.reject) throw new Error('offline')
      return jsonResponse(state.saveResponse.body ?? {}, state.saveResponse.status ?? 200)
    }
    if (url.startsWith('/api/quick-replies/') && method === 'PATCH') {
      state.requests.push({ url, method, body: JSON.parse(String(init?.body)) })
      if (state.saveResponse.reject) throw new Error('offline')
      return jsonResponse(state.saveResponse.body ?? {}, state.saveResponse.status ?? 200)
    }
    if (url.startsWith('/api/quick-replies/') && method === 'DELETE') {
      state.requests.push({ url, method })
      if (state.deleteResponse.reject) throw new Error('offline')
      return jsonResponse(
        state.deleteResponse.body ?? {},
        state.deleteResponse.status ?? 200,
      )
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { state, fetchMock }
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('QuickRepliesManager', () => {
  it('loads and renders text and interactive quick replies', async () => {
    setup({
      items: [
        quickReply(),
        quickReply({
          id: 'qr-2',
          title: 'Menu picker',
          kind: 'interactive',
          content_text: null,
          interactive_payload: {
            kind: 'buttons',
            body: 'Choose one',
            buttons: [{ id: 'btn_1', title: 'Yes' }],
          },
        }),
      ],
    })
    renderWithIntl(<QuickRepliesManager />)

    expect(await screen.findByText('Quick replies')).toBeTruthy()
    expect(screen.getByText('Business hours')).toBeTruthy()
    expect(screen.getByText('We are open 9-5')).toBeTruthy()
    expect(screen.getByText('Menu picker')).toBeTruthy()
    expect(screen.getByText('Choose one')).toBeTruthy()
  })

  it('shows the empty state and recovers from load errors via retry', async () => {
    const { state } = setup({ getFails: true, items: [] })
    renderWithIntl(<QuickRepliesManager />)

    expect(await screen.findByText('Could not load quick replies.')).toBeTruthy()
    expect(consoleErrorSpy).toHaveBeenCalled()

    state.getFails = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(
      await screen.findByText(
        'No quick replies yet. Create one to reuse it across conversations.',
      ),
    ).toBeTruthy()
    expect(
      state.requests.filter((req) => req.method === 'GET'),
    ).toHaveLength(2)
  })

  it('creates a text quick reply after validating the name', async () => {
    const { state } = setup({ items: [] })
    renderWithIntl(<QuickRepliesManager />)
    await screen.findByText(/No quick replies yet/)

    fireEvent.click(screen.getByRole('button', { name: /New quick reply/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    expect(mocks.toastError).toHaveBeenCalledWith('Give the quick reply a name.')
    expect(state.requests.some((r) => r.method === 'POST')).toBe(false)

    fireEvent.change(screen.getByPlaceholderText('e.g. Business hours'), {
      target: { value: 'Hours' },
    })
    fireEvent.change(screen.getByPlaceholderText('The message text to insert'), {
      target: { value: 'We are open 9-5' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Quick reply created.'),
    )
    const post = state.requests.find((r) => r.method === 'POST')
    expect(post).toEqual({
      url: '/api/quick-replies',
      method: 'POST',
      body: { title: 'Hours', kind: 'text', content_text: 'We are open 9-5' },
    })
    await waitFor(() =>
      expect(screen.queryByPlaceholderText('e.g. Business hours')).toBeNull(),
    )
    expect(
      state.requests.filter((r) => r.method === 'GET').length,
    ).toBeGreaterThanOrEqual(2)
  })

  it('creates an interactive quick reply with the interactive payload', async () => {
    const { state } = setup({ items: [] })
    renderWithIntl(<QuickRepliesManager />)
    await screen.findByText(/No quick replies yet/)

    fireEvent.click(screen.getByRole('button', { name: /New quick reply/ }))
    fireEvent.change(await screen.findByPlaceholderText('e.g. Business hours'), {
      target: { value: 'Menu picker' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Interactive' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Quick reply created.'))
    const post = state.requests.find((r) => r.method === 'POST')
    expect(post!.body).toEqual({
      title: 'Menu picker',
      kind: 'interactive',
      interactive_payload: blankButtonsPayload(),
    })
  })

  it('edits an existing quick reply with PATCH and prefilled fields', async () => {
    const { state } = setup()
    renderWithIntl(<QuickRepliesManager />)
    const title = await screen.findByText('Business hours')
    const row = title.closest('li')!

    fireEvent.click(within(row).getAllByRole('button')[0])
    const titleInput = (await screen.findByPlaceholderText(
      'e.g. Business hours',
    )) as HTMLInputElement
    expect(titleInput.value).toBe('Business hours')
    expect(
      (screen.getByPlaceholderText('The message text to insert') as HTMLTextAreaElement).value,
    ).toBe('We are open 9-5')

    fireEvent.change(titleInput, { target: { value: 'Office hours' } })
    fireEvent.change(screen.getByPlaceholderText('The message text to insert'), {
      target: { value: 'Open 10-6' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Quick reply updated.'),
    )
    const patch = state.requests.find((r) => r.method === 'PATCH')
    expect(patch).toEqual({
      url: '/api/quick-replies/qr-1',
      method: 'PATCH',
      body: { title: 'Office hours', kind: 'text', content_text: 'Open 10-6' },
    })
  })

  it('cancels editing without saving', async () => {
    const { state } = setup()
    renderWithIntl(<QuickRepliesManager />)
    const title = await screen.findByText('Business hours')
    fireEvent.click(within(title.closest('li')!).getAllByRole('button')[0])

    fireEvent.change(await screen.findByPlaceholderText('e.g. Business hours'), {
      target: { value: 'Changed' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByPlaceholderText('e.g. Business hours')).toBeNull(),
    )
    expect(state.requests.some((r) => r.method === 'PATCH')).toBe(false)
  })

  it('surfaces save errors and keeps the dialog open', async () => {
    const { state } = setup({ items: [], saveResponse: { status: 500, body: { error: 'Nope' } } })
    renderWithIntl(<QuickRepliesManager />)
    await screen.findByText(/No quick replies yet/)

    fireEvent.click(screen.getByRole('button', { name: /New quick reply/ }))
    fireEvent.change(await screen.findByPlaceholderText('e.g. Business hours'), {
      target: { value: 'Hours' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Nope'))
    expect(screen.getByPlaceholderText('e.g. Business hours')).toBeTruthy()

    state.saveResponse = { status: 500, body: {} }
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't save the quick reply."),
    )

    state.saveResponse = { reject: true }
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledTimes(3),
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('deletes a quick reply only after confirmation', async () => {
    const { state } = setup()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderWithIntl(<QuickRepliesManager />)
    const title = await screen.findByText('Business hours')
    const row = title.closest('li')!

    fireEvent.click(within(row).getAllByRole('button')[1])
    expect(confirmSpy).toHaveBeenCalledWith('Delete this quick reply?')
    expect(state.requests.some((r) => r.method === 'DELETE')).toBe(false)

    confirmSpy.mockReturnValue(true)
    fireEvent.click(within(row).getAllByRole('button')[1])
    await waitFor(() =>
      expect(state.requests.some((r) => r.method === 'DELETE')).toBe(true),
    )
    expect(state.requests.find((r) => r.method === 'DELETE')!.url).toBe(
      '/api/quick-replies/qr-1',
    )
  })

  it('surfaces delete failures for HTTP errors and network errors', async () => {
    const { state } = setup({ deleteResponse: { status: 500, body: {} } })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderWithIntl(<QuickRepliesManager />)
    const title = await screen.findByText('Business hours')
    const row = title.closest('li')!

    fireEvent.click(within(row).getAllByRole('button')[1])
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't delete the quick reply."),
    )

    state.deleteResponse = { reject: true }
    fireEvent.click(within(row).getAllByRole('button')[1])
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(2))
  })

  it('exposes accessible names for row actions, fields and kind toggles', async () => {
    setup()
    renderWithIntl(<QuickRepliesManager />)
    await screen.findByText('Business hours')

    const edit = screen.getByRole('button', { name: 'Edit Business hours' })
    expect(screen.getByRole('button', { name: 'Delete Business hours' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()

    fireEvent.click(edit)
    const nameInput = (await screen.findByLabelText('Name')) as HTMLInputElement
    expect(nameInput.value).toBe('Business hours')
    expect(screen.getByLabelText('The message text to insert')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Text' }).getAttribute('aria-pressed')).toBe('true')
    expect(
      screen.getByRole('button', { name: 'Interactive' }).getAttribute('aria-pressed'),
    ).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: 'Interactive' }))
    expect(
      screen.getByRole('button', { name: 'Interactive' }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(screen.getByRole('button', { name: 'Text' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('marks the name field invalid with an inline alert when saving without a name', async () => {
    setup({ items: [] })
    renderWithIntl(<QuickRepliesManager />)
    await screen.findByText(/No quick replies yet/)
    fireEvent.click(screen.getByRole('button', { name: /New quick reply/ }))
    const nameInput = (await screen.findByLabelText('Name')) as HTMLInputElement
    expect(nameInput.getAttribute('aria-invalid')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(nameInput.getAttribute('aria-invalid')).toBe('true')
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('Give the quick reply a name.')
    expect(nameInput.getAttribute('aria-describedby')).toBe(alert.id)

    fireEvent.change(nameInput, { target: { value: 'Hours' } })
    expect(nameInput.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('announces the loading state', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
    const view = renderWithIntl(<QuickRepliesManager />)
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('Loading quick replies…')
    view.unmount()
  })
})
