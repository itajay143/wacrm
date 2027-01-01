// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor, within } from '@/test/dom'
import type { NewConversationContact } from '@/lib/inbox/new-conversation'
import { NewConversationDialog } from './new-conversation-dialog'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  searchContacts: vi.fn(),
  findConversation: vi.fn(),
  sendTemplate: vi.fn(),
  toastLoading: vi.fn(() => 'toast-1'),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/inbox/new-conversation', () => ({
  searchNewConversationContacts: mocks.searchContacts,
  findContactConversationId: mocks.findConversation,
}))
vi.mock('@/lib/inbox/contact-template-send', () => ({
  sendContactTemplate: mocks.sendTemplate,
}))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: 'acct-1' }),
}))
vi.mock('sonner', () => ({
  toast: {
    loading: mocks.toastLoading,
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))
vi.mock('@/components/inbox/template-picker', () => ({
  TemplatePicker: ({
    open,
    onOpenChange,
    onSelect,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onSelect: (template: unknown, values: unknown) => void
  }) =>
    open ? (
      <div>
        <p>Template picker open</p>
        <button
          type="button"
          onClick={() =>
            onSelect(
              { name: 'welcome', language: 'en_US' },
              { body: ['Ada'], headerText: '', buttonParams: {} },
            )
          }
        >
          Pick welcome
        </button>
        <button type="button" onClick={() => onOpenChange(false)}>
          Dismiss picker
        </button>
      </div>
    ) : null,
}))

function contact(overrides: Partial<NewConversationContact> = {}): NewConversationContact {
  return {
    id: 'c1',
    name: 'Ada Lovelace',
    phone: '+15550001111',
    wa_username: null,
    wa_user_id: null,
    avatar_url: undefined,
    ...overrides,
  }
}

function Harness({ onConversationReady }: { onConversationReady: (id: string) => void }) {
  const [open, setOpen] = useState(true)
  return (
    <NewConversationDialog
      open={open}
      onOpenChange={setOpen}
      onConversationReady={onConversationReady}
    />
  )
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.createClient.mockReturnValue({})
  mocks.searchContacts.mockReset()
  mocks.findConversation.mockReset()
  mocks.sendTemplate.mockReset()
  mocks.toastLoading.mockReset()
  mocks.toastLoading.mockReturnValue('toast-1')
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
  vi.unstubAllGlobals()
})

describe('NewConversationDialog', () => {
  it('loads contacts with display-safe labels, unnamed fallback and limit hint', async () => {
    const contacts = [
      contact(),
      contact({
        id: 'c2',
        name: '123456789012345@lid',
        phone: '',
        wa_username: 'sweta_wa',
      }),
      contact({
        id: 'c3',
        name: undefined,
        phone: '',
        wa_username: null,
        wa_user_id: null,
      }),
      contact({
        id: 'c4',
        name: 'Grace Hopper',
        phone: '',
        wa_username: 'grace_wa',
      }),
      ...Array.from({ length: 46 }, (_, i) =>
        contact({ id: `extra-${i}`, name: `Extra ${i}`, phone: '' }),
      ),
    ]
    mocks.searchContacts.mockResolvedValue(contacts)
    renderWithIntl(<Harness onConversationReady={vi.fn()} />)

    expect(screen.getByText('New message')).toBeTruthy()
    expect(
      screen.getByText(
        'Choose a contact. If you already have a conversation with them, it opens. Otherwise, send an approved template to start one.',
      ),
    ).toBeTruthy()
    expect(await screen.findByText('Ada Lovelace')).toBeTruthy()
    expect(screen.getByText('+15550001111')).toBeTruthy()
    expect(screen.getByText('@sweta_wa')).toBeTruthy()
    expect(screen.getByText('Grace Hopper')).toBeTruthy()
    expect(screen.getByText('@grace_wa')).toBeTruthy()
    expect(screen.getByText('Unnamed contact')).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getByText('Showing up to 50 contacts. Search to narrow the list.')).toBeTruthy()
    expect(mocks.searchContacts).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      '',
    )
  })

  it('debounces search and shows the no-matches empty state', async () => {
    mocks.searchContacts.mockImplementation(async (_db, _acct, search: string) =>
      search ? [] : [contact()],
    )
    renderWithIntl(<Harness onConversationReady={vi.fn()} />)
    await screen.findByText('Ada Lovelace')

    fireEvent.change(screen.getByLabelText('Search by name or phone'), {
      target: { value: 'zzz' },
    })
    expect(await screen.findByText('No contacts match your search')).toBeTruthy()
    expect(screen.getByText('Try a different name or phone number.')).toBeTruthy()
    expect(mocks.searchContacts).toHaveBeenLastCalledWith(
      expect.anything(),
      'acct-1',
      'zzz',
    )
  })

  it('shows the no-contacts empty state', async () => {
    mocks.searchContacts.mockResolvedValue([])
    renderWithIntl(<Harness onConversationReady={vi.fn()} />)

    expect(await screen.findByText('No contacts yet')).toBeTruthy()
    expect(
      screen.getByText('Add or import contacts on the Contacts page, then come back here.'),
    ).toBeTruthy()
  })

  it('shows a load error and retries', async () => {
    mocks.searchContacts
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([contact()])
    renderWithIntl(<Harness onConversationReady={vi.fn()} />)

    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText("Couldn't load contacts")).toBeTruthy()
    expect(consoleErrorSpy).toHaveBeenCalled()

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ada Lovelace')).toBeTruthy()
    expect(mocks.searchContacts).toHaveBeenCalledTimes(2)
  })

  it('opens an existing conversation immediately', async () => {
    mocks.searchContacts.mockResolvedValue([contact()])
    mocks.findConversation.mockResolvedValue('conv-5')
    const onReady = vi.fn()
    renderWithIntl(<Harness onConversationReady={onReady} />)

    fireEvent.click(await screen.findByRole('button', { name: /Ada Lovelace/ }))
    await waitFor(() => expect(onReady).toHaveBeenCalledWith('conv-5'))
    expect(mocks.findConversation).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'c1',
    )
    await waitFor(() => expect(screen.queryByText('New message')).toBeNull())
    expect(screen.queryByText('Template picker open')).toBeNull()
  })

  it('reports lookup failures without closing the dialog', async () => {
    mocks.searchContacts.mockResolvedValue([contact()])
    mocks.findConversation.mockRejectedValue(new Error('offline'))
    const onReady = vi.fn()
    renderWithIntl(<Harness onConversationReady={onReady} />)

    fireEvent.click(await screen.findByRole('button', { name: /Ada Lovelace/ }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn't check for an existing conversation. Try again.",
      ),
    )
    expect(onReady).not.toHaveBeenCalled()
    expect(screen.getByText('New message')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Ada Lovelace/ }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('starts a new conversation by sending a template to the picked contact', async () => {
    mocks.searchContacts.mockResolvedValue([contact()])
    mocks.findConversation.mockResolvedValue(null)
    mocks.sendTemplate.mockResolvedValue({ ok: true, conversationId: 'conv-9' })
    const onReady = vi.fn()
    renderWithIntl(<Harness onConversationReady={onReady} />)

    fireEvent.click(await screen.findByRole('button', { name: /Ada Lovelace/ }))
    expect(await screen.findByText('Template picker open')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('New message')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Pick welcome' }))
    await waitFor(() => expect(onReady).toHaveBeenCalledWith('conv-9'))

    expect(mocks.toastLoading).toHaveBeenCalledWith('Sending template…')
    expect(mocks.sendTemplate).toHaveBeenCalledWith(
      'c1',
      { name: 'welcome', language: 'en_US' },
      { body: ['Ada'], headerText: '', buttonParams: {} },
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Template "welcome" sent', {
      id: 'toast-1',
    })
  })

  it('surfaces template send failures without opening the conversation', async () => {
    mocks.searchContacts.mockResolvedValue([contact()])
    mocks.findConversation.mockResolvedValue(null)
    mocks.sendTemplate
      .mockResolvedValueOnce({ ok: false, reason: 'bad params' })
      .mockRejectedValueOnce(new Error('offline'))
    const onReady = vi.fn()
    renderWithIntl(<Harness onConversationReady={onReady} />)

    fireEvent.click(await screen.findByRole('button', { name: /Ada Lovelace/ }))
    await screen.findByText('Template picker open')

    fireEvent.click(screen.getByRole('button', { name: 'Pick welcome' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn't send the template: bad params",
        { id: 'toast-1' },
      ),
    )
    expect(onReady).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Pick welcome' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn't send the template: offline",
        { id: 'toast-1' },
      ),
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
  })

  it('closes the dialog from the cancel button and resets the search', async () => {
    mocks.searchContacts.mockResolvedValue([contact()])
    renderWithIntl(<Harness onConversationReady={vi.fn()} />)
    await screen.findByText('Ada Lovelace')

    fireEvent.change(screen.getByLabelText('Search by name or phone'), {
      target: { value: 'ada' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText('New message')).toBeNull())
  })
})
