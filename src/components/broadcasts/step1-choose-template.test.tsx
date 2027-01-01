// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import type { MessageTemplate } from '@/types'
import { Step1ChooseTemplate } from './step1-choose-template'

const mocks = vi.hoisted(() => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))

function template(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-1',
    account_id: 'acct-1',
    name: 'summer_promo',
    category: 'Marketing',
    language: 'en_US',
    header_type: null,
    header_content: null,
    header_media_url: null,
    header_handle: null,
    body_text: 'Summer sale!',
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

function setup(options: {
  templates?: MessageTemplate[]
  localTemplates?: boolean
  providerFails?: boolean
  queryError?: { message: string } | null
} = {}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'message_templates') {
        if (options.queryError) return { data: null, error: options.queryError }
        return { data: options.templates ?? [template()], error: null }
      }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/whatsapp/provider') {
        if (options.providerFails) return jsonResponse({ error: 'down' }, 500)
        return jsonResponse({
          provider: options.localTemplates === false ? 'cloud_api' : 'baileys',
          local_templates: options.localTemplates !== false,
          enforce_24h_window: true,
        })
      }
      return jsonResponse({})
    }),
  )
  return supabase
}

function renderStep(props: {
  selectedTemplate?: MessageTemplate | null
  onSelect?: (template: MessageTemplate) => void
  onNext?: () => void
  onBack?: () => void
} = {}) {
  const onSelect = props.onSelect ?? vi.fn<(template: MessageTemplate) => void>()
  const onNext = props.onNext ?? vi.fn<() => void>()
  const onBack = props.onBack ?? vi.fn<() => void>()
  renderWithIntl(
    <Step1ChooseTemplate
      selectedTemplate={props.selectedTemplate ?? null}
      onSelect={onSelect}
      onNext={onNext}
      onBack={onBack}
    />,
  )
  return { onSelect, onNext, onBack }
}

beforeEach(() => {
  mocks.createClient.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Step1ChooseTemplate', () => {
  it('loads local templates for Baileys accounts and uses local copy', async () => {
    const supabase = setup({ templates: [template()], localTemplates: true })
    const { onSelect } = renderStep()

    await waitFor(() => expect(screen.getByText('summer_promo')).toBeTruthy())
    expect(
      screen.getByText('Select a template for your broadcast — local templates are active immediately.'),
    ).toBeTruthy()
    expect(screen.getByText('Marketing')).toBeTruthy()
    expect(screen.getByText('en_US')).toBeTruthy()
    expect(screen.getByText('Summer sale!')).toBeTruthy()

    const query = supabase.calls.find((call) => call.table === 'message_templates')
    expect(hasOp(query!, 'eq', 'status', 'APPROVED')).toBe(true)
    expect(hasOp(query!, 'eq', 'source', 'local')).toBe(true)

    fireEvent.click(screen.getByText('summer_promo'))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'tpl-1' }))
  })

  it('loads Meta templates for Cloud API accounts and shows Meta copy', async () => {
    const supabase = setup({
      templates: [template({ source: 'meta' })],
      localTemplates: false,
    })
    renderStep()

    await waitFor(() => expect(screen.getByText('summer_promo')).toBeTruthy())
    expect(
      screen.getByText('Select an approved message template for your broadcast.'),
    ).toBeTruthy()
    const query = supabase.calls.find((call) => call.table === 'message_templates')
    expect(hasOp(query!, 'eq', 'source', 'meta')).toBe(true)
  })

  it('shows the local empty state when there are no active templates', async () => {
    setup({ templates: [], localTemplates: true })
    renderStep()

    await waitFor(() => expect(screen.getByText('No templates available yet.')).toBeTruthy())
    expect(
      screen.getByText(
        'Create a template in Settings → Templates — local templates are ready to send right away.',
      ),
    ).toBeTruthy()
  })

  it('shows the Meta empty state when there are no approved templates', async () => {
    setup({ templates: [], localTemplates: false })
    renderStep()

    await waitFor(() => expect(screen.getByText('No templates available.')).toBeTruthy())
    expect(screen.getByText('Create a template in Settings first.')).toBeTruthy()
  })

  it('falls back to Meta mode when the provider lookup fails', async () => {
    const supabase = setup({ templates: [], providerFails: true })
    renderStep()

    await waitFor(() => expect(screen.getByText('No templates available.')).toBeTruthy())
    const query = supabase.calls.find((call) => call.table === 'message_templates')
    expect(hasOp(query!, 'eq', 'source', 'meta')).toBe(true)
  })

  it('surfaces template load errors', async () => {
    setup({ queryError: { message: 'permission denied' } })
    renderStep()

    await waitFor(() => expect(screen.getByText('Failed to load templates')).toBeTruthy())
  })

  it('disables Next until a template is selected and wires Back/Next', async () => {
    setup({ templates: [template()] })
    const first = renderStep()
    const next = (await screen.findByRole('button', { name: /Next/ })) as HTMLButtonElement
    expect(next.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    expect(first.onBack).toHaveBeenCalled()
    expect(first.onNext).not.toHaveBeenCalled()
  })

  it('enables Next when a template is already selected', async () => {
    setup({ templates: [template()] })
    const { onNext } = renderStep({ selectedTemplate: template() })

    const next = await screen.findByRole('button', { name: /Next/ })
    expect((next as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(next)
    expect(onNext).toHaveBeenCalled()
  })
})
