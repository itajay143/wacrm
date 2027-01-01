// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'

import { act, fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  type QueryCall,
  type QueryResult,
} from '@/test/supabase-mock'
import type { MessageTemplate } from '@/types'
import { TemplateManager } from './template-manager'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  useAuth: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: mocks.useAuth }))
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))

function localTemplate(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-local-1',
    account_id: 'acct-1',
    name: 'promo_local',
    category: 'Marketing',
    language: 'en_US',
    header_type: null,
    header_content: null,
    header_media_url: null,
    header_handle: null,
    body_text: 'Hello {{1}}',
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

function metaTemplate(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return localTemplate({
    id: 'tpl-meta-1',
    name: 'order_update',
    status: 'PENDING',
    source: 'meta',
    meta_template_id: 'meta-123',
    ...overrides,
  })
}

interface HarnessOptions {
  templates?: MessageTemplate[]
  localMode?: boolean
  providerFails?: boolean
  templatesError?: QueryResult['error']
  submitResponse?: (url: string, init?: RequestInit) => Response
}

function setup(options: HarnessOptions = {}) {
  const templates = options.templates ?? [localTemplate()]
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'message_templates') {
        if (options.templatesError) return { data: null, error: options.templatesError }
        const range = findOp(call, 'range')
        const from = Number(range?.args[0] ?? 0)
        return { data: from === 0 ? templates : [], error: null }
      }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  mocks.useAuth.mockReturnValue({
    user: { id: 'user-1' },
    accountId: 'acct-1',
    loading: false,
    profileLoading: false,
  })
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url === '/api/whatsapp/provider') {
      if (options.providerFails) return jsonResponse({ error: 'down' }, 500)
      return jsonResponse({
        provider: options.localMode === false ? 'cloud_api' : 'baileys',
        local_templates: options.localMode !== false,
        enforce_24h_window: true,
      })
    }
    if (options.submitResponse) return options.submitResponse(url, init)
    if (url === '/api/whatsapp/templates/submit' && method === 'POST') {
      return jsonResponse({ success: true, local: true, dry_run: false, template: localTemplate() })
    }
    if (url.startsWith('/api/whatsapp/templates/') && method === 'PATCH') {
      return jsonResponse({ success: true, local: true, dry_run: false, template: localTemplate() })
    }
    if (url.startsWith('/api/whatsapp/templates/') && method === 'DELETE') {
      return jsonResponse({ success: true })
    }
    if (url === '/api/whatsapp/templates/sync' && method === 'POST') {
      return jsonResponse({ total: 2, inserted: 1, updated: 1, errors: [] })
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { supabase, fetchMock }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.useAuth.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('TemplateManager', () => {
  it('renders local template mode with active badge, local hint and no Meta sync button', async () => {
    const { supabase, fetchMock } = setup()
    renderWithIntl(<TemplateManager />)

    await waitFor(() => expect(screen.getByText('promo_local')).toBeTruthy())
    expect(screen.getByText('Active')).toBeTruthy()
    expect(
      screen.getByText(/WhatsApp Web \(Baileys\) account: templates are stored locally/),
    ).toBeTruthy()
    expect(
      screen.getByText(
        'Create templates that are sent as regular WhatsApp messages — saved locally and active immediately, no Meta review.',
      ),
    ).toBeTruthy()
    expect(screen.queryByText('Sync from Meta')).toBeNull()
    expect(fetchMock).toHaveBeenCalledWith('/api/whatsapp/provider', { cache: 'no-store' })
    const listCall = supabase.calls.find((c) => c.table === 'message_templates')
    expect(listCall).toBeTruthy()
  })

  it('creates a local template through POST /api/whatsapp/templates/submit', async () => {
    const { fetchMock } = setup()
    renderWithIntl(<TemplateManager />)
    await waitFor(() => expect(screen.getByText('promo_local')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /New Template/ }))
    await waitFor(() => expect(screen.getByText('Create a template that is ready to send right away.')).toBeTruthy())
    // Local templates allow the Authentication category and show no Meta warning.
    expect(screen.queryByText(/AUTHENTICATION templates have a fixed body/)).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('e.g. order_confirmation'), {
      target: { value: 'welcome_local' },
    })
    fireEvent.change(
      screen.getByPlaceholderText('Hello {{1}}, your order {{2}} is confirmed.'),
      { target: { value: 'Hi {{1}}, welcome!' } },
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save template' }))
    })

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Template saved and active.'))
    const submitCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/whatsapp/templates/submit' && init?.method === 'POST',
    )
    expect(submitCall).toBeTruthy()
    const body = JSON.parse(String(submitCall?.[1]?.body))
    expect(body).toMatchObject({
      name: 'welcome_local',
      category: 'Marketing',
      language: 'en_US',
      body_text: 'Hi {{1}}, welcome!',
    })
  })

  it('edits a local template through PATCH /api/whatsapp/templates/:id', async () => {
    const { fetchMock, supabase } = setup()
    renderWithIntl(<TemplateManager />)
    await waitFor(() => expect(screen.getByText('promo_local')).toBeTruthy())
    const listCallsBefore = supabase.calls.filter((c) => c.table === 'message_templates').length

    fireEvent.click(screen.getByRole('button', { name: 'Edit template' }))
    await waitFor(() =>
      expect(screen.getByText('Update this local template. Changes apply to future sends.')).toBeTruthy(),
    )
    // Local edit dialog allows category changes and uses local copy.
    expect(screen.queryByText(/Save your changes to re-submit to Meta/)).toBeNull()
    expect(screen.getByText('Name is fixed once a template exists — create a new template to change it.')).toBeTruthy()
    expect(screen.getByText('Language is fixed once a template exists.')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Template updated.'))
    const patchCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url) === '/api/whatsapp/templates/tpl-local-1' && init?.method === 'PATCH',
    )
    expect(patchCall).toBeTruthy()
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      name: 'promo_local',
      body_text: 'Hello {{1}}',
    })
    // List refreshes after a successful save.
    await waitFor(() =>
      expect(
        supabase.calls.filter((c) => c.table === 'message_templates').length,
      ).toBeGreaterThan(listCallsBefore),
    )
  })

  it('deletes a local template after confirmation', async () => {
    const { fetchMock } = setup()
    renderWithIntl(<TemplateManager />)
    await waitFor(() => expect(screen.getByText('promo_local')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Delete template locally' }))
    await waitFor(() => expect(screen.getByText('Delete template?')).toBeTruthy())
    expect(
      screen.getByText(
        '"promo_local" will be deleted from wacrm. It was never submitted to Meta, so no remote cleanup is needed.',
      ),
    ).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Template deleted'))
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url) === '/api/whatsapp/templates/tpl-local-1' && init?.method === 'DELETE',
      ),
    ).toBe(true)
    await waitFor(() => expect(screen.queryByText('promo_local')).toBeNull())
  })

  it('renders Cloud API template mode with Meta copy, status badge and sync action', async () => {
    const { fetchMock } = setup({ localMode: false, templates: [metaTemplate()] })
    renderWithIntl(<TemplateManager />)

    await waitFor(() => expect(screen.getByText('order_update')).toBeTruthy())
    expect(screen.getByText('Pending')).toBeTruthy()
    expect(screen.getByText('Sync from Meta')).toBeTruthy()
    expect(
      screen.getByText(
        'Create templates and submit them to Meta for approval. Use "Sync from Meta" to pull templates approved elsewhere.',
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/templates are stored locally/)).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Sync from Meta/ }))
    })
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Synced 2 templates from Meta (1 new, 1 updated)',
      ),
    )
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/whatsapp/templates/sync' && init?.method === 'POST',
      ),
    ).toBe(true)
  })

  it('falls back to Meta template mode when the provider lookup fails', async () => {
    setup({ providerFails: true, templates: [] })
    renderWithIntl(<TemplateManager />)

    await waitFor(() => expect(screen.getByText('No templates yet.')).toBeTruthy())
    expect(screen.getByText('Sync from Meta')).toBeTruthy()
    expect(screen.getByText('New Template')).toBeTruthy()
  })

  it('toasts when loading templates fails', async () => {
    setup({ templatesError: { message: 'db down' } })
    renderWithIntl(<TemplateManager />)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to load templates'))
  })

  it('surfaces submit errors from the API', async () => {
    setup({
      submitResponse: () => jsonResponse({ error: 'A template with this name already exists' }, 409),
    })
    renderWithIntl(<TemplateManager />)
    await waitFor(() => expect(screen.getByText('promo_local')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /New Template/ }))
    await waitFor(() => expect(screen.getByPlaceholderText('e.g. order_confirmation')).toBeTruthy())
    fireEvent.change(screen.getByPlaceholderText('e.g. order_confirmation'), {
      target: { value: 'promo_local' },
    })
    fireEvent.change(
      screen.getByPlaceholderText('Hello {{1}}, your order {{2}} is confirmed.'),
      { target: { value: 'Hello {{1}}' } },
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save template' }))
    })
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('A template with this name already exists'),
    )
  })
})
