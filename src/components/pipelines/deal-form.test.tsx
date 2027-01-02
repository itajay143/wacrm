// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor, within } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import type { Contact, Deal, PipelineStage, Profile } from '@/types'
import { DealForm } from './deal-form'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  accountId: 'acct-1' as string | null,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: mocks.accountId, defaultCurrency: 'USD' }),
}))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

const stages = [
  { id: 's1', pipeline_id: 'p1', name: 'Lead', color: '#3b82f6', position: 1 },
  { id: 's2', pipeline_id: 'p1', name: 'Won', color: '#22c55e', position: 2 },
] as PipelineStage[]

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'c1',
    user_id: 'user-1',
    account_id: 'acct-1',
    phone: '+15550001111',
    name: 'Ada Lovelace',
    wa_username: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as Contact
}

const contacts: Contact[] = [
  contact(),
  contact({
    id: 'c2',
    name: '123456789012345@lid',
    phone: '+15550002222',
  }),
  contact({ id: 'c3', name: undefined, phone: '', wa_username: null }),
]

const profiles = [
  { id: 'u1', full_name: 'Grace Agent', email: 'grace@example.test' },
  { id: 'u2', full_name: null, email: 'no-name@example.test' },
] as Profile[]

function deal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: 'deal-1',
    user_id: 'user-1',
    account_id: 'acct-1',
    pipeline_id: 'p1',
    stage_id: 's1',
    title: 'Renewal',
    value: 1200,
    currency: 'USD',
    status: 'open',
    contact_id: 'c1',
    contact: contacts[0],
    assigned_to: null,
    notes: 'Existing note',
    expected_close_date: '2027-02-15',
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as unknown as Deal
}

interface SetupOptions {
  contacts?: Contact[]
  profiles?: Profile[]
  linkedConversation?: { id: string } | null
  dealWriteError?: { message: string } | null
  dealDeleteError?: { message: string } | null
  session?: { user: { id: string } } | null
}

function setup(options: SetupOptions = {}) {
  const supabase = createSupabaseMock({
    session: options.session === undefined ? { user: { id: 'user-1' } } : options.session,
    resolve: (call: QueryCall) => {
      if (call.table === 'profiles') {
        return { data: options.profiles ?? profiles, error: null }
      }
      if (call.table === 'contacts') {
        return { data: options.contacts ?? contacts, error: null }
      }
      if (call.table === 'conversations') {
        return { data: options.linkedConversation ?? null, error: null }
      }
      if (call.table === 'deals') {
        if (hasOp(call, 'delete')) return { data: null, error: options.dealDeleteError ?? null }
        if (hasOp(call, 'insert') || hasOp(call, 'update')) {
          return { data: null, error: options.dealWriteError ?? null }
        }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.accountId = 'acct-1'
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DealForm', () => {
  it('exposes accessible names for every form field', async () => {
    setup()
    renderWithIntl(
      <DealForm
        open
        onOpenChange={vi.fn()}
        pipelineId="p1"
        stages={stages}
        onSaved={vi.fn()}
      />,
    )
    expect(await screen.findByText('New Deal')).toBeTruthy()
    expect(await screen.findByRole('option', { name: 'Ada Lovelace' })).toBeTruthy()

    expect(screen.getByLabelText('Title')).toBe(screen.getByPlaceholderText('Deal title'))
    expect(screen.getByLabelText('Search contacts by name or phone')).toBeTruthy()
    expect(screen.getByLabelText('Contact')).toBeTruthy()
    expect(screen.getByLabelText('Value')).toBe(screen.getByPlaceholderText('0'))
    expect(screen.getByLabelText('Currency')).toBeTruthy()
    expect(screen.getByLabelText('Expected Close Date')).toBeTruthy()
    expect(screen.getByLabelText('Stage')).toBeTruthy()
    expect(screen.getByLabelText('Assigned To')).toBeTruthy()
    expect(screen.getByLabelText('Notes')).toBe(screen.getByPlaceholderText('Add notes...'))
  })

  it('creates a deal with display-safe contact options and profile assignees', async () => {
    const supabase = setup()
    const onOpenChange = vi.fn()
    const onSaved = vi.fn()
    renderWithIntl(
      <DealForm
        open
        onOpenChange={onOpenChange}
        pipelineId="p1"
        stages={stages}
        onSaved={onSaved}
      />,
    )

    expect(await screen.findByText('New Deal')).toBeTruthy()
    expect(await screen.findByRole('option', { name: 'Ada Lovelace' })).toBeTruthy()
    expect(screen.getByRole('option', { name: '+15550002222' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Unknown contact' })).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(await screen.findByRole('option', { name: 'Grace Agent' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'no-name@example.test' })).toBeTruthy()

    const createButton = screen.getByRole('button', { name: 'Create Deal' }) as HTMLButtonElement
    expect(createButton.disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('Deal title'), {
      target: { value: '  New logo  ' },
    })
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '2500' } })
    fireEvent.change(screen.getByPlaceholderText('Add notes...'), {
      target: { value: '  Called today  ' },
    })
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[]
    const contactSelect = selects.find((s) =>
      Array.from(s.options).some((o) => o.value === 'c2'),
    )!
    fireEvent.change(contactSelect, { target: { value: 'c2' } })
    const stageSelect = selects.find((s) =>
      Array.from(s.options).some((o) => o.value === 's2'),
    )!
    fireEvent.change(stageSelect, { target: { value: 's2' } })
    const assigneeSelect = selects.find((s) =>
      Array.from(s.options).some((o) => o.value === 'u1'),
    )!
    fireEvent.change(assigneeSelect, { target: { value: 'u1' } })

    expect((screen.getByRole('button', { name: 'Create Deal' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Create Deal' }))

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Deal created'))
    const insert = supabase.calls.find(
      (call) => call.table === 'deals' && hasOp(call, 'insert'),
    )
    expect(findOp(insert!, 'insert')!.args[0]).toEqual({
      title: 'New logo',
      value: 2500,
      currency: 'USD',
      contact_id: 'c2',
      pipeline_id: 'p1',
      stage_id: 's2',
      assigned_to: 'u1',
      notes: 'Called today',
      expected_close_date: null,
      user_id: 'user-1',
      account_id: 'acct-1',
      status: 'open',
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onSaved).toHaveBeenCalled()
  })

  it('prefills an existing deal, links the conversation and saves changes', async () => {
    const supabase = setup({ linkedConversation: { id: 'conv-9' } })
    const onOpenChange = vi.fn()
    const onSaved = vi.fn()
    renderWithIntl(
      <DealForm
        open
        onOpenChange={onOpenChange}
        deal={deal()}
        pipelineId="p1"
        stages={stages}
        onSaved={onSaved}
      />,
    )

    expect(await screen.findByText('Edit Deal')).toBeTruthy()
    expect((screen.getByPlaceholderText('Deal title') as HTMLInputElement).value).toBe(
      'Renewal',
    )
    expect((screen.getByPlaceholderText('0') as HTMLInputElement).value).toBe('1200')
    expect((screen.getByPlaceholderText('Add notes...') as HTMLTextAreaElement).value).toBe(
      'Existing note',
    )
    const link = await screen.findByRole('link', { name: 'Link to Conversation' })
    expect(link.getAttribute('href')).toBe('/inbox?c=conv-9')
    const conversationCall = supabase.calls.find((call) => call.table === 'conversations')
    expect(hasOp(conversationCall!, 'eq', 'contact_id', 'c1')).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('Deal title'), {
      target: { value: 'Renewal 2027' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Deal updated'))
    const update = supabase.calls.find(
      (call) => call.table === 'deals' && hasOp(call, 'update'),
    )
    expect(findOp(update!, 'update')!.args[0]).toMatchObject({
      title: 'Renewal 2027',
      value: 1200,
      contact_id: 'c1',
      stage_id: 's1',
      expected_close_date: '2027-02-15',
      notes: 'Existing note',
    })
    expect(hasOp(update!, 'eq', 'id', 'deal-1')).toBe(true)
    expect(onSaved).toHaveBeenCalled()
  })

  it('marks a deal won and reopens it', async () => {
    const supabase = setup()
    const onOpenChange = vi.fn()
    const onSaved = vi.fn()
    const { rerender } = renderWithIntl(
      <DealForm
        open
        onOpenChange={onOpenChange}
        deal={deal()}
        pipelineId="p1"
        stages={stages}
        onSaved={onSaved}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: /Mark as Won/ }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Marked as won'))
    const update = supabase.calls.find(
      (call) => call.table === 'deals' && hasOp(call, 'update'),
    )
    expect(findOp(update!, 'update')!.args[0]).toEqual({ status: 'won' })
    expect(onSaved).toHaveBeenCalledTimes(1)

    rerender(
      <DealForm
        open
        onOpenChange={onOpenChange}
        deal={deal({ status: 'won' })}
        pipelineId="p1"
        stages={stages}
        onSaved={onSaved}
      />,
    )
    expect(
      (screen.getByRole('button', { name: /Mark as Won/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Reopen deal' }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Deal reopened'))
    expect(onSaved).toHaveBeenCalledTimes(2)
  })

  it('deletes only after confirmation', async () => {
    const supabase = setup()
    const onOpenChange = vi.fn()
    const onSaved = vi.fn()
    renderWithIntl(
      <DealForm
        open
        onOpenChange={onOpenChange}
        deal={deal()}
        pipelineId="p1"
        stages={stages}
        onSaved={onSaved}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: /Delete Deal/ }))
    const prompt = screen.getByText('Delete this deal?').parentElement!
    fireEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Delete this deal?')).toBeNull()
    expect(
      supabase.calls.find((call) => call.table === 'deals' && hasOp(call, 'delete')),
    ).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: /Delete Deal/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Deal deleted'))
    const del = supabase.calls.find(
      (call) => call.table === 'deals' && hasOp(call, 'delete'),
    )
    expect(hasOp(del!, 'eq', 'id', 'deal-1')).toBe(true)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onSaved).toHaveBeenCalled()
  })

  it('surfaces create, update, status and delete failures', async () => {
    const supabase = setup({ dealWriteError: { message: 'nope' } })
    const onSaved = vi.fn()
    const { unmount } = renderWithIntl(
      <DealForm
        open
        onOpenChange={vi.fn()}
        deal={deal()}
        pipelineId="p1"
        stages={stages}
        onSaved={onSaved}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Save Changes' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Failed to save deal'))
    fireEvent.click(screen.getByRole('button', { name: /Mark as Lost/ }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to update deal status'),
    )
    unmount()

    supabase.calls.length = 0
    const second = setup({ dealWriteError: { message: 'nope' } })
    const create = renderWithIntl(
      <DealForm
        open
        onOpenChange={vi.fn()}
        pipelineId="p1"
        stages={stages}
        onSaved={onSaved}
      />,
    )
    fireEvent.change(await screen.findByPlaceholderText('Deal title'), {
      target: { value: 'Fail deal' },
    })
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[]
    const contactSelect = selects.find((s) =>
      Array.from(s.options).some((o) => o.value === 'c1'),
    )!
    fireEvent.change(contactSelect, { target: { value: 'c1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create Deal' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Failed to create deal'))
    expect(
      second.calls.find((call) => call.table === 'deals' && hasOp(call, 'insert')),
    ).toBeTruthy()
    create.unmount()
  })

  it('surfaces delete failures and guards create against missing account or session', async () => {
    setup({ dealDeleteError: { message: 'nope' } })
    const first = renderWithIntl(
      <DealForm
        open
        onOpenChange={vi.fn()}
        deal={deal()}
        pipelineId="p1"
        stages={stages}
        onSaved={vi.fn()}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: /Delete Deal/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Failed to delete deal'))
    first.unmount()

    setup()
    const { rerender } = renderWithIntl(
      <DealForm
        open
        onOpenChange={vi.fn()}
        pipelineId="p1"
        stages={stages}
        onSaved={vi.fn()}
      />,
    )
    fireEvent.change(await screen.findByPlaceholderText('Deal title'), {
      target: { value: 'No account' },
    })
    await screen.findByRole('option', { name: 'Ada Lovelace' })
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[]
    const contactSelect = selects.find((s) =>
      Array.from(s.options).some((o) => o.value === 'c1'),
    )!
    fireEvent.change(contactSelect, { target: { value: 'c1' } })
    mocks.accountId = null
    rerender(
      <DealForm
        open
        onOpenChange={vi.fn()}
        pipelineId="p1"
        stages={stages}
        onSaved={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Create Deal' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Your profile is not linked to an account.',
      ),
    )
    rerender(
      <DealForm
        open={false}
        onOpenChange={vi.fn()}
        pipelineId="p1"
        stages={stages}
        onSaved={vi.fn()}
      />,
    )

    mocks.accountId = 'acct-1'
    setup({ session: null })
    renderWithIntl(
      <DealForm
        open
        onOpenChange={vi.fn()}
        pipelineId="p1"
        stages={stages}
        onSaved={vi.fn()}
      />,
    )
    fireEvent.change(await screen.findByPlaceholderText('Deal title'), {
      target: { value: 'No session' },
    })
    await screen.findByRole('option', { name: 'Ada Lovelace' })
    const secondSelects = screen.getAllByRole('combobox') as HTMLSelectElement[]
    const secondContactSelect = secondSelects.find((s) =>
      Array.from(s.options).some((o) => o.value === 'c1'),
    )!
    fireEvent.change(secondContactSelect, { target: { value: 'c1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create Deal' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Not signed in'))
  })
})
