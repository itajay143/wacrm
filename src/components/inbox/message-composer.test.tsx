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
  provider?: 'cloud_api' | 'baileys'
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
      provider={options.provider}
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

  it('shows the Cloud API session-expired hint and blocks free-form sends', () => {
    const { onSend, onOpenTemplates } = renderComposer({ sessionExpired: true })
    expect(screen.getByText('24-hour session expired. Use a template to re-engage.')).toBeTruthy()
    const textarea = screen.getByPlaceholderText('Session expired - use a template')
    expect((textarea as HTMLTextAreaElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Templates/ }))
    expect(onOpenTemplates).toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })

  it('shows the provider-aware Baileys guardrail copy when expired', () => {
    renderComposer({ sessionExpired: true, provider: 'baileys' })
    expect(
      screen.getByText(
        '24-hour window ended. Send a template to reopen the chat (business guardrail).',
      ),
    ).toBeTruthy()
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
})
