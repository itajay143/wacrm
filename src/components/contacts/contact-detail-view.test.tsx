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
import { ContactDetailView } from './contact-detail-view'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  useAuth: vi.fn(),
  sendContactTemplate: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: mocks.useAuth }))
vi.mock('@/lib/contacts/tag-api', () => ({
  addContactTag: vi.fn(),
  deleteContactTag: vi.fn(),
}))
vi.mock('@/lib/inbox/contact-template-send', () => ({
  sendContactTemplate: mocks.sendContactTemplate,
}))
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

interface HarnessOptions {
  contact?: Contact | null
  contactError?: unknown
  updateError?: unknown
  retryContact?: Contact | null
  notes?: unknown[]
}

function setup(options: HarnessOptions = {}) {
  const state = {
    contact: options.contact === undefined ? makeContact() : options.contact,
    firstLoadDone: false,
  }
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall): QueryResult => {
      if (call.table === 'contacts') {
        if (call.ops.some((op) => op.method === 'update')) {
          return { data: null, error: options.updateError ?? null }
        }
        if (call.ops.some((op) => op.method === 'maybeSingle')) {
          if (!state.firstLoadDone) {
            state.firstLoadDone = true
            if (options.contactError) return { data: null, error: options.contactError }
            if (options.retryContact) return { data: state.contact, error: null }
          } else if (options.retryContact !== undefined) {
            return { data: options.retryContact, error: null }
          }
          return { data: state.contact, error: null }
        }
      }
      if (call.table === 'deals') return { data: [], error: null }
      if (call.table === 'tags' || call.table === 'contact_tags') {
        return { data: [], error: null }
      }
      if (call.table === 'contact_notes') return { data: options.notes ?? [], error: null }
      if (call.table === 'custom_fields' || call.table === 'contact_custom_values') {
        return { data: [], error: null }
      }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  mocks.useAuth.mockReturnValue({ accountId: 'acct-1', defaultCurrency: 'USD' })
  return supabase
}

function renderDetail(contactId: string | null = 'contact-1') {
  const onOpenChange = vi.fn()
  const onUpdated = vi.fn()
  const view = renderWithIntl(
    <ContactDetailView
      open
      onOpenChange={onOpenChange}
      contactId={contactId}
      onUpdated={onUpdated}
    />,
  )
  return { view, onOpenChange, onUpdated }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.useAuth.mockReset()
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => {}) },
    configurable: true,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ContactDetailView', () => {
  it('associates detail labels and exposes accessible names for note controls', async () => {
    setup({
      notes: [
        {
          id: 'note-1',
          contact_id: 'contact-1',
          account_id: 'acct-1',
          user_id: 'user-1',
          note_text: 'Prefers morning calls',
          created_at: '2027-01-01T10:00:00.000Z',
        },
      ],
    })
    renderDetail()
    await waitFor(() => expect(screen.getByDisplayValue('Ada Lovelace')).toBeTruthy())

    expect(screen.getByLabelText('Name')).toBe(screen.getByDisplayValue('Ada Lovelace'))
    expect(screen.getByLabelText(/Phone/)).toBe(screen.getByDisplayValue('+15551234567'))
    expect(screen.getByLabelText('Email')).toBeTruthy()
    expect(screen.getByLabelText('Company')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Notes' }))
    expect(await screen.findByLabelText('Write a note...')).toBeTruthy()
    expect(await screen.findByText('Prefers morning calls')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Delete note' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add Note' })).toBeTruthy()
  })

  it('renders a LID-only contact safely and allows saving without a phone', async () => {
    const supabase = setup({
      contact: makeContact({
        name: '123456789012345@lid',
        phone: '',
        wa_lid: '123456789012345@lid',
        wa_username: 'sweta_wa',
      }),
    })
    const { onUpdated } = renderDetail()

    await waitFor(() => expect(screen.getAllByText('@sweta_wa').length).toBeGreaterThan(0))
    expect(screen.queryByText(/@lid/)).toBeNull()
    // Phone is optional for contacts with a WhatsApp identity — no required asterisk.
    expect(screen.getByText('Phone').textContent?.trim()).toBe('Phone')
    expect(
      screen.getByText('Optional — this contact is identified by its WhatsApp address'),
    ).toBeTruthy()
    // The raw routing address must not leak into the edit form either.
    expect((screen.getAllByRole('textbox')[0] as HTMLInputElement).value).toBe('')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Contact updated'))
    const updateCall = supabase.calls.find(
      (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'update'),
    )
    expect(findOp(updateCall!, 'update')?.args[0]).toMatchObject({
      name: null,
      phone: '',
      email: null,
      company: null,
    })
    expect(onUpdated).toHaveBeenCalled()
  })

  it('requires a phone for contacts without a WhatsApp identity', async () => {
    const supabase = setup({
      contact: makeContact({ name: 'Plain', phone: '', wa_lid: null, wa_username: null }),
    })
    renderDetail()

    await waitFor(() => expect(screen.getByText('Plain')).toBeTruthy())
    expect(screen.getByText('Phone').textContent).toContain('*')
    expect(screen.queryByText('Optional — this contact is identified by its WhatsApp address')).toBeNull()
    expect(screen.getByText('No phone number')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Phone number is required'))
    expect(
      supabase.calls.some(
        (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'update'),
      ),
    ).toBe(false)
  })

  it('validates a changed phone but accepts an unchanged digits-only number', async () => {
    setup({
      contact: makeContact({ name: 'Ada', phone: '15551234567' }),
    })
    renderDetail()
    await waitFor(() => expect(screen.getByDisplayValue('Ada')).toBeTruthy())

    const phoneInput = screen.getByDisplayValue('15551234567')
    fireEvent.change(phoneInput, { target: { value: '4155551212' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Include the country code — the number must start with + (e.g. +14155550123)',
      ),
    )

    fireEvent.change(phoneInput, { target: { value: '15551234567' } })
    fireEvent.change(screen.getByDisplayValue('Ada'), { target: { value: 'Ada L.' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Contact updated'))
  })

  it('shows a retryable load error and recovers on retry', async () => {
    setup({
      contactError: { message: 'boom' },
      retryContact: makeContact({ name: 'Recovered Contact' }),
    })
    renderDetail()

    await waitFor(() => expect(screen.getByText('Could not load contact.')).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    await waitFor(() => expect(screen.getByText('Recovered Contact')).toBeTruthy())
  })

  it('shows Contact not found when the row does not exist', async () => {
    setup({ contact: null })
    renderDetail()

    await waitFor(() => expect(screen.getByText('Contact not found')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('copies the display handle and toasts update failures', async () => {
    setup({
      contact: makeContact({
        name: undefined,
        phone: '',
        wa_lid: '123@lid',
        wa_username: 'sweta_wa',
      }),
      updateError: { message: 'denied' },
    })
    renderDetail()
    await waitFor(() => expect(screen.getAllByText('@sweta_wa').length).toBeGreaterThan(0))

    const copyButton = screen
      .getAllByText('@sweta_wa')
      .map((el) => el.closest('button'))
      .find((el) => el !== null)!
    await act(async () => {
      fireEvent.click(copyButton)
    })
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('@sweta_wa')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to update contact'))
  })
})
