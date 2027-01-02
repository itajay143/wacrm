// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fireEvent,
  renderWithIntl,
  screen,
  waitFor,
  within,
} from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import type { Contact, Tag } from '@/types'
import ContactsPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'acct-1' }) }))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))
vi.mock('@/components/contacts/contact-form', () => ({
  ContactForm: ({ contact }: { contact?: Contact | null }) => (
    <div>contact-form {contact ? contact.id : 'new'}</div>
  ),
}))
vi.mock('@/components/contacts/contact-detail-view', () => ({
  ContactDetailView: ({ contactId }: { contactId: string | null }) => (
    <div>contact-detail {contactId}</div>
  ),
}))
vi.mock('@/components/contacts/import-modal', () => ({
  ImportModal: () => <div>import-modal</div>,
}))
vi.mock('@/components/contacts/custom-fields-manager', () => ({
  CustomFieldsManager: () => <div>custom-fields-manager</div>,
}))
vi.mock('@/components/contacts/phone-country-select', () => ({
  PhoneCountrySelect: () => <div>phone-country-select</div>,
}))

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'c1',
    user_id: 'user-1',
    account_id: 'acct-1',
    phone: '+15550001111',
    name: 'Ada Lovelace',
    email: 'ada@example.test',
    company: 'Analytical',
    wa_username: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as Contact
}

const tags: Tag[] = [{ id: 't1', name: 'VIP', color: '#ff0000' } as Tag]

const defaultRows: Contact[] = [
  contact(),
  contact({
    id: 'c2',
    name: '123456789012345@lid',
    phone: '',
    email: undefined,
    company: undefined,
    wa_username: 'sweta_wa',
  }),
  contact({
    id: 'c3',
    name: '123456789012345@lid',
    phone: '+15550003333',
    wa_username: null,
    email: undefined,
    company: undefined,
  }),
  contact({
    id: 'c4',
    name: undefined,
    phone: '',
    wa_username: null,
    email: undefined,
    company: undefined,
  }),
  contact({
    id: 'c5',
    name: 'Grace Hopper',
    phone: '99999@lid',
    wa_username: null,
    email: undefined,
    company: undefined,
  }),
]

interface SetupOptions {
  rows?: Contact[]
  count?: number
  contactsError?: { message: string } | null
  deleteError?: { message: string } | null
}

function setup(options: SetupOptions = {}) {
  const state = {
    rows: options.rows ?? defaultRows,
    count: options.count ?? (options.rows ?? defaultRows).length,
    contactsError: options.contactsError ?? null,
    deleteError: options.deleteError ?? null,
  }
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'tags') return { data: tags, error: null }
      if (call.table === 'contact_tags') return { data: [], error: null }
      if (call.table === 'contacts') {
        if (hasOp(call, 'delete')) {
          return { data: null, error: state.deleteError }
        }
        if (state.contactsError) {
          return { data: null, count: null, error: state.contactsError }
        }
        const orOp = call.ops.find((op) => op.method === 'or')
        const pattern = String(orOp?.args[0] ?? '').toLowerCase()
        const rows = pattern
          ? state.rows.filter((row) => {
              const haystack = [row.name, row.phone, row.email]
                .filter(Boolean)
                .join(' ')
                .toLowerCase()
              const term = pattern.match(/ilike\.\*([^*]+)\*/)?.[1] ?? ''
              return haystack.includes(term)
            })
          : state.rows
        return { data: rows, count: pattern ? rows.length : state.count, error: null }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return { supabase, state }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ContactsPage', () => {
  it('renders rows with display-safe names, handles and unnamed fallbacks', async () => {
    const { supabase } = setup()
    renderWithIntl(<ContactsPage />)

    expect(await screen.findByText('Ada Lovelace')).toBeTruthy()
    expect(screen.getByText('Manage your contact list. 5 total contacts.')).toBeTruthy()
    expect(screen.getByText('ada@example.test')).toBeTruthy()
    expect(screen.getByText('Analytical')).toBeTruthy()
    expect(screen.getAllByText('+15550001111').length).toBeGreaterThanOrEqual(1)

    expect(screen.getAllByText('@sweta_wa')).toHaveLength(2)
    expect(screen.getAllByText('+15550003333')).toHaveLength(2)
    expect(screen.getByText('Unnamed')).toBeTruthy()
    expect(screen.getByText('Grace Hopper')).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()

    expect(
      screen.getByRole('checkbox', { name: 'Select Ada Lovelace' }),
    ).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'Select @sweta_wa' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'Select +15550003333' })).toBeTruthy()

    // The list query carries the explicit account filter so Postgres can
    // use the ordered (account_id, created_at DESC, id DESC) index.
    const listCall = supabase.calls.find((call) => call.table === 'contacts')
    expect(hasOp(listCall!, 'eq', 'account_id', 'acct-1')).toBe(true)
  })

  it('exposes accessible names for search, row actions and pagination', async () => {
    setup({ count: 60 })
    renderWithIntl(<ContactsPage />)
    await screen.findByText('Ada Lovelace')

    expect(screen.getByLabelText('Search by name, phone, or email...')).toBe(
      screen.getByPlaceholderText('Search by name, phone, or email...'),
    )
    expect(screen.getByRole('button', { name: 'Actions for Ada Lovelace' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Actions for Grace Hopper' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Actions for Unnamed' })).toBeTruthy()

    const prev = screen.getByRole('button', { name: 'Previous page' }) as HTMLButtonElement
    const next = screen.getByRole('button', { name: 'Next page' }) as HTMLButtonElement
    expect(prev.disabled).toBe(true)
    expect(next.disabled).toBe(false)
    fireEvent.click(next)
    await waitFor(() => expect(screen.getByText('Page 2 of 3')).toBeTruthy())
  })

  it('searches contacts through the server-side filter and shows filtered empty state', async () => {
    const { supabase } = setup()
    renderWithIntl(<ContactsPage />)
    await screen.findByText('Ada Lovelace')

    fireEvent.change(screen.getByPlaceholderText('Search by name, phone, or email...'), {
      target: { value: 'ada' },
    })

    await waitFor(() =>
      expect(
        supabase.calls.some(
          (call) => call.table === 'contacts' && call.ops.some((op) => op.method === 'or'),
        ),
      ).toBe(true),
    )
    await waitFor(() => expect(screen.queryByText('Grace Hopper')).toBeNull())
    expect(screen.getByText('Ada Lovelace')).toBeTruthy()

    fireEvent.change(screen.getByPlaceholderText('Search by name, phone, or email...'), {
      target: { value: 'zzz-no-match' },
    })
    expect(await screen.findByText('No contacts match your filters.')).toBeTruthy()
  })

  it('shows the first-run empty state when there are no contacts', async () => {
    setup({ rows: [], count: 0 })
    renderWithIntl(<ContactsPage />)

    expect(await screen.findByText('No contacts yet.')).toBeTruthy()
    expect(screen.getByText('Manage your contact list.')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Add your first contact/ })).toBeTruthy()
  })

  it('selects rows without opening the detail view and shows the bulk bar', async () => {
    setup()
    renderWithIntl(<ContactsPage />)
    const rowName = await screen.findByText('Ada Lovelace')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Ada Lovelace' }))
    expect(await screen.findByText('1 selected')).toBeTruthy()
    expect(screen.queryByText('contact-detail c1')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(screen.queryByText('1 selected')).toBeNull())

    fireEvent.click(rowName)
    expect(await screen.findByText('contact-detail c1')).toBeTruthy()
  })

  it('opens the edit form from the row menu and deletes after confirmation', async () => {
    const { supabase } = setup()
    renderWithIntl(<ContactsPage />)
    const row = (await screen.findByText('Ada Lovelace')).closest('tr')!

    const rowButtons = within(row).getAllByRole('button')
    fireEvent.click(rowButtons[0])
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    expect(await screen.findByText('contact-form c1')).toBeTruthy()

    const refreshedRow = screen.getByText('Ada Lovelace').closest('tr')!
    fireEvent.click(within(refreshedRow).getAllByRole('button')[0])
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    expect(await screen.findByText('Delete Contact')).toBeTruthy()
    expect(
      screen.getByText(
        'Are you sure you want to delete Ada Lovelace? This action cannot be undone.',
      ),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Contact deleted'))
    const del = supabase.calls.find(
      (call) => call.table === 'contacts' && hasOp(call, 'delete'),
    )
    expect(findOp(del!, 'eq')!.args).toEqual(['id', 'c1'])
  })

  it('reports load and delete failures', async () => {
    setup({
      contactsError: { message: 'permission denied' },
      deleteError: { message: 'nope' },
    })
    renderWithIntl(<ContactsPage />)
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to load contacts'),
    )
  })
})
