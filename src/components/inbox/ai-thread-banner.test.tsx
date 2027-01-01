// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  act,
  fireEvent,
  jsonResponse,
  renderWithIntl,
  screen,
  waitFor,
} from '@/test/dom'
import { invalidateAiAccountStatus } from '@/lib/ai/account-status-cache'
import { AiThreadBanner } from './ai-thread-banner'

const mocks = vi.hoisted(() => ({
  accountId: 'acct-1' as string | null,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: mocks.accountId }),
}))
vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function stubFetch(options: {
  aiConfig?: Record<string, unknown>
  post?: (url: string, init?: RequestInit) => Promise<Response> | Response
} = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/ai/config') {
      return jsonResponse(
        options.aiConfig ?? { configured: true, is_active: true, auto_reply_enabled: true },
      )
    }
    if (options.post && url.startsWith('/api/ai/autoreply/')) {
      return options.post(url, init)
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  mocks.accountId = 'acct-1'
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
  invalidateAiAccountStatus()
})

afterEach(() => {
  vi.unstubAllGlobals()
  invalidateAiAccountStatus()
})

describe('AiThreadBanner', () => {
  it('renders nothing when auto-reply is off for the account', async () => {
    stubFetch({
      aiConfig: { configured: true, is_active: true, auto_reply_enabled: false },
    })
    const { container } = renderWithIntl(
      <AiThreadBanner conversationId="conv-1" disabled={false} />,
    )

    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/ai/config', {
      cache: 'no-store',
    }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(container.innerHTML).toBe('')
  })

  it('renders nothing when there is no account or config request fails', async () => {
    mocks.accountId = null
    const fetchMock = stubFetch()
    const first = renderWithIntl(
      <AiThreadBanner conversationId="conv-1" disabled={false} />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(first.container.innerHTML).toBe('')
    first.unmount()

    mocks.accountId = 'acct-1'
    stubFetch({
      post: () => jsonResponse({ error: 'nope' }, 500),
      aiConfig: {},
    })
    const second = renderWithIntl(
      <AiThreadBanner conversationId="conv-1" disabled={false} />,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(second.container.innerHTML).toBe('')
  })

  it('shows the active banner and takes over the thread', async () => {
    const postBodies: unknown[] = []
    const fetchMock = stubFetch({
      post: (url, init) => {
        postBodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
        return jsonResponse({ ok: true })
      },
    })
    const onChange = vi.fn()
    renderWithIntl(
      <AiThreadBanner
        conversationId="conv-1"
        disabled={false}
        currentUserId="user-9"
        onChange={onChange}
      />,
    )

    expect(await screen.findByText('AI assistant is replying automatically')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('You’ve taken over this chat.'),
    )
    expect(postBodies).toEqual([
      { url: '/api/ai/autoreply/conv-1', body: { paused: true, assign_to_me: true } },
    ])
    expect(onChange).toHaveBeenCalledWith({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'user-9',
    })
    expect(await screen.findByText('AI assistant is paused here')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Resume AI' })).toBeTruthy()
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url) === '/api/ai/config'),
    ).toHaveLength(1)
  })

  it('hides the active banner when a human already owns the thread', async () => {
    stubFetch()
    const { container } = renderWithIntl(
      <AiThreadBanner
        conversationId="conv-1"
        disabled={false}
        assignedAgentId="user-2"
      />,
    )

    await waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/ai/config', {
        cache: 'no-store',
      }),
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(container.innerHTML).toBe('')
  })

  it('shows the paused banner with the handoff summary and resumes AI', async () => {
    const postBodies: unknown[] = []
    stubFetch({
      post: (url, init) => {
        postBodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
        return jsonResponse({ ok: true })
      },
    })
    const onChange = vi.fn()
    renderWithIntl(
      <AiThreadBanner
        conversationId="conv-7"
        disabled
        handoffSummary="Customer asked for a human about pricing"
        currentUserId="user-9"
        onChange={onChange}
      />,
    )

    expect(await screen.findByText('AI assistant is paused here')).toBeTruthy()
    expect(screen.getByText('Customer asked for a human about pricing')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Resume AI' }))

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('AI resumed.'))
    expect(postBodies).toEqual([
      { url: '/api/ai/autoreply/conv-7', body: { paused: false, assign_to_me: false } },
    ])
    expect(onChange).toHaveBeenCalledWith({
      ai_autoreply_disabled: false,
      assigned_agent_id: null,
    })
    expect(await screen.findByText('AI assistant is replying automatically')).toBeTruthy()
  })

  it('shows the paused banner without a summary when none was left', async () => {
    stubFetch()
    renderWithIntl(
      <AiThreadBanner conversationId="conv-1" disabled handoffSummary={null} />,
    )

    expect(await screen.findByText('AI assistant is paused here')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Resume AI' })).toBeTruthy()
  })

  it('surfaces API and network errors without changing state', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ configured: true, is_active: true, auto_reply_enabled: true }),
      )
      .mockResolvedValueOnce(jsonResponse({ error: 'Not allowed' }, 403))
      .mockResolvedValueOnce(jsonResponse({}, 500))
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetchMock)
    const onChange = vi.fn()
    renderWithIntl(
      <AiThreadBanner conversationId="conv-1" disabled={false} onChange={onChange} />,
    )

    const takeOver = await screen.findByRole('button', { name: 'Take over' })

    fireEvent.click(takeOver)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Not allowed'))
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByText('AI assistant is replying automatically')).toBeTruthy()

    fireEvent.click(takeOver)
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Couldn’t update the AI assistant.'),
    )
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.click(takeOver)
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Couldn’t reach the server.'),
    )
    expect(onChange).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('disables the action while the toggle is in flight', async () => {
    const pending = deferred<Response>()
    stubFetch({ post: () => pending.promise })
    const onChange = vi.fn()
    renderWithIntl(
      <AiThreadBanner
        conversationId="conv-1"
        disabled={false}
        currentUserId="user-9"
        onChange={onChange}
      />,
    )

    const takeOver = await screen.findByRole('button', { name: 'Take over' })
    fireEvent.click(takeOver)
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Take over' }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }))
    expect(
      vi.mocked(fetch).mock.calls.filter(([url]) =>
        String(url).startsWith('/api/ai/autoreply/'),
      ),
    ).toHaveLength(1)

    await act(async () => {
      pending.resolve(jsonResponse({ ok: true }))
    })
    expect(await screen.findByText('AI assistant is paused here')).toBeTruthy()
  })

  it('re-seeds paused state when the thread changes', async () => {
    stubFetch()
    const { rerender } = renderWithIntl(
      <AiThreadBanner conversationId="conv-1" disabled={false} />,
    )
    await screen.findByText('AI assistant is replying automatically')

    rerender(<AiThreadBanner conversationId="conv-2" disabled />)
    expect(await screen.findByText('AI assistant is paused here')).toBeTruthy()

    rerender(<AiThreadBanner conversationId="conv-2" disabled={false} />)
    expect(await screen.findByText('AI assistant is replying automatically')).toBeTruthy()
  })
})
