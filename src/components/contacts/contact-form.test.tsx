// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'

import { act, fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  type QueryCall,
  type QueryResult,
} from '@/test/supabase-mock'
import type { Contact } from '@/types'
import { ContactForm } from './contact-form'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  useAuth: vi.fn(),
  findExistingContact: vi.fn(),
  addContactTag: vi.fn(),
  deleteContactTag: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: mocks.useAuth }))
vi.mock('@/lib/contacts/tag-api', () => ({
  addContactTag: mocks.addContactTag,
  deleteContactTag: mocks.deleteContactTag,
}))
vi.mock('@/lib/contacts/dedupe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/contacts/dedupe')>()
  return { ...actual, findExistingContact: mocks.findExistingContact }
})
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))

function makeContact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'contact-1',
    user_id: 'user-1',
    account_id: 'acct-1',
    phone: '+15551234567',
    name: 'Ada Lovelace',
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

function setup(options: { updateError?: unknown; insertError?: unknown } = {}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall): QueryResult => {
      if (call.table === 'tags') return { data: [], error: null }
      if (call.table === 'contact_tags') return { data: [], error: null }
      if (call.table === 'contacts') {
        if (call.ops.some((op) => op.method === 'update')) {
          return { data: null, error: options.updateError ?? null }
        }
        if (call.ops.some((op) => op.method === 'insert')) {
          return {
            data: options.insertError ? null : { id: 'contact-new' },
            error: options.insertError ?? null,
          }
        }
      }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  mocks.useAuth.mockReturnValue({ accountId: 'acct-1' })
  return supabase
}

function setupCalls(supabase: ReturnType<typeof setup>) {
  return supabase.calls
}

function renderForm(options: {
  contact?: Contact | null
  onSaved?: () => void
  onOpenChange?: (open: boolean) => void
  onViewExisting?: (contactId: string) => void
} = {}) {
  const onSaved = options.onSaved ?? vi.fn<() => void>()
  const onOpenChange = options.onOpenChange ?? vi.fn<(open: boolean) => void>()
  const view = renderWithIntl(
    <ContactForm
      open
      onOpenChange={onOpenChange}
      contact={options.contact ?? null}
      onSaved={onSaved}
      onViewExisting={options.onViewExisting}
    />,
  )
  return { onSaved, onOpenChange, view }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.useAuth.mockReset()
  mocks.findExistingContact.mockReset()
  mocks.findExistingContact.mockResolvedValue(null)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ContactForm', () => {
  it('treats the phone as optional when editing a contact with a WhatsApp identity', async () => {
    const supabase = setup()
    const contact = makeContact({ name: 'Sweta', phone: '', wa_lid: '123@lid' })
    const { onSaved, onOpenChange } = renderForm({ contact })

    const phoneLabel = screen.getByText('Phone Number').parentElement!
    expect(phoneLabel.textContent).not.toContain('*')
    expect(
      screen.getByText('Optional — this contact is identified by its WhatsApp address'),
    ).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update|Create/ }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Contact updated successfully'))
    const updateCall = supabase.calls.find(
      (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'update'),
    )
    expect(findOp(updateCall!, 'update')?.args[0]).toMatchObject({
      name: 'Sweta',
      phone: '',
      email: null,
      company: null,
    })
    expect(onSaved).toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('requires a phone for contacts without a WhatsApp identity and for new contacts', async () => {
    setup()
    const first = renderForm({
      contact: makeContact({ name: 'Plain', phone: '', wa_username: null }),
    })
    expect(screen.getByText('Phone Number').parentElement!.textContent).toContain('*')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update|Create/ }))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Phone number is required'))
    first.view.unmount()

    vi.mocked(toast.error).mockClear()
    renderForm({ contact: null })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update|Create/ }))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Phone number is required'))
  })

  it('validates a changed phone and allows saving an unchanged digits-only phone', async () => {
    const supabase = setup()
    const contact = makeContact({ name: 'Ada', phone: '15551234567' })
    const { view } = renderForm({ contact })

    const phoneInput = screen.getByPlaceholderText('+1234567890')
    fireEvent.change(phoneInput, { target: { value: '4155551212' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update|Create/ }))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Include the country code — the number must start with + (e.g. +14155550123)',
      ),
    )
    expect(
      supabase.calls.some(
        (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'update'),
      ),
    ).toBe(false)

    fireEvent.change(phoneInput, { target: { value: '15551234567' } })
    fireEvent.change(screen.getByPlaceholderText('Jane Doe'), { target: { value: 'Ada L.' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update|Create/ }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Contact updated successfully'))
    expect(view.container).toBeTruthy()
  })

  it('creates a new contact with a valid international phone', async () => {
    const supabase = setup()
    const { onSaved } = renderForm({ contact: null })

    fireEvent.change(screen.getByPlaceholderText('Jane Doe'), { target: { value: 'New Lead' } })
    fireEvent.change(screen.getByPlaceholderText('+1234567890'), {
      target: { value: '+14155550123' },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update|Create/ }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Contact created successfully'))
    const insertCall = supabase.calls.find(
      (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'insert'),
    )
    expect(findOp(insertCall!, 'insert')?.args[0]).toMatchObject({
      user_id: 'user-1',
      account_id: 'acct-1',
      name: 'New Lead',
      phone: '+14155550123',
    })
    expect(onSaved).toHaveBeenCalled()
  })

  it('shows the duplicate notice with a display-safe name and links to the existing contact', async () => {
    const supabase = setup()
    mocks.findExistingContact.mockResolvedValue({
      id: 'contact-existing',
      phone: '+14155550123',
      name: '14155550123@lid',
    })
    const onViewExisting = vi.fn()
    renderForm({ contact: null, onViewExisting })

    const phoneInput = screen.getByPlaceholderText('+1234567890')
    fireEvent.change(phoneInput, { target: { value: '+14155550123' } })
    await act(async () => {
      fireEvent.blur(phoneInput)
    })
    const viewButton = await screen.findByRole('button', { name: 'View +14155550123' })
    fireEvent.click(viewButton)
    expect(onViewExisting).toHaveBeenCalledWith('contact-existing')

    const createButton = screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement
    expect(createButton.disabled).toBe(true)
    await act(async () => {
      fireEvent.click(createButton)
    })
    expect(
      setupCalls(supabase).some(
        (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'insert'),
      ),
    ).toBe(false)
  })

  it('does not prefill the name input with a raw LID name and saves it as null', async () => {
    const supabase = setup()
    const contact = makeContact({ name: '123456789012345@lid', phone: '', wa_lid: '123456789012345@lid' })
    renderForm({ contact })

    const nameInput = screen.getByPlaceholderText('Jane Doe') as HTMLInputElement
    expect(nameInput.value).toBe('')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Contact updated successfully'))
    const updateCall = supabase.calls.find(
      (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'update'),
    )
    expect(findOp(updateCall!, 'update')?.args[0]).toMatchObject({ name: null, phone: '' })
  })

  it('applies late-arriving contact tags without resetting fields the user is editing', async () => {
    const supabase = createSupabaseMock({
      resolve: (call: QueryCall): QueryResult => {
        if (call.table === 'tags') {
          return {
            data: [
              {
                id: 'tag-1',
                user_id: 'user-1',
                name: 'VIP',
                color: '#ff0000',
                created_at: '2027-01-01T10:00:00.000Z',
              },
            ],
            error: null,
          }
        }
        return { data: null, error: null }
      },
    })
    mocks.createClient.mockReturnValue(supabase.client)
    mocks.useAuth.mockReturnValue({ accountId: 'acct-1' })
    const contact = makeContact()
    const onSaved = vi.fn()
    const onOpenChange = vi.fn()
    const view = renderWithIntl(
      <ContactForm
        open
        onOpenChange={onOpenChange}
        contact={contact}
        contactTags={[]}
        onSaved={onSaved}
      />,
    )

    const vip = await screen.findByRole('button', { name: 'VIP' })
    expect(vip.className).not.toContain('ring-2')

    const nameInput = screen.getByLabelText('Name') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: 'Ada Edited' } })
    expect(nameInput.value).toBe('Ada Edited')

    // The parent loads a contact's tags after the dialog has opened. The
    // arriving prop must select the tag without wiping the edited name.
    view.rerender(
      <ContactForm
        open
        onOpenChange={onOpenChange}
        contact={contact}
        contactTags={[{ id: 'ct-1', contact_id: contact.id, tag_id: 'tag-1' }]}
        onSaved={onSaved}
      />,
    )

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'VIP' }).className).toContain('ring-2'),
    )
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Ada Edited')
  })

  it('surfaces update failures from Supabase', async () => {
    setup({ updateError: { message: 'permission denied' } })
    renderForm({ contact: makeContact() })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Update|Create/ }))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(toast.success).not.toHaveBeenCalled()
  })
})
