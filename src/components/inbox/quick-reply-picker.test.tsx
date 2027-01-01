// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import type { QuickReply } from '@/types'
import { QuickReplyPicker } from './quick-reply-picker'

function renderPicker(
  overrides: { open?: boolean; onPick?: (qr: QuickReply) => void } = {},
) {
  const onPick = overrides.onPick ?? vi.fn<(qr: QuickReply) => void>()
  const onOpenChange = vi.fn<(open: boolean) => void>()
  const view = renderWithIntl(
    <QuickReplyPicker open={overrides.open ?? true} onOpenChange={onOpenChange} onPick={onPick} />,
  )
  return { view, onPick, onOpenChange }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('QuickReplyPicker', () => {
  it('loads quick replies and picks a snippet', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        quick_replies: [
          { id: 'q1', title: 'Thanks', kind: 'text', content_text: 'Thanks for reaching out!' },
          {
            id: 'q2',
            title: 'Menu',
            kind: 'interactive',
            interactive_payload: { kind: 'buttons', body: 'Pick', buttons: [{ id: 'a', title: 'A' }] },
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { onPick } = renderPicker()

    await waitFor(() => expect(screen.getByText('Thanks')).toBeTruthy())
    expect(screen.getByText('Thanks for reaching out!')).toBeTruthy()
    expect(screen.getByText('Menu')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/quick-replies', { cache: 'no-store' })

    fireEvent.click(screen.getByText('Thanks'))
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'q1', kind: 'text', content_text: 'Thanks for reaching out!' }),
    )
  })

  it('shows the empty state when no quick replies exist', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ quick_replies: [] })))
    renderPicker()

    await waitFor(() =>
      expect(
        screen.getByText('No quick replies yet. Add some in Settings → Quick replies.'),
      ).toBeTruthy(),
    )
  })

  it('shows a retryable error state when loading fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'boom' }, 500))
      .mockResolvedValueOnce(
        jsonResponse({
          quick_replies: [{ id: 'q1', title: 'Recovered', kind: 'text', content_text: 'Hi' }],
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    renderPicker()

    await waitFor(() => expect(screen.getByText('Could not load quick replies.')).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    await waitFor(() => expect(screen.getByText('Recovered')).toBeTruthy())
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('shows a loading spinner while the request is in flight', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    renderPicker()
    await waitFor(() => expect(document.querySelector('.animate-spin')).toBeTruthy())
  })

  it('does not fetch when closed', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    renderPicker({ open: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
