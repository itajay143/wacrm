// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, type QueryCall } from '@/test/supabase-mock'
import type { Contact, MessageTemplate } from '@/types'
import { Step3Personalize } from './step3-personalize'

const mocks = vi.hoisted(() => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))

type VariableMapping = { type: 'static' | 'field' | 'custom_field'; value: string }

function template(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-1',
    account_id: 'acct-1',
    name: 'promo',
    category: 'Marketing',
    language: 'en_US',
    header_type: null,
    header_content: null,
    header_media_url: null,
    header_handle: null,
    body_text: 'Body text',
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

function setup(options: { contact?: Contact | null } = {}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'custom_fields') return { data: [], error: null }
      if (call.table === 'contacts') {
        return { data: options.contact ?? null, error: null }
      }
      if (call.table === 'contact_custom_values') return { data: [], error: null }
      return { data: null, error: null }
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

function StatefulStep3({
  tpl,
  initialVariables = {},
  initialHeaderText = '',
  initialButtonParams = {},
  initialHeaderMediaUrl = '',
  onNext = vi.fn(),
  onBack = vi.fn(),
}: {
  tpl: MessageTemplate
  initialVariables?: Record<string, VariableMapping>
  initialHeaderText?: string
  initialButtonParams?: Record<number, string>
  initialHeaderMediaUrl?: string
  onNext?: ReturnType<typeof vi.fn>
  onBack?: ReturnType<typeof vi.fn>
}) {
  const [variables, setVariables] = useState(initialVariables)
  const [headerMediaUrl, setHeaderMediaUrl] = useState(initialHeaderMediaUrl)
  const [headerText, setHeaderText] = useState(initialHeaderText)
  const [buttonParams, setButtonParams] = useState(initialButtonParams)
  return (
    <Step3Personalize
      template={tpl}
      variables={variables}
      onUpdate={setVariables}
      headerMediaUrl={headerMediaUrl}
      onHeaderMediaUrlChange={setHeaderMediaUrl}
      headerText={headerText}
      onHeaderTextChange={setHeaderText}
      buttonParams={buttonParams}
      onButtonParamChange={(index, value) =>
        setButtonParams((prev) => ({ ...prev, [index]: value }))
      }
      onNext={onNext}
      onBack={onBack}
    />
  )
}

function nextButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: /Next/ }) as HTMLButtonElement
}

beforeEach(() => {
  mocks.createClient.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Step3Personalize', () => {
  it('maps body variables to static values, updates the preview and enables Next', async () => {
    setup()
    const onNext = vi.fn()
    const onBack = vi.fn()
    renderWithIntl(
      <StatefulStep3
        tpl={template({ body_text: 'Hi {{1}}, order {{2}} is ready' })}
        onNext={onNext}
        onBack={onBack}
      />,
    )

    await screen.findByText(/Map every placeholder before continuing/)
    expect(nextButton().disabled).toBe(true)
    expect(screen.getByText('Hi {{1}}, order {{2}} is ready')).toBeTruthy()

    const inputs = screen.getAllByPlaceholderText('Enter value...')
    expect(inputs).toHaveLength(2)
    fireEvent.change(inputs[0], { target: { value: 'Ada' } })
    fireEvent.change(inputs[1], { target: { value: 'A-1' } })

    expect(screen.getByText('Hi Ada, order A-1 is ready')).toBeTruthy()
    expect(screen.queryByText(/Map every placeholder before continuing/)).toBeNull()
    expect(nextButton().disabled).toBe(false)

    fireEvent.click(nextButton())
    expect(onNext).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    expect(onBack).toHaveBeenCalled()
  })

  it('requires a value for a TEXT header variable', async () => {
    setup()
    renderWithIntl(
      <StatefulStep3
        tpl={template({ header_type: 'text', header_content: 'Hello {{1}}', body_text: 'Body' })}
      />,
    )

    expect(await screen.findByText('Header text')).toBeTruthy()
    expect(screen.getByText('Value for {{1}}')).toBeTruthy()
    expect(
      screen.getByText('Enter a value for the header variable {{1}} before continuing.'),
    ).toBeTruthy()
    expect(nextButton().disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('Text shown in the header'), {
      target: { value: 'Ada' },
    })
    expect(
      screen.queryByText('Enter a value for the header variable {{1}} before continuing.'),
    ).toBeNull()
    expect(nextButton().disabled).toBe(false)
  })

  it('requires URL suffix and COPY_CODE button values with inline errors', async () => {
    setup()
    renderWithIntl(
      <StatefulStep3
        tpl={template({
          body_text: 'Body',
          buttons: [
            { type: 'URL', text: 'Shop', url: 'https://shop.test/{{1}}' },
            { type: 'COPY_CODE', text: 'Promo', example: '' },
          ],
        })}
      />,
    )

    expect(await screen.findByText('Button values')).toBeTruthy()
    expect(screen.getByText('Suffix for “Shop” ({{1}})')).toBeTruthy()
    expect(screen.getByText('Code for “Promo”')).toBeTruthy()
    expect(screen.getByText('Fill in the value for “Shop” before continuing.')).toBeTruthy()
    expect(screen.getByText('Fill in the value for “Promo” before continuing.')).toBeTruthy()
    expect(nextButton().disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('e.g. summer-2027'), {
      target: { value: 'summer' },
    })
    expect(screen.queryByText('Fill in the value for “Shop” before continuing.')).toBeNull()
    expect(nextButton().disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('e.g. SAVE20'), {
      target: { value: 'SAVE20' },
    })
    expect(screen.queryByText('Fill in the value for “Promo” before continuing.')).toBeNull()
    expect(nextButton().disabled).toBe(false)
  })

  it('accepts a COPY_CODE button whose example is stored', async () => {
    setup()
    renderWithIntl(
      <StatefulStep3
        tpl={template({
          body_text: 'Body',
          buttons: [{ type: 'COPY_CODE', text: 'Promo', example: 'SAVE20' }],
        })}
      />,
    )

    expect(await screen.findByText('Code for “Promo”')).toBeTruthy()
    expect(screen.getByPlaceholderText('SAVE20')).toBeTruthy()
    expect(screen.queryByText('Fill in the value for “Promo” before continuing.')).toBeNull()
    expect(nextButton().disabled).toBe(false)
  })

  it('seeds and validates a media header URL', async () => {
    setup()
    renderWithIntl(
      <StatefulStep3
        tpl={template({
          header_type: 'image',
          header_media_url: 'https://cdn.test/pic.png',
          body_text: 'Body',
        })}
      />,
    )

    const input = (await screen.findByPlaceholderText(
      'https://example.com/image.jpg',
    )) as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('https://cdn.test/pic.png'))
    expect(screen.getByAltText('Header preview')).toBeTruthy()
    expect(nextButton().disabled).toBe(false)

    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByText('A media URL is required to send this template.')).toBeTruthy()
    expect(nextButton().disabled).toBe(true)

    fireEvent.change(input, { target: { value: 'ftp://bad' } })
    expect(screen.getByText('Enter a valid http(s) URL.')).toBeTruthy()
    expect(nextButton().disabled).toBe(true)

    fireEvent.change(input, { target: { value: 'https://cdn.test/new.png' } })
    expect(screen.queryByText('Enter a valid http(s) URL.')).toBeNull()
    expect(nextButton().disabled).toBe(false)
  })

  it('uses the display-safe contact name in the preview label and sample fallback', async () => {
    const contact = {
      id: 'c1',
      user_id: 'u1',
      account_id: 'acct-1',
      phone: '',
      name: '123456789012345@lid',
      wa_lid: '123456789012345@lid',
      wa_username: 'sweta_wa',
      created_at: '2027-01-01T10:00:00.000Z',
      updated_at: '2027-01-01T10:00:00.000Z',
    } as Contact
    setup({ contact })
    const first = renderWithIntl(<StatefulStep3 tpl={template({ body_text: 'Hello' })} />)
    await waitFor(() => expect(screen.getByText('(@sweta_wa)')).toBeTruthy())
    expect(screen.queryByText(/@lid/)).toBeNull()
    first.unmount()

    setup({ contact: null })
    renderWithIntl(<StatefulStep3 tpl={template({ body_text: 'Hello' })} />)
    await waitFor(() =>
      expect(screen.getByText('(Showing preview with sample data.)')).toBeTruthy(),
    )
    expect(screen.getByText('Hello')).toBeTruthy()
  })

  it('shows the no-preview state for a template with no variables', async () => {
    setup()
    renderWithIntl(<StatefulStep3 tpl={template({ body_text: 'Static body' })} />)

    await waitFor(() => expect(screen.getByText('Preview not available.')).toBeTruthy())
    expect(nextButton().disabled).toBe(false)
  })
})
