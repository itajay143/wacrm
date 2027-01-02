// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'

import { act, fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import { uploadAccountMedia, deleteAccountMedia } from '@/lib/storage/upload-media'
import { MessageComposer } from './message-composer'

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))

vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))

vi.mock('@/lib/storage/upload-media', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage/upload-media')>()
  return {
    ...actual,
    uploadAccountMedia: vi.fn(async () => ({
      mediaUrl: 'https://cdn.example.test/file.png',
      path: 'chat-media/file.png',
    })),
    deleteAccountMedia: vi.fn(async () => {}),
  }
})

vi.mock('@/components/interactive/interactive-builder', () => ({
  InteractiveBuilder: ({ value }: { value: { body?: string } }) => (
    <div data-testid="interactive-builder">{value?.body ?? ''}</div>
  ),
  blankButtonsPayload: () => ({
    kind: 'buttons',
    body: 'Pick one',
    buttons: [{ id: 'a', title: 'A' }],
  }),
}))

const recorderMock = vi.hoisted(() => {
  interface FakeRecorderInstance {
    ondataavailable: ((bytes: Uint8Array) => void) | null
    start: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  }
  const instances: FakeRecorderInstance[] = []
  class FakeRecorder implements FakeRecorderInstance {
    ondataavailable: ((bytes: Uint8Array) => void) | null = null
    start = vi.fn(async () => {})
    stop = vi.fn(async () => {})
    constructor() {
      instances.push(this)
    }
  }
  return { instances, FakeRecorder }
})

vi.mock('opus-recorder', () => ({ default: recorderMock.FakeRecorder }))

const quickReplyState = vi.hoisted(() => ({ payload: null as unknown }))

vi.mock('./quick-reply-picker', () => ({
  QuickReplyPicker: ({
    open,
    onOpenChange,
    onPick,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onPick: (qr: unknown) => void
  }) =>
    open ? (
      <div data-testid="quick-reply-picker">
        <button
          type="button"
          onClick={() =>
            onPick({ id: 'q1', title: 'Thanks', kind: 'text', content_text: 'Thanks!' })
          }
        >
          pick-text
        </button>
        <button
          type="button"
          onClick={() =>
            onPick({
              id: 'q2',
              title: 'Interactive',
              kind: 'interactive',
              interactive_payload: quickReplyState.payload,
            })
          }
        >
          pick-interactive
        </button>
        <button type="button" onClick={() => onOpenChange(false)}>
          pick-close
        </button>
      </div>
    ) : null,
}))

interface RenderOptions {
  sessionExpired?: boolean
  replyTo?: { id: string; authorLabel: string; preview: string } | null
}

function gatedButton(title: string): HTMLElement {
  const wrapper = screen.getByTitle(title)
  const button = wrapper.tagName === 'BUTTON' ? wrapper : wrapper.querySelector('button')
  if (!button) throw new Error(`No button inside title=${title}`)
  return button
}

function sendButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector('.lucide-send')?.closest('button')
  if (!button) throw new Error('Send button not found')
  return button as HTMLButtonElement
}

function renderComposer(options: RenderOptions = {}) {
  const onSend = vi.fn()
  const onSendMedia = vi.fn()
  const onSendInteractive = vi.fn()
  const onOpenTemplates = vi.fn()
  const onClearReply = vi.fn()
  const view = renderWithIntl(
    <MessageComposer
      conversationId="conv-1"
      sessionExpired={options.sessionExpired ?? false}
      onSend={onSend}
      onSendMedia={onSendMedia}
      onSendInteractive={onSendInteractive}
      onOpenTemplates={onOpenTemplates}
      replyTo={options.replyTo ?? null}
      onClearReply={onClearReply}
    />,
  )
  return { view, onSend, onSendMedia, onSendInteractive, onOpenTemplates, onClearReply }
}

beforeEach(() => {
  quickReplyState.payload = {
    kind: 'buttons',
    body: 'Pick one',
    buttons: [{ id: 'a', title: 'A' }],
  }
  vi.stubGlobal('prompt', vi.fn(() => 'My snippet'))
  vi.mocked(uploadAccountMedia).mockClear()
  vi.mocked(deleteAccountMedia).mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('MessageComposer', () => {
  it('sends trimmed text on click and Enter, but not on Shift+Enter', () => {
    const { view, onSend } = renderComposer()
    const textarea = screen.getByPlaceholderText(
      'Type a message... (Shift+Enter for new line)',
    ) as HTMLTextAreaElement
    const send = sendButton(view.container)
    expect(send.disabled).toBe(true)

    fireEvent.change(textarea, { target: { value: '  Hello there  ' } })
    expect(send.disabled).toBe(false)
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('Hello there', undefined)
    expect(textarea.value).toBe('')

    fireEvent.change(textarea, { target: { value: 'Second' } })
    fireEvent.click(sendButton(view.container))
    expect(onSend).toHaveBeenCalledWith('Second', undefined)
  })

  it('exposes accessible names for the composer controls', () => {
    renderComposer()

    expect(screen.getByLabelText('Message')).toBe(
      screen.getByPlaceholderText('Type a message... (Shift+Enter for new line)'),
    )
    expect(screen.getByRole('button', { name: 'Attach media' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'More' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Send template' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Draft a reply with AI' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy()
  })

  it('passes the reply target id with the sent text', () => {
    const { view, onSend } = renderComposer({
      replyTo: { id: 'msg-parent', authorLabel: 'Sweta', preview: 'Hi' },
    })
    expect(screen.getByText('Sweta')).toBeTruthy()
    expect(screen.getByText('Hi')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText(/Type a message/), {
      target: { value: 'Reply text' },
    })
    fireEvent.click(sendButton(view.container))
    expect(onSend).toHaveBeenCalledWith('Reply text', 'msg-parent')
  })

  it('calls onClearReply when dismissing the reply quote', () => {
    const { onClearReply } = renderComposer({
      replyTo: { id: 'msg-parent', authorLabel: 'Sweta', preview: 'Hi' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel reply' }))
    expect(onClearReply).toHaveBeenCalled()
  })

  it('shows the session-expired guardrail hint and blocks free-form sends', () => {
    const { onSend, onOpenTemplates } = renderComposer({ sessionExpired: true })
    expect(
      screen.getByText(
        '24-hour window ended. Send a template to reopen the chat (business guardrail).',
      ),
    ).toBeTruthy()
    const textarea = screen.getByPlaceholderText('Session expired - use a template')
    expect((textarea as HTMLTextAreaElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Templates/ }))
    expect(onOpenTemplates).toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })

  it('opens the template picker from the template button', () => {
    const { onOpenTemplates } = renderComposer()
    fireEvent.click(gatedButton('Send template'))
    expect(onOpenTemplates).toHaveBeenCalled()
  })

  it('drafts a reply with AI and drops it into the composer', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ draft: '  Suggested reply  ' }))
    vi.stubGlobal('fetch', fetchMock)
    renderComposer()

    await act(async () => {
      fireEvent.click(gatedButton('Draft a reply with AI'))
    })
    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText(/Type a message/) as HTMLTextAreaElement).value,
      ).toBe('Suggested reply'),
    )
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(call[0]).toBe('/api/ai/draft')
    expect(call[1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: 'conv-1' }),
    })
  })

  it('surfaces AI draft errors without changing the draft text', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 'ai_not_configured', error: 'no ai' }, 400))
    vi.stubGlobal('fetch', fetchMock)
    renderComposer()

    await act(async () => {
      fireEvent.click(gatedButton('Draft a reply with AI'))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "AI isn't set up yet — enable it in Settings → AI Assistant.",
      ),
    )
    expect((screen.getByPlaceholderText(/Type a message/) as HTMLTextAreaElement).value).toBe('')

    fetchMock.mockResolvedValueOnce(jsonResponse({ draft: '   ' }))
    await act(async () => {
      fireEvent.click(gatedButton('Draft a reply with AI'))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The assistant didn't return a reply."))

    fetchMock.mockRejectedValueOnce(new Error('offline'))
    await act(async () => {
      fireEvent.click(gatedButton('Draft a reply with AI'))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't reach the AI assistant."))
  })

  it('opens the interactive builder and sends a valid payload', async () => {
    const { onSendInteractive } = renderComposer()
    fireEvent.click(screen.getByTitle('More'))
    fireEvent.click(await screen.findByText('Interactive message'))

    expect(await screen.findByTestId('interactive-builder')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Send$/ }))
    })
    expect(onSendInteractive).toHaveBeenCalledWith(
      { kind: 'buttons', body: 'Pick one', buttons: [{ id: 'a', title: 'A' }] },
      undefined,
    )
  })

  it('rejects an invalid interactive payload before calling onSendInteractive', async () => {
    quickReplyState.payload = { kind: 'buttons', body: '', buttons: [] }
    const { onSendInteractive } = renderComposer()
    fireEvent.click(screen.getByTitle('More'))
    fireEvent.click(await screen.findByText('Quick replies'))
    fireEvent.click(screen.getByText('pick-interactive'))

    expect(await screen.findByTestId('interactive-builder')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Send$/ }))
    })
    expect(onSendInteractive).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
  })

  it('saves the interactive payload as a quick reply via POST /api/quick-replies', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ quick_reply: { id: 'qr-1' } }, 201))
    vi.stubGlobal('fetch', fetchMock)
    renderComposer()
    fireEvent.click(screen.getByTitle('More'))
    fireEvent.click(await screen.findByText('Interactive message'))
    await screen.findByTestId('interactive-builder')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save as quick reply/ }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved as a quick reply.'))
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(call[0]).toBe('/api/quick-replies')
    expect(call[1].method).toBe('POST')
    expect(JSON.parse(String(call[1].body))).toEqual({
      title: 'My snippet',
      kind: 'interactive',
      interactive_payload: {
        kind: 'buttons',
        body: 'Pick one',
        buttons: [{ id: 'a', title: 'A' }],
      },
    })
  })

  it('picks a text quick reply and appends it to the composer draft', async () => {
    renderComposer()
    const textarea = screen.getByPlaceholderText(/Type a message/) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Hello' } })

    fireEvent.click(screen.getByTitle('More'))
    fireEvent.click(await screen.findByText('Quick replies'))
    fireEvent.click(screen.getByText('pick-text'))

    expect(textarea.value).toBe('Hello\nThanks!')
  })

  it('opens the interactive builder pre-filled from an interactive quick reply', async () => {
    renderComposer()
    fireEvent.click(screen.getByTitle('More'))
    fireEvent.click(await screen.findByText('Quick replies'))
    fireEvent.click(screen.getByText('pick-interactive'))
    expect((await screen.findByTestId('interactive-builder')).textContent).toBe('Pick one')
  })

  it('rejects oversized files before uploading and toasts upload failures', async () => {
    const { view } = renderComposer()
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement
    const huge = new File(['x'], 'huge.png', { type: 'image/png' })
    Object.defineProperty(huge, 'size', { value: 100 * 1024 * 1024 })
    fireEvent.change(fileInput, { target: { files: [huge] } })
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(uploadAccountMedia).not.toHaveBeenCalled()

    vi.mocked(uploadAccountMedia).mockRejectedValueOnce(new Error('storage down'))
    const small = new File(['ok'], 'ok.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [small] } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('storage down'))
  })

  it('stages an uploaded image and discards it with cleanup', async () => {
    const { view } = renderComposer()
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['ok'], 'photo.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [file] } })

    await waitFor(() => expect(uploadAccountMedia).toHaveBeenCalledWith('chat-media', file))
    expect(await screen.findByAltText('photo.png')).toBeTruthy()
    expect(screen.getByPlaceholderText('Add a caption…')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Remove attachment' }))
    await waitFor(() =>
      expect(deleteAccountMedia).toHaveBeenCalledWith('chat-media', 'chat-media/file.png'),
    )
  })

describe('MessageComposer voice recording timer', () => {
  const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')

  beforeEach(() => {
    recorderMock.instances.length = 0
    vi.stubGlobal('AudioContext', class AudioContextStub {})
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
    } else {
      delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices
    }
  })

  async function beginRecording() {
    const { view } = renderComposer()
    fireEvent.click(screen.getByTitle('Attach media'))
    const item = await screen.findByText('Voice note')
    vi.useFakeTimers()
    fireEvent.click(item)
    // Flush the lazy opus-recorder import and recorder.start().
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    return view
  }

  it('ticks the elapsed recording time once per second', async () => {
    const view = await beginRecording()
    expect(recorderMock.instances).toHaveLength(1)
    expect(recorderMock.instances[0].start).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Stop and attach' })).toBeTruthy()
    expect(screen.getByText('Recording… 0:00 / 5:00')).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999)
    })
    expect(screen.getByText('Recording… 0:00 / 5:00')).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(screen.getByText('Recording… 0:01 / 5:00')).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(screen.getByText('Recording… 0:03 / 5:00')).toBeTruthy()
    view.unmount()
  })

  it('clears the timer and stops the recorder when recording is cancelled', async () => {
    await beginRecording()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(screen.getByText('Recording… 0:02 / 5:00')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(recorderMock.instances[0].stop).toHaveBeenCalled()
    expect(screen.queryByText(/Recording…/)).toBeNull()
    expect(screen.getByPlaceholderText(/Type a message/)).toBeTruthy()

    // The interval was cleared: nothing ticks and no stray state updates land.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(screen.queryByText(/Recording…/)).toBeNull()
    expect(recorderMock.instances[0].stop).toHaveBeenCalledTimes(1)
  })

  it('auto-stops at the five-minute cap', async () => {
    await beginRecording()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299_000)
    })
    expect(screen.getByText('Recording… 4:59 / 5:00')).toBeTruthy()
    expect(recorderMock.instances[0].stop).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(recorderMock.instances[0].stop).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/Recording…/)).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(recorderMock.instances[0].stop).toHaveBeenCalledTimes(1)
  })

  it('stops the recorder and clears the timer on unmount', async () => {
    const view = await beginRecording()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(screen.getByText('Recording… 0:01 / 5:00')).toBeTruthy()

    view.unmount()
    expect(recorderMock.instances[0].stop).toHaveBeenCalled()
    // The interval is cleared — advancing time produces no work.
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(recorderMock.instances[0].stop).toHaveBeenCalledTimes(1)
  })

  it('stops, uploads the encoded bytes and stages an audio draft', async () => {
    const view = await beginRecording()
    const recorder = recorderMock.instances[0]
    recorder.stop.mockImplementationOnce(async () => {
      recorder.ondataavailable?.(new Uint8Array([1, 2, 3, 4]))
    })

    fireEvent.click(screen.getByTitle('Stop and attach'))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(recorder.stop).toHaveBeenCalled()
    expect(vi.mocked(uploadAccountMedia)).toHaveBeenCalledWith(
      'chat-media',
      expect.objectContaining({ type: 'audio/ogg' }),
    )
    const audio = view.container.querySelector('audio')
    expect(audio?.getAttribute('src')).toBe('https://cdn.example.test/file.png')
    expect(screen.queryByText(/Recording…/)).toBeNull()
  })
})
})
