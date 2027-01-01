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
import { AiPlayground } from './ai-playground'

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function textarea(): HTMLTextAreaElement {
  return screen.getByPlaceholderText('Type a customer message…') as HTMLTextAreaElement
}

function sendButton(): HTMLButtonElement {
  return textarea().parentElement!.querySelector('button') as HTMLButtonElement
}

function type(value: string) {
  fireEvent.change(textarea(), { target: { value } })
}

beforeEach(() => {
  mocks.toastError.mockReset()
  mocks.toastSuccess.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AiPlayground', () => {
  it('shows the empty state, disables reset/send until valid, and wires setup link', () => {
    const onGoToSetup = vi.fn()
    renderWithIntl(<AiPlayground onGoToSetup={onGoToSetup} />)

    expect(screen.getByText('Playground')).toBeTruthy()
    expect(screen.getByText('Send a message to see how your agent would reply.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(sendButton().disabled).toBe(true)

    type('   ')
    expect(sendButton().disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /Not set up yet\? Go to Setup/ }))
    expect(onGoToSetup).toHaveBeenCalled()
  })

  it('sends the transcript, shows thinking, renders the reply and resets', async () => {
    const pending = deferred<Response>()
    const fetchMock = vi.fn(() => pending.promise)
    vi.stubGlobal('fetch', fetchMock)
    renderWithIntl(<AiPlayground />)

    type('Hi there')
    fireEvent.click(sendButton())

    expect(await screen.findByText('Thinking…')).toBeTruthy()
    expect(textarea().value).toBe('')
    expect(sendButton().disabled).toBe(true)
    expect(screen.getByText('Hi there')).toBeTruthy()

    expect(fetchMock).toHaveBeenCalledWith('/api/ai/playground', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi there' }] }),
    })

    await act(async () => {
      pending.resolve(jsonResponse({ reply: 'Hello! How can I help?', handoff: false }))
    })

    expect(await screen.findByText('Hello! How can I help?')).toBeTruthy()
    expect(screen.queryByText('Thinking…')).toBeNull()
    expect(screen.queryByText('Would hand off to a human here')).toBeNull()
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(screen.getByText('Send a message to see how your agent would reply.')).toBeTruthy()
    expect(screen.queryByText('Hello! How can I help?')).toBeNull()
  })

  it('sends on Enter (not Shift+Enter) and includes prior turns', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ reply: 'First reply', handoff: false }))
      .mockResolvedValueOnce(jsonResponse({ reply: 'Second reply', handoff: false }))
    vi.stubGlobal('fetch', fetchMock)
    renderWithIntl(<AiPlayground />)

    type('First')
    fireEvent.keyDown(textarea(), { key: 'Enter', shiftKey: true })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(textarea().value).toBe('First')

    fireEvent.keyDown(textarea(), { key: 'Enter' })
    expect(await screen.findByText('First reply')).toBeTruthy()

    type('Second')
    fireEvent.keyDown(textarea(), { key: 'Enter' })
    expect(await screen.findByText('Second reply')).toBeTruthy()

    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(secondBody.messages).toEqual([
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'First reply' },
      { role: 'user', content: 'Second' },
    ])
  })

  it('renders the handoff marker on assistant turns', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({ reply: 'Let me connect you to a teammate.', handoff: true }),
      ),
    )
    renderWithIntl(<AiPlayground />)

    type('I need a human')
    fireEvent.click(sendButton())

    expect(await screen.findByText('Let me connect you to a teammate.')).toBeTruthy()
    expect(screen.getByText('Would hand off to a human here')).toBeTruthy()
  })

  it('shows the handoff marker even when the reply text is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ reply: '   ', handoff: true })),
    )
    renderWithIntl(<AiPlayground />)

    type('Help')
    fireEvent.click(sendButton())

    expect(await screen.findByText('Would hand off to a human here')).toBeTruthy()
  })

  it('rolls back the turn and restores the input when AI is not configured', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ code: 'ai_not_configured' }, 400)),
    )
    renderWithIntl(<AiPlayground />)

    type('Hi')
    fireEvent.click(sendButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'No agent configured yet — finish Setup first.',
      ),
    )
    expect(textarea().value).toBe('Hi')
    expect(screen.queryByText('Hi', { selector: 'p' })).toBeNull()
    expect(screen.getByText('Send a message to see how your agent would reply.')).toBeTruthy()
  })

  it('surfaces server errors and falls back to the generic no-reply message', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'Model exploded' }, 500))
      .mockResolvedValueOnce(jsonResponse({}, 500))
    vi.stubGlobal('fetch', fetchMock)
    renderWithIntl(<AiPlayground />)

    type('First')
    fireEvent.click(sendButton())
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Model exploded'))
    expect(textarea().value).toBe('First')
    expect(screen.queryByText('First', { selector: 'p' })).toBeNull()

    fireEvent.click(sendButton())
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't get a reply."),
    )
    expect(textarea().value).toBe('First')
  })

  it('rolls back when the network request rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    renderWithIntl(<AiPlayground />)

    type('Hello?')
    fireEvent.click(sendButton())

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't reach the agent."),
    )
    expect(textarea().value).toBe('Hello?')
    expect(screen.queryByText('Hello?', { selector: 'p' })).toBeNull()
    expect(sendButton().disabled).toBe(false)
  })

  it('ignores duplicate sends while a reply is pending', async () => {
    const pending = deferred<Response>()
    const fetchMock = vi.fn(() => pending.promise)
    vi.stubGlobal('fetch', fetchMock)
    renderWithIntl(<AiPlayground />)

    type('Once')
    fireEvent.click(sendButton())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sendButton().disabled).toBe(true)

    type('Twice')
    fireEvent.keyDown(textarea(), { key: 'Enter' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(jsonResponse({ reply: 'Done', handoff: false }))
    })
    expect(await screen.findByText('Done')).toBeTruthy()
  })
})
