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
import { ContactSidebar } from './contact-sidebar'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  useAuth: vi.fn(),
  deleteContactTag: vi.fn(),
  addContactTag: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: mocks.useAuth }))
vi.mock('@/lib/contacts/tag-api', () => ({
  addContactTag: mocks.addContactTag,
  deleteContactTag: mocks.deleteContactTag,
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
  accountRole?: string | null
  accountId?: string | null
  notesError?: unknown
  notes?: Array<{ id: string; note_text: string; created_at: string }>
  deals?: Array<Record<string, unknown>>
  tags?: Array<Record<string, unknown>>
  contactTags?: Array<Record<string, unknown>>
  insertError?: unknown
  insertData?: Record<string, unknown>
}

function setup(options: HarnessOptions = {}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall): QueryResult => {
      if (call.table === 'deals') return { data: options.deals ?? [], error: null }
      if (call.table === 'contact_notes') {
        if (call.ops.some((op) => op.method === 'insert')) {
          if (options.insertError) return { data: null, error: options.insertError }
          return { data: options.insertData ?? { id: 'note-new', note_text: 'New note', created_at: '2027-01-01T11:00:00.000Z' }, error: null }
        }
        return { data: options.notes ?? [], error: options.notesError ?? null }
      }
      if (call.table === 'tags') return { data: options.tags ?? [], error: null }
      if (call.table === 'contact_tags') return { data: options.contactTags ?? [], error: null }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  mocks.useAuth.mockReturnValue({
    accountId: options.accountId === undefined ? 'acct-1' : options.accountId,
    accountRole: options.accountRole === undefined ? 'admin' : options.accountRole,
  })
  return supabase
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.useAuth.mockReset()
  mocks.deleteContactTag.mockReset()
  mocks.addContactTag.mockReset()
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => {}) },
    configurable: true,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ContactSidebar', () => {
  it('shows the empty selection state without a contact', () => {
    setup()
    renderWithIntl(<ContactSidebar contact={null} />)
    expect(screen.getByText('Select a conversation')).toBeTruthy()
  })

  it('renders a LID-only contact with its username handle and never leaks the raw LID', async () => {
    setup()
    const contact = makeContact({
      name: '123456789012345@lid',
      phone: '',
      wa_lid: '123456789012345@lid',
      wa_username: 'sweta_wa',
    })
    renderWithIntl(<ContactSidebar contact={contact} />)

    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('@sweta_wa')
    const handleButton = screen.getAllByText('@sweta_wa').find((el) => el.closest('button'))
    expect(handleButton).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()

    await act(async () => {
      fireEvent.click(handleButton!.closest('button')!)
    })
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('@sweta_wa')
  })

  it('shows the unnamed and no-phone fallbacks for a contact with no identity', () => {
    setup()
    renderWithIntl(
      <ContactSidebar contact={makeContact({ name: undefined, phone: '' })} />,
    )

    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Unnamed contact')
    expect(screen.getByText('No phone number')).toBeTruthy()
    fireEvent.click(screen.getByText('No phone number').closest('button')!)
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
  })

  it('renders deals, tags and notes and toasts when loading notes fails', async () => {
    setup({
      deals: [
        {
          id: 'deal-1',
          title: 'Website redesign',
          value: 1200,
          currency: 'USD',
          stage: { name: 'Proposal', color: '#22c55e' },
        },
      ],
      tags: [{ id: 'tag-1', name: 'VIP', color: '#f59e0b' }],
      contactTags: [
        { id: 'ct-1', tag_id: 'tag-1', tags: { id: 'tag-1', name: 'VIP', color: '#f59e0b' } },
      ],
      notesError: { message: 'denied' },
    })
    renderWithIntl(<ContactSidebar contact={makeContact()} />)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not load notes.'))
    expect(screen.getByText('Website redesign')).toBeTruthy()
    expect(screen.getByText('USD1,200')).toBeTruthy()
    expect(screen.getByText('Proposal')).toBeTruthy()
    expect(screen.getByText('VIP')).toBeTruthy()
  })

  it('adds a note through Supabase and shows the saved note', async () => {
    setup()
    renderWithIntl(<ContactSidebar contact={makeContact()} />)
    await screen.findByText('No deals')

    const textarea = screen.getByPlaceholderText('Add a note...')
    expect(screen.getByLabelText('Add a note...')).toBe(textarea)
    fireEvent.change(textarea, { target: { value: 'Follow up next week' } })
    const addButton = screen.getByPlaceholderText('Add a note...')
      .parentElement!.querySelector('button') as HTMLButtonElement
    expect(screen.getByRole('button', { name: 'Add note' })).toBe(addButton)
    expect(addButton.disabled).toBe(false)

    await act(async () => {
      fireEvent.click(addButton)
    })
    await waitFor(() => expect(screen.getByText('New note')).toBeTruthy())
    expect(textarea).toHaveProperty('value', '')
  })

  it('toasts when adding a note fails or the account is missing', async () => {
    setup({ insertError: { message: 'insert failed' } })
    const first = renderWithIntl(<ContactSidebar contact={makeContact()} />)
    await screen.findByText('No deals')
    fireEvent.change(screen.getByPlaceholderText('Add a note...'), {
      target: { value: 'Will fail' },
    })
    const addButton = screen.getByPlaceholderText('Add a note...')
      .parentElement!.querySelector('button') as HTMLButtonElement
    await act(async () => {
      fireEvent.click(addButton)
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not add note.'))
    first.unmount()

    vi.mocked(toast.error).mockClear()
    setup({ accountId: null })
    renderWithIntl(<ContactSidebar contact={makeContact()} />)
    await screen.findByText('No deals')
    fireEvent.change(screen.getByPlaceholderText('Add a note...'), {
      target: { value: 'No account' },
    })
    const addButton2 = screen.getByPlaceholderText('Add a note...')
      .parentElement!.querySelector('button') as HTMLButtonElement
    await act(async () => {
      fireEvent.click(addButton2)
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not add note.'))
  })

  it('removes an assigned tag and hides write controls for viewers', async () => {
    setup({
      tags: [{ id: 'tag-1', name: 'VIP', color: '#f59e0b' }],
      contactTags: [
        { id: 'ct-1', tag_id: 'tag-1', tags: { id: 'tag-1', name: 'VIP', color: '#f59e0b' } },
      ],
    })
    const first = renderWithIntl(<ContactSidebar contact={makeContact()} />)
    await screen.findByText('VIP')
    const remove = screen.getByRole('button', { name: 'Remove VIP' })
    await act(async () => {
      fireEvent.click(remove)
    })
    expect(mocks.deleteContactTag).toHaveBeenCalledWith('contact-1', 'tag-1')
    first.unmount()

    setup({ accountRole: 'viewer' })
    renderWithIntl(<ContactSidebar contact={makeContact()} />)
    await screen.findByText('No deals')
    expect(screen.queryByPlaceholderText('Add a note...')).toBeNull()
    expect(screen.queryByText('Add tags')).toBeNull()
  })

  it('keeps the inserted note payload scoped to the contact and account', async () => {
    const supabase = setup()
    renderWithIntl(<ContactSidebar contact={makeContact()} />)
    await screen.findByText('No deals')
    fireEvent.change(screen.getByPlaceholderText('Add a note...'), {
      target: { value: '  Trimmed note  ' },
    })
    const addButton = screen.getByPlaceholderText('Add a note...')
      .parentElement!.querySelector('button') as HTMLButtonElement
    await act(async () => {
      fireEvent.click(addButton)
    })
    const insertCall = supabase.calls.find(
      (call) => call.table === 'contact_notes' && call.ops.some((op) => op.method === 'insert'),
    )
    expect(findOp(insertCall!, 'insert')?.args[0]).toEqual({
      contact_id: 'contact-1',
      account_id: 'acct-1',
      user_id: 'user-1',
      note_text: 'Trimmed note',
    })
  })
})
