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
import { createSupabaseMock, hasOp, type QueryCall } from '@/test/supabase-mock'
import type { AccountMember, MessageTemplate } from '@/types'
import {
  AutomationBuilder,
  fromServerSteps,
  toApiSteps,
  type BuilderInitial,
  type BuilderStep,
} from './automation-builder'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

function template(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-1',
    account_id: 'acct-1',
    name: 'welcome',
    category: 'Marketing',
    language: 'en_US',
    header_type: 'text',
    header_content: 'Hello {{1}}',
    header_media_url: null,
    body_text: 'Hi {{1}}, welcome!',
    footer_text: null,
    buttons: [{ type: 'URL', text: 'Shop', url: 'https://shop.test/{{1}}' }],
    status: 'APPROVED',
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    user_id: 'user-1',
    ...overrides,
  } as unknown as MessageTemplate
}

const promo = template({
  id: 'tpl-2',
  name: 'promo',
  body_text: 'Buy {{1}} now',
  header_type: undefined,
  header_content: undefined,
  buttons: undefined,
})

const resources = {
  tags: [{ id: 't1', name: 'VIP', color: '#ff0000' }],
  templates: [template(), promo],
  customFields: [{ id: 'cf1', field_name: 'Plan' }],
  pipelines: [{ id: 'p1', name: 'Sales' }],
  stages: [{ id: 's1', name: 'Lead', pipeline_id: 'p1', position: 1 }],
  members: [
    { id: 'u1', full_name: 'Ada Agent', email: 'ada@example.test' },
  ] as unknown as AccountMember[],
}

interface SetupOptions {
  templates?: MessageTemplate[]
  saveResponse?: { status?: number; body?: unknown }
}

function setup(options: SetupOptions = {}) {
  const state = {
    saveResponse: options.saveResponse ?? {
      status: 200,
      body: { automation: { id: 'auto-1' } },
    },
    saves: [] as { url: string; method: string; body: unknown }[],
  }

  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'tags') return { data: resources.tags, error: null }
      if (call.table === 'message_templates') {
        return { data: options.templates ?? resources.templates, error: null }
      }
      if (call.table === 'custom_fields') return { data: resources.customFields, error: null }
      if (call.table === 'pipelines') return { data: resources.pipelines, error: null }
      if (call.table === 'pipeline_stages') return { data: resources.stages, error: null }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url === '/api/account/members') {
      return jsonResponse({ members: resources.members })
    }
    if (url === '/api/automations' || url.startsWith('/api/automations/')) {
      state.saves.push({
        url,
        method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      return jsonResponse(
        state.saveResponse.body,
        state.saveResponse.status ?? 200,
      )
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { supabase, state, fetchMock }
}

function baseInitial(overrides: Partial<BuilderInitial> = {}): BuilderInitial {
  return {
    name: 'Welcome flow',
    description: '',
    trigger_type: 'new_message_received',
    trigger_config: {},
    is_active: true,
    steps: [],
    ...overrides,
  }
}

async function renderBuilder(initial: BuilderInitial = baseInitial()) {
  const utils = renderWithIntl(<AutomationBuilder initial={initial} />)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return utils
}

async function pickStep(label: string, buttonIndex = 0) {
  const buttons = screen.getAllByRole('button', { name: 'Add step' })
  fireEvent.click(buttons[buttonIndex])
  fireEvent.click(await screen.findByRole('menuitem', { name: label }))
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
  mocks.replace.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('automation builder serialization helpers', () => {
  it('toApiSteps strips client ids and only keeps branches for conditions', () => {
    const steps: BuilderStep[] = [
      {
        cid: 'c1',
        id: 's1',
        step_type: 'send_message',
        step_config: { text: 'Hi' },
      },
      {
        cid: 'c2',
        step_type: 'condition',
        step_config: { subject: 'tag_presence', operand: 't1', value: '' },
        branches: {
          yes: [{ cid: 'c3', id: 's3', step_type: 'add_tag', step_config: { tag_id: 't1' } }],
          no: [{ cid: 'c4', step_type: 'wait', step_config: { amount: 1, unit: 'hours' } }],
        },
      },
    ]

    const api = toApiSteps(steps)
    expect(api[0]).toEqual({
      id: 's1',
      step_type: 'send_message',
      step_config: { text: 'Hi' },
    })
    expect('cid' in api[0]).toBe(false)
    expect(api[1].branches?.yes).toEqual([
      { id: 's3', step_type: 'add_tag', step_config: { tag_id: 't1' }, branches: undefined },
    ])
    expect(api[1].branches?.no).toEqual([
      { step_type: 'wait', step_config: { amount: 1, unit: 'hours' }, branches: undefined },
    ])
  })

  it('fromServerSteps assigns client ids and defaults condition branches', () => {
    const steps = fromServerSteps([
      {
        id: 's1',
        step_type: 'send_message',
        step_config: { text: 'Hi' },
        branches: { yes: [], no: [] },
      },
      {
        id: 's2',
        step_type: 'condition',
        step_config: { subject: 'tag_presence', operand: 't1', value: '' },
        branches: {
          yes: [
            { id: 's3', step_type: 'add_tag', step_config: { tag_id: 't1' }, branches: { yes: [], no: [] } },
          ],
          no: [],
        },
      },
      {
        id: 's4',
        step_type: 'condition',
        step_config: {},
        branches: undefined as never,
      },
    ])

    expect(steps[0].cid).toMatch(/^c_/)
    expect(steps[0].id).toBe('s1')
    expect(steps[0].branches).toBeUndefined()
    expect(steps[1].branches?.yes[0].id).toBe('s3')
    expect(steps[1].branches?.yes[0].cid).toMatch(/^c_/)
    expect(steps[1].branches?.no).toEqual([])
    expect(steps[2].branches).toEqual({ yes: [], no: [] })
    expect(steps[1].cid).not.toBe(steps[0].cid)
  })
})

describe('AutomationBuilder', () => {
  it('renders the create header, navigates back, and loads approved local templates', async () => {
    const { supabase } = setup()
    await renderBuilder()

    expect(screen.getByPlaceholderText('Untitled automation')).toBeTruthy()
    expect((screen.getByPlaceholderText('Untitled automation') as HTMLInputElement).value).toBe(
      'Welcome flow',
    )
    expect(screen.getByRole('button', { name: 'Save Draft' })).toBeTruthy()
    expect(screen.getByText('New Message Received')).toBeTruthy()

    const templateQuery = supabase.calls.find((call) => call.table === 'message_templates')
    expect(hasOp(templateQuery!, 'eq', 'status', 'APPROVED')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Back to automations' }))
    expect(mocks.push).toHaveBeenCalledWith('/automations')
  })

  it('adds a step, edits it, toggles active and POSTs a new automation', async () => {
    const { state } = setup()
    await renderBuilder()

    fireEvent.change(screen.getByPlaceholderText('Untitled automation'), {
      target: { value: 'Welcome flow' },
    })
    fireEvent.click(screen.getByRole('switch', { name: 'Active' }))

    await pickStep('Send Message')
    const textarea = await screen.findByPlaceholderText('Hi! Thanks for reaching out…')
    fireEvent.change(textarea, { target: { value: 'Hello there!' } })
    expect(screen.getAllByText('Hello there!').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect(state.saves[0].url).toBe('/api/automations')
    expect(state.saves[0].method).toBe('POST')
    expect(state.saves[0].body).toEqual({
      name: 'Welcome flow',
      description: null,
      trigger_type: 'new_message_received',
      trigger_config: {},
      is_active: false,
      steps: [
        {
          id: expect.any(String),
          step_type: 'send_message',
          step_config: { text: 'Hello there!' },
        },
      ],
    })
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Automation created'),
    )
    expect(mocks.replace).toHaveBeenCalledWith('/automations/auto-1/edit')
  })

  it('falls back to the untitled name when saving a blank name', async () => {
    const { state } = setup()
    await renderBuilder(baseInitial({ name: '' }))

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect((state.saves[0].body as { name: string }).name).toBe('Untitled automation')
  })

  it('PATCHes an existing automation and reports saved', async () => {
    const { state } = setup({
      saveResponse: { status: 200, body: { automation: { id: 'auto-9' } } },
    })
    await renderBuilder(
      baseInitial({
        id: 'auto-9',
        description: 'Greets new contacts',
        trigger_type: 'first_inbound_message',
      }),
    )

    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect(state.saves[0].url).toBe('/api/automations/auto-9')
    expect(state.saves[0].method).toBe('PATCH')
    expect(state.saves[0].body).toMatchObject({
      name: 'Welcome flow',
      description: 'Greets new contacts',
      trigger_type: 'first_inbound_message',
      is_active: true,
      steps: [],
    })
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Automation saved'),
    )
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('surfaces the first server validation issue and generic save failures', async () => {
    const { state } = setup({
      saveResponse: {
        status: 422,
        body: {
          issues: [
            { path: 'steps.0.step_config.text', message: 'Message text is required' },
          ],
        },
      },
    })
    await renderBuilder()

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Message text is required', {
        description: 'at steps.0.step_config.text',
      }),
    )

    state.saveResponse = { status: 500, body: {} }
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Save failed'))

    state.saveResponse = { status: 400, body: { error: 'Duplicate name' } }
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Duplicate name'),
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('configures keyword_match and time_based triggers', async () => {
    const { state } = setup()
    await renderBuilder()

    fireEvent.click(screen.getByRole('button', { name: /New Message Received/ }))
    const triggerSelect = screen.getByRole('combobox') as HTMLSelectElement
    fireEvent.change(triggerSelect, { target: { value: 'keyword_match' } })
    expect(screen.getByText('Message contains specific keyword(s)')).toBeTruthy()

    const keywords = screen.getByPlaceholderText(
      'Comma-separated list (e.g. hello, help, buy)',
    )
    fireEvent.change(keywords, { target: { value: 'hello, help ,  ' } })
    fireEvent.blur(keywords)
    expect((keywords as HTMLInputElement).value).toBe('hello, help')

    const selects = screen.getAllByRole('combobox')
    fireEvent.change(selects[1], { target: { value: 'word' } })
    expect(screen.getByText(/Matches the keyword only as a standalone word/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect((state.saves[0].body as Record<string, unknown>).trigger_type).toBe(
      'keyword_match',
    )
    expect((state.saves[0].body as Record<string, unknown>).trigger_config).toEqual({
      keywords: ['hello', 'help'],
      match_type: 'word',
    })

    fireEvent.change(screen.getAllByRole('combobox')[0], {
      target: { value: 'time_based' },
    })
    const schedule = screen.getByPlaceholderText('Cron expression or HH:mm')
    fireEvent.change(schedule, { target: { value: '0 9 * * 1-5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(2))
    expect((state.saves[1].body as Record<string, unknown>).trigger_type).toBe(
      'time_based',
    )
    expect((state.saves[1].body as Record<string, unknown>).trigger_config).toEqual({
      schedule: '0 9 * * 1-5',
    })
  })

  it('clears stale trigger_config keys when the trigger type changes', async () => {
    const { state } = setup()
    await renderBuilder()

    fireEvent.click(screen.getByRole('button', { name: /New Message Received/ }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'keyword_match' } })
    const keywords = screen.getByPlaceholderText(
      'Comma-separated list (e.g. hello, help, buy)',
    )
    fireEvent.change(keywords, { target: { value: 'hello' } })
    fireEvent.blur(keywords)
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect((state.saves[0].body as Record<string, unknown>).trigger_config).toEqual({
      keywords: ['hello'],
      match_type: 'contains',
    })

    // Switching type drops keywords/match_type instead of carrying them over.
    fireEvent.change(screen.getAllByRole('combobox')[0], {
      target: { value: 'tag_added' },
    })
    fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 't1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(2))
    expect((state.saves[1].body as Record<string, unknown>).trigger_type).toBe('tag_added')
    expect((state.saves[1].body as Record<string, unknown>).trigger_config).toEqual({
      tag_id: 't1',
    })
  })

  it('selects tags for the tag_added trigger from loaded resources', async () => {
    const { state } = setup()
    await renderBuilder(baseInitial({ trigger_type: 'tag_added', trigger_config: {} }))

    fireEvent.click(screen.getByRole('button', { name: /Tag Added/ }))
    const tagSelect = screen.getAllByRole('combobox')[1] as HTMLSelectElement
    expect(screen.getByRole('option', { name: 'VIP' })).toBeTruthy()
    fireEvent.change(tagSelect, { target: { value: 't1' } })

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect((state.saves[0].body as Record<string, unknown>).trigger_config).toEqual({
      tag_id: 't1',
    })
  })

  it('edits a send_template step with body, header and button values', async () => {
    const { state } = setup()
    const step: BuilderStep = {
      cid: 'c1',
      step_type: 'send_template',
      step_config: {
        template_name: 'welcome',
        language: 'en_US',
        variables: { '1': 'Ada' },
        header_text: 'Head',
        button_params: { '0': 'promo' },
      },
    }
    await renderBuilder(baseInitial({ steps: [step] }))

    fireEvent.click(screen.getByRole('button', { name: /Send Template/ }))
    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select.value).toBe('welcome::en_US')
    expect(screen.getByRole('option', { name: 'welcome (en_US)' })).toBeTruthy()

    const bodyVar = screen.getByPlaceholderText('Text for {{1}}') as HTMLInputElement
    expect(bodyVar.value).toBe('Ada')
    expect((screen.getByPlaceholderText('Text shown in the header') as HTMLInputElement).value).toBe(
      'Head',
    )
    const buttonParam = screen.getByPlaceholderText('e.g. summer-2027') as HTMLInputElement
    expect(buttonParam.value).toBe('promo')
    expect(screen.getByText('Suffix for “Shop” ({{1}})')).toBeTruthy()

    fireEvent.change(bodyVar, { target: { value: 'Grace' } })
    fireEvent.change(buttonParam, { target: { value: 'summer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect(
      (state.saves[0].body as { steps: { step_config: Record<string, unknown> }[] })
        .steps[0].step_config,
    ).toEqual({
      template_name: 'welcome',
      language: 'en_US',
      variables: { '1': 'Grace' },
      header_text: 'Head',
      button_params: { '0': 'summer' },
    })
  })

  it('clears template-specific values when switching templates', async () => {
    const { state } = setup()
    const step: BuilderStep = {
      cid: 'c1',
      step_type: 'send_template',
      step_config: {
        template_name: 'welcome',
        language: 'en_US',
        variables: { '1': 'Ada' },
        header_text: 'Head',
        button_params: { '0': 'promo' },
      },
    }
    await renderBuilder(baseInitial({ steps: [step] }))

    fireEvent.click(screen.getByRole('button', { name: /Send Template/ }))
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'promo::en_US' },
    })

    const bodyVar = screen.getByPlaceholderText('Text for {{1}}') as HTMLInputElement
    expect(bodyVar.value).toBe('')
    expect(screen.queryByPlaceholderText('Text shown in the header')).toBeNull()
    expect(screen.queryByText('Button values')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect(
      (state.saves[0].body as { steps: { step_config: Record<string, unknown> }[] })
        .steps[0].step_config,
    ).toEqual({
      template_name: 'promo',
      language: 'en_US',
      variables: {},
      header_text: '',
      button_params: {},
    })
  })

  it('falls back to raw template name and language inputs when no templates load', async () => {
    const { state } = setup({ templates: [] })
    const step: BuilderStep = {
      cid: 'c1',
      step_type: 'send_template',
      step_config: { template_name: '', language: 'en_US' },
    }
    await renderBuilder(baseInitial({ steps: [step] }))

    fireEvent.click(screen.getByRole('button', { name: /Send Template/ }))
    const nameInput = (screen.getAllByRole('textbox') as HTMLInputElement[]).find(
      (input) => input.value === '',
    )!
    expect(nameInput).toBeTruthy()
    fireEvent.change(nameInput, { target: { value: 'custom_tpl' } })
    fireEvent.change(screen.getByDisplayValue('en_US'), { target: { value: 'pt_BR' } })

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect(
      (state.saves[0].body as { steps: { step_config: Record<string, unknown> }[] })
        .steps[0].step_config,
    ).toEqual({ template_name: 'custom_tpl', language: 'pt_BR' })
  })

  it('reorders and deletes steps', async () => {
    const { state } = setup()
    const steps: BuilderStep[] = [
      { cid: 'c1', step_type: 'send_message', step_config: { text: 'First' } },
      { cid: 'c2', step_type: 'send_message', step_config: { text: 'Second' } },
    ]
    await renderBuilder(baseInitial({ steps }))

    fireEvent.click(screen.getByRole('button', { name: /First/ }))
    const moveUp = screen.getByRole('button', { name: 'Move up' }) as HTMLButtonElement
    const moveDown = screen.getByRole('button', { name: 'Move down' }) as HTMLButtonElement
    expect(moveUp.disabled).toBe(true)
    expect(moveDown.disabled).toBe(false)
    fireEvent.click(moveDown)

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    expect(
      (state.saves[0].body as { steps: { step_config: { text: string } }[] }).steps.map(
        (s) => s.step_config.text,
      ),
    ).toEqual(['Second', 'First'])

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.queryByRole('button', { name: /First/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(2))
    expect(
      (state.saves[1].body as { steps: { step_config: { text: string } }[] }).steps.map(
        (s) => s.step_config.text,
      ),
    ).toEqual(['Second'])
  })

  it('builds condition branches and serializes nested steps', async () => {
    const { state } = setup()
    const steps: BuilderStep[] = [
      {
        cid: 'cond',
        step_type: 'condition',
        step_config: { subject: 'tag_presence', operand: 't1', value: '' },
        branches: { yes: [], no: [] },
      },
    ]
    await renderBuilder(baseInitial({ steps }))

    fireEvent.click(screen.getByRole('button', { name: /Condition \(If\/Else\)/ }))
    expect(screen.getByPlaceholderText('tag id')).toBeTruthy()
    expect(screen.getByText('Yes')).toBeTruthy()
    expect(screen.getByText('No')).toBeTruthy()

    await pickStep('Send Message', 1)
    const textarea = await screen.findByPlaceholderText('Hi! Thanks for reaching out…')
    fireEvent.change(textarea, { target: { value: 'VIP welcome' } })

    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }))
    await waitFor(() => expect(state.saves).toHaveLength(1))
    const payloadSteps = (state.saves[0].body as {
      steps: {
        step_type: string
        step_config: Record<string, unknown>
        branches?: { yes: { step_type: string; step_config: Record<string, unknown> }[]; no: unknown[] }
      }[]
    }).steps
    expect(payloadSteps[0].step_type).toBe('condition')
    expect(payloadSteps[0].step_config).toEqual({
      subject: 'tag_presence',
      operand: 't1',
      value: '',
    })
    expect(payloadSteps[0].branches?.yes).toEqual([
      expect.objectContaining({
        step_type: 'send_message',
        step_config: { text: 'VIP welcome' },
      }),
    ])
    expect(payloadSteps[0].branches?.no).toEqual([])
  })
})
