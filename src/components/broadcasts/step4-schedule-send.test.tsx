// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, jsonResponse, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, type QueryCall } from '@/test/supabase-mock'
import type { MessageTemplate } from '@/types'
import { Step4ScheduleSend } from './step4-schedule-send'

const mocks = vi.hoisted(() => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))

function template(): MessageTemplate {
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
  } as MessageTemplate
}

function setup(options: { provider?: string; reachCount?: number } = {}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'contacts') {
        return { data: null, error: null, count: options.reachCount ?? 42 }
      }
      if (call.table === 'contact_custom_values') return { data: [], error: null }
      if (call.table === 'tags') return { data: [], error: null }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/whatsapp/provider') {
        return jsonResponse({
          provider: options.provider ?? 'baileys',
          local_templates: (options.provider ?? 'baileys') === 'baileys',
          enforce_24h_window: true,
        })
      }
      return jsonResponse({})
    }),
  )
  return supabase
}

function renderStep(props: {
  name?: string
  onNameChange?: ReturnType<typeof vi.fn>
  audience?: Parameters<typeof Step4ScheduleSend>[0]['audience']
  onSend?: ReturnType<typeof vi.fn>
  onSaveDraft?: ReturnType<typeof vi.fn>
  onBack?: ReturnType<typeof vi.fn>
  isProcessing?: boolean
  progress?: number
} = {}) {
  const onNameChange = props.onNameChange ?? vi.fn()
  const onSend = props.onSend ?? vi.fn()
  const onSaveDraft = props.onSaveDraft ?? vi.fn()
  const onBack = props.onBack ?? vi.fn()
  renderWithIntl(
    <Step4ScheduleSend
      name={props.name ?? 'Summer blast'}
      onNameChange={onNameChange}
      template={template()}
      audience={props.audience ?? { type: 'all' }}
      onSend={onSend}
      onSaveDraft={onSaveDraft}
      onBack={onBack}
      isProcessing={props.isProcessing ?? false}
      progress={props.progress ?? 0}
    />,
  )
  return { onNameChange, onSend, onSaveDraft, onBack }
}

beforeEach(() => {
  mocks.createClient.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Step4ScheduleSend', () => {
  it('shows the Baileys pacing note and broadcast summary with estimated reach', async () => {
    setup({ provider: 'baileys', reachCount: 42 })
    renderStep()

    await waitFor(() =>
      expect(screen.getByText('Messages are queued and sent in the background')).toBeTruthy(),
    )
    expect(
      screen.getByText(/WhatsApp Web sends queued messages at a steady pace/),
    ).toBeTruthy()
    expect(screen.getByText('summer_promo')).toBeTruthy()
    expect(screen.getByText('All contacts')).toBeTruthy()
    expect(await screen.findByText('42')).toBeTruthy()
    expect(screen.getByDisplayValue('Summer blast')).toBeTruthy()
  })

  it('hides the pacing note for Cloud API accounts', async () => {
    setup({ provider: 'cloud_api' })
    renderStep()

    await screen.findByText('summer_promo')
    await waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/whatsapp/provider', {
        cache: 'no-store',
      }),
    )
    expect(screen.queryByText('Messages are queued and sent in the background')).toBeNull()
  })

  it('wires the name input, back, save draft and send confirmation dialog', async () => {
    setup()
    const { onNameChange, onSend, onSaveDraft, onBack } = renderStep()

    await screen.findByText('summer_promo')
    fireEvent.change(screen.getByPlaceholderText('e.g., Summer Promo'), {
      target: { value: 'Renamed' },
    })
    expect(onNameChange).toHaveBeenCalledWith('Renamed')

    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    expect(onBack).toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Save as Draft/ }))
    expect(onSaveDraft).toHaveBeenCalled()

    expect(onSend).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Send Broadcast/ }))
    expect(await screen.findByText('Confirm Broadcast')).toBeTruthy()
    const confirmText = document.body.textContent ?? ''
    expect(confirmText).toContain('summer_promo')
    expect(confirmText).toContain('42')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText('Confirm Broadcast')).toBeNull())
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Send Broadcast/ }))
    const confirmButtons = await screen.findAllByRole('button', { name: /Send Broadcast/ })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])
    expect(onSend).toHaveBeenCalled()
  })

  it('disables actions when the name is blank', async () => {
    setup()
    renderStep({ name: '   ' })

    await screen.findByText('summer_promo')
    expect((screen.getByRole('button', { name: /Send Broadcast/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(
      (screen.getByRole('button', { name: /Save as Draft/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('renders processing progress and disables navigation while sending', async () => {
    setup()
    renderStep({ isProcessing: true, progress: 60 })

    await screen.findByText('summer_promo')
    expect(screen.getByText('Sending...')).toBeTruthy()
    expect(screen.getByText('60%')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Back/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Send Broadcast/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('renders audience labels for tags, CSV and custom-field audiences', async () => {
    setup()
    const first = renderStep({ audience: { type: 'tags', tagIds: ['t1'] } })
    expect(await screen.findByText('Filtered by tags')).toBeTruthy()
    first.onSend.mockClear()

    const second = renderStep({
      audience: { type: 'field', fieldId: 'f1', operator: 'equals', value: 'v' } as never,
    })
    expect(await screen.findAllByText('Filtered by custom field')).toBeTruthy()
    second.onSend.mockClear()

    renderStep({ audience: { type: 'csv', rows: [{ phone: '+1555' }] } as never })
    expect(await screen.findAllByText('CSV upload')).toBeTruthy()
  })
})
