// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import type { MessageTemplate } from '@/types'
import { TemplatePicker, type TemplateSendValues } from './template-picker'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))

function template(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-1',
    account_id: 'acct-1',
    name: 'welcome',
    category: 'Marketing',
    language: 'en_US',
    header_type: null,
    header_content: null,
    header_media_url: null,
    header_handle: null,
    body_text: 'Hello there!',
    footer_text: null,
    buttons: null,
    sample_values: null,
    status: 'APPROVED',
    source: 'local',
    meta_template_id: null,
    rejection_reason: null,
    submission_error: null,
    quality_score: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    user_id: 'user-1',
    ...overrides,
  } as MessageTemplate
}

interface SetupOptions {
  templates?: MessageTemplate[]
  localTemplates?: boolean
  providerFails?: boolean
  user?: { id: string } | null
  queryError?: { message: string } | null
  queryPending?: boolean
}

function setup(options: SetupOptions = {}) {
  const templates = options.templates ?? [template()]
  const supabase = createSupabaseMock({
    user: options.user === null ? null : (options.user ?? { id: 'user-1' }),
    resolve: (call: QueryCall) => {
      if (call.table === 'message_templates') {
        if (options.queryError) return { data: null, error: options.queryError }
        return { data: templates, error: null }
      }
      return { data: null, error: null }
    },
  })
  if (options.queryPending) {
    supabase.client.from = vi.fn(() => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            order: () => new Promise(() => {}),
          }),
        }),
      }),
    })) as never
  }
  mocks.createClient.mockReturnValue(supabase.client)
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/whatsapp/provider') {
      if (options.providerFails) return jsonResponse({ error: 'down' }, 500)
      return jsonResponse({
        provider: options.localTemplates === false ? 'cloud_api' : 'baileys',
        local_templates: options.localTemplates !== false,
        enforce_24h_window: true,
      })
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { supabase, fetchMock }
}

function renderPicker(props: {
  onSelect?: (template: MessageTemplate, values: TemplateSendValues) => void
  onOpenChange?: (open: boolean) => void
} = {}) {
  const onSelect =
    props.onSelect ?? vi.fn<(template: MessageTemplate, values: TemplateSendValues) => void>()
  const onOpenChange = props.onOpenChange ?? vi.fn<(open: boolean) => void>()
  const view = renderWithIntl(
    <TemplatePicker open onOpenChange={onOpenChange} onSelect={onSelect} />,
  )
  return { onSelect, onOpenChange, view }
}

beforeEach(() => {
  mocks.createClient.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('TemplatePicker', () => {
  it('filters local templates for Baileys accounts and sends variable-free templates immediately', async () => {
    const { supabase } = setup({
      templates: [template({ id: 'local-1', name: 'promo_local', source: 'local' })],
      localTemplates: true,
    })
    const { onSelect, onOpenChange } = renderPicker()

    await waitFor(() => expect(screen.getByText('promo_local')).toBeTruthy())
    const listCall = supabase.calls.find((call) => call.table === 'message_templates')
    expect(listCall).toBeTruthy()
    expect(hasOp(listCall!, 'eq', 'status', 'APPROVED')).toBe(true)
    expect(hasOp(listCall!, 'eq', 'source', 'local')).toBe(true)

    fireEvent.click(screen.getByText('promo_local'))
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'local-1' }),
      { body: [] },
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('filters Meta templates for Cloud API accounts and shows the Meta empty state', async () => {
    const { supabase } = setup({
      templates: [],
      localTemplates: false,
    })
    renderPicker()

    await waitFor(() => expect(screen.getByText('No approved templates')).toBeTruthy())
    expect(
      screen.getByText(
        'Approve a template in Meta WhatsApp Manager, then sync it from Settings → Templates.',
      ),
    ).toBeTruthy()
    const listCall = supabase.calls.find((call) => call.table === 'message_templates')
    expect(hasOp(listCall!, 'eq', 'source', 'meta')).toBe(true)
  })

  it('shows the local empty state for Baileys accounts', async () => {
    setup({ templates: [], localTemplates: true })
    renderPicker()

    await waitFor(() => expect(screen.getByText('No active templates yet')).toBeTruthy())
    expect(
      screen.getByText(
        'Create a template in Settings → Templates — local templates are active as soon as you save them.',
      ),
    ).toBeTruthy()
  })

  it('collects body, header and URL-button variables before confirming', async () => {
    const withVars = template({
      id: 'tpl-vars',
      name: 'order_ready',
      header_type: 'text',
      header_content: 'Hi {{1}}',
      body_text: 'Order {{1}} is ready for {{2}}',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Thanks' },
        { type: 'URL', text: 'Track', url: 'https://example.test/{{1}}' },
      ],
    })
    setup({ templates: [withVars], localTemplates: true })
    const { onSelect, onOpenChange } = renderPicker()

    await waitFor(() => expect(screen.getByText('order_ready')).toBeTruthy())
    fireEvent.click(screen.getByText('order_ready'))

    expect(screen.getByText('Header {{1}}')).toBeTruthy()
    expect(screen.getByText('Body {{1}}')).toBeTruthy()
    expect(screen.getByText('Body {{2}}')).toBeTruthy()
    expect(screen.getByText('URL button "Track" — value for {{1}}')).toBeTruthy()
    expect(screen.getByText(/Fill in the placeholders to render this template/)).toBeTruthy()

    const send = screen.getByRole('button', { name: 'Send template' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('Value for the header variable'), {
      target: { value: 'Ada' },
    })
    const bodyInputs = screen.getAllByPlaceholderText(/^Value for \{\{/)
    fireEvent.change(bodyInputs[0], { target: { value: 'A-1' } })
    fireEvent.change(bodyInputs[1], { target: { value: 'Ada' } })
    expect(send.disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('URL suffix value'), {
      target: { value: 'A-1' },
    })
    expect(screen.getByText('Final URL: https://example.test/A-1')).toBeTruthy()
    expect(send.disabled).toBe(false)

    fireEvent.click(send)
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'tpl-vars' }), {
      body: ['A-1', 'Ada'],
      headerText: 'Ada',
      buttonParams: { 1: 'A-1' },
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('uses local placeholder copy for Baileys accounts', async () => {
    setup({
      templates: [
        template({
          id: 'tpl-local-vars',
          name: 'local_vars',
          body_text: 'Hi {{1}}',
          source: 'local',
        }),
      ],
      localTemplates: true,
    })
    renderPicker()

    await waitFor(() => expect(screen.getByText('local_vars')).toBeTruthy())
    fireEvent.click(screen.getByText('local_vars'))
    expect(
      screen.getByText('Fill in the placeholders to render this template.'),
    ).toBeTruthy()
  })

  it('returns to the list from the variable form and cancels the dialog', async () => {
    setup({
      templates: [template({ id: 'tpl-vars', name: 'with_vars', body_text: 'Hi {{1}}' })],
    })
    const { onOpenChange } = renderPicker()

    await waitFor(() => expect(screen.getByText('with_vars')).toBeTruthy())
    fireEvent.click(screen.getByText('with_vars'))
    expect(screen.getByText('Body {{1}}')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    expect(screen.getByText('with_vars')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('renders an empty list when template loading fails', async () => {
    setup({ templates: [], queryError: { message: 'permission denied' } })
    renderPicker()

    await waitFor(() => expect(screen.getByText('No active templates yet')).toBeTruthy())
  })

  it('skips fetching templates when the user is not authenticated', async () => {
    const { supabase } = setup({ user: null })
    renderPicker()

    await waitFor(() => expect(screen.getByText('No approved templates')).toBeTruthy())
    expect(supabase.calls.some((call) => call.table === 'message_templates')).toBe(false)
  })

  it('shows the loading spinner while templates are loading', async () => {
    setup({ queryPending: true })
    renderPicker()

    await waitFor(() => expect(screen.getByText('Send template')).toBeTruthy())
    expect(screen.queryByText('No active templates yet')).toBeNull()
  })

  it('does not fetch while the dialog is closed', () => {
    const { supabase } = setup()
    renderWithIntl(
      <TemplatePicker open={false} onOpenChange={vi.fn()} onSelect={vi.fn()} />,
    )
    expect(supabase.calls.length).toBe(0)
  })
})
