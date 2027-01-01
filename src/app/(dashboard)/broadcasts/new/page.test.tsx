// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import NewBroadcastPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
  accountId: 'acct-1' as string | null,
  sendBroadcast: vi.fn(),
  hookState: { isProcessing: false, progress: 0 },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: mocks.accountId }),
}))
vi.mock('@/hooks/use-broadcast-sending', () => ({
  useBroadcastSending: () => ({
    createAndSendBroadcast: mocks.sendBroadcast,
    isProcessing: mocks.hookState.isProcessing,
    progress: mocks.hookState.progress,
  }),
}))
vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: mocks.toastWarning,
    info: mocks.toastInfo,
  },
}))

vi.mock('@/components/broadcasts/step1-choose-template', () => ({
  Step1ChooseTemplate: ({
    selectedTemplate,
    onSelect,
    onNext,
    onBack,
  }: {
    selectedTemplate: { name: string } | null
    onSelect: (t: unknown) => void
    onNext: () => void
    onBack: () => void
  }) => (
    <div>
      <p>step1 template: {selectedTemplate?.name ?? 'none'}</p>
      <button
        type="button"
        onClick={() =>
          onSelect({
            id: 'tpl-1',
            name: 'promo',
            language: 'en_US',
            header_type: 'text',
            body_text: 'Hi {{1}}',
          })
        }
      >
        pick-template
      </button>
      <button type="button" onClick={onNext}>
        step1-next
      </button>
      <button type="button" onClick={onBack}>
        step1-back
      </button>
    </div>
  ),
}))

vi.mock('@/components/broadcasts/step2-select-audience', () => ({
  Step2SelectAudience: ({
    audience,
    onUpdate,
    onNext,
    onBack,
  }: {
    audience: { type: string }
    onUpdate: (a: unknown) => void
    onNext: () => void
    onBack: () => void
  }) => (
    <div>
      <p>step2 audience: {audience.type}</p>
      <button
        type="button"
        onClick={() =>
          onUpdate({
            type: 'tags',
            tagIds: ['t1'],
            excludeTagIds: ['t2'],
            countryCode: '+91',
            customField: { fieldId: 'f1', operator: 'is', value: 'v' },
            csvContacts: [{ phone: '+1555' }],
          })
        }
      >
        set-audience
      </button>
      <button type="button" onClick={onNext}>
        step2-next
      </button>
      <button type="button" onClick={onBack}>
        step2-back
      </button>
    </div>
  ),
}))

vi.mock('@/components/broadcasts/step3-personalize', () => ({
  Step3Personalize: ({
    template,
    variables,
    onUpdate,
    headerMediaUrl,
    onHeaderMediaUrlChange,
    headerText,
    onHeaderTextChange,
    buttonParams,
    onButtonParamChange,
    onNext,
    onBack,
  }: {
    template: { name: string }
    variables: Record<string, unknown>
    onUpdate: (v: Record<string, unknown>) => void
    headerMediaUrl: string
    onHeaderMediaUrlChange: (v: string) => void
    headerText: string
    onHeaderTextChange: (v: string) => void
    buttonParams: Record<number, string>
    onButtonParamChange: (index: number, value: string) => void
    onNext: () => void
    onBack: () => void
  }) => (
    <div>
      <p>
        step3 {template.name} vars={JSON.stringify(variables)} media={headerMediaUrl} header=
        {headerText} buttons={JSON.stringify(buttonParams)}
      </p>
      <button
        type="button"
        onClick={() => onUpdate({ '1': { type: 'static', value: 'Ada' } })}
      >
        set-vars
      </button>
      <button
        type="button"
        onClick={() => onHeaderMediaUrlChange('https://cdn.test/pic.png')}
      >
        set-media
      </button>
      <button type="button" onClick={() => onHeaderTextChange('Head')}>
        set-header
      </button>
      <button type="button" onClick={() => onButtonParamChange(0, 'promo')}>
        set-button
      </button>
      <button type="button" onClick={onNext}>
        step3-next
      </button>
      <button type="button" onClick={onBack}>
        step3-back
      </button>
    </div>
  ),
}))

vi.mock('@/components/broadcasts/step4-schedule-send', () => ({
  Step4ScheduleSend: ({
    name,
    onNameChange,
    onSend,
    onSaveDraft,
    onBack,
    isProcessing,
    progress,
  }: {
    name: string
    onNameChange: (v: string) => void
    onSend: () => void
    onSaveDraft?: () => void
    onBack: () => void
    isProcessing: boolean
    progress: number
  }) => (
    <div>
      <p>
        step4 name={name} processing={String(isProcessing)} progress={progress}
      </p>
      <input
        aria-label="broadcast-name"
        value={name}
        onChange={(e) => onNameChange(e.target.value)}
      />
      <button type="button" onClick={onSend}>
        send
      </button>
      <button type="button" onClick={onSaveDraft}>
        save-draft
      </button>
      <button type="button" onClick={onBack}>
        step4-back
      </button>
    </div>
  ),
}))

interface SetupOptions {
  session?: { user: { id: string } } | null
  insertError?: { message: string } | null
}

function setup(options: SetupOptions = {}) {
  const supabase = createSupabaseMock({
    session: options.session === undefined ? { user: { id: 'user-1' } } : options.session,
    resolve: (call: QueryCall) => {
      if (call.table === 'broadcasts' && hasOp(call, 'insert')) {
        return { data: null, error: options.insertError ?? null }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

function goToStep4() {
  fireEvent.click(screen.getByRole('button', { name: 'pick-template' }))
  fireEvent.click(screen.getByRole('button', { name: 'step1-next' }))
  fireEvent.click(screen.getByRole('button', { name: 'step2-next' }))
  fireEvent.click(screen.getByRole('button', { name: 'step3-next' }))
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
  mocks.accountId = 'acct-1'
  mocks.sendBroadcast.mockReset()
  mocks.hookState = { isProcessing: false, progress: 0 }
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  mocks.toastWarning.mockReset()
  mocks.toastInfo.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
  vi.unstubAllGlobals()
})

describe('NewBroadcastPage', () => {
  it('walks through the wizard steps and passes state between them', () => {
    setup()
    renderWithIntl(<NewBroadcastPage />)

    expect(screen.getByText('New Broadcast')).toBeTruthy()
    expect(screen.getByText('Template')).toBeTruthy()
    expect(screen.getByText('Audience')).toBeTruthy()
    expect(screen.getByText('Personalize')).toBeTruthy()
    expect(screen.getByText('Send')).toBeTruthy()
    expect(screen.getByText('step1 template: none')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'step1-back' }))
    expect(mocks.push).toHaveBeenCalledWith('/broadcasts')

    fireEvent.click(screen.getByRole('button', { name: 'pick-template' }))
    expect(screen.getByText('step1 template: promo')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'step1-next' }))

    expect(screen.getByText('step2 audience: all')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'step2-back' }))
    expect(screen.getByText('step1 template: promo')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'step1-next' }))

    fireEvent.click(screen.getByRole('button', { name: 'set-audience' }))
    expect(screen.getByText('step2 audience: tags')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'step2-next' }))

    expect(
      screen.getByText(
        'step3 promo vars={} media= header= buttons={}',
      ),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'set-vars' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-media' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-header' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-button' }))
    expect(
      screen.getByText(
        'step3 promo vars={"1":{"type":"static","value":"Ada"}} media=https://cdn.test/pic.png header=Head buttons={"0":"promo"}',
      ),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'step3-back' }))
    expect(screen.getByText('step2 audience: tags')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'step2-next' }))
    fireEvent.click(screen.getByRole('button', { name: 'step3-next' }))

    expect(screen.getByText('step4 name= processing=false progress=0')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('broadcast-name'), {
      target: { value: 'Summer blast' },
    })
    expect(screen.getByText('step4 name=Summer blast processing=false progress=0')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'step4-back' }))
    expect(screen.getByText(/^step3 promo/)).toBeTruthy()
  })

  it('reflects hook processing state and progress on the final step', () => {
    setup()
    mocks.hookState = { isProcessing: true, progress: 60 }
    renderWithIntl(<NewBroadcastPage />)
    goToStep4()

    expect(screen.getByText('step4 name= processing=true progress=60')).toBeTruthy()
  })

  it('sends the composed broadcast payload and navigates to the detail page', async () => {
    setup()
    mocks.sendBroadcast.mockResolvedValue({ broadcastId: 'bc-7', interruption: null })
    renderWithIntl(<NewBroadcastPage />)

    fireEvent.click(screen.getByRole('button', { name: 'pick-template' }))
    fireEvent.click(screen.getByRole('button', { name: 'step1-next' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-audience' }))
    fireEvent.click(screen.getByRole('button', { name: 'step2-next' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-vars' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-media' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-header' }))
    fireEvent.click(screen.getByRole('button', { name: 'set-button' }))
    fireEvent.click(screen.getByRole('button', { name: 'step3-next' }))
    fireEvent.change(screen.getByLabelText('broadcast-name'), {
      target: { value: 'Summer blast' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/broadcasts/bc-7'))

    expect(mocks.sendBroadcast).toHaveBeenCalledWith({
      name: 'Summer blast',
      template: expect.objectContaining({ name: 'promo' }),
      audience: {
        type: 'tags',
        tagIds: ['t1'],
        customField: { fieldId: 'f1', operator: 'is', value: 'v' },
        csvContacts: [{ phone: '+1555' }],
        excludeTagIds: ['t2'],
        countryCode: '+91',
      },
      variables: { '1': { type: 'static', value: 'Ada' } },
      headerMediaUrl: 'https://cdn.test/pic.png',
      headerText: 'Head',
      buttonParams: { 0: 'promo' },
    })
    expect(mocks.toastWarning).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('warns or errors on delivery interruptions and surfaces send failures', async () => {
    setup()
    renderWithIntl(<NewBroadcastPage />)
    goToStep4()

    mocks.sendBroadcast.mockResolvedValueOnce({
      broadcastId: 'bc-1',
      interruption: 'lease_lost',
    })
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/broadcasts/bc-1'))
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      'Another delivery took over this broadcast, so this tab stopped sending. Open the broadcast to follow its progress.',
    )

    mocks.push.mockReset()
    mocks.sendBroadcast.mockResolvedValueOnce({
      broadcastId: 'bc-2',
      interruption: 'lease_error',
    })
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/broadcasts/bc-2'))
    expect(mocks.toastError).toHaveBeenCalledWith(
      'Sending stopped because the connection to the server dropped. Open the broadcast and select Resume sending to reach the remaining recipients. The button appears within 5 minutes.',
    )

    mocks.push.mockReset()
    mocks.sendBroadcast.mockResolvedValueOnce({
      broadcastId: 'bc-3',
      interruption: 'cancelled',
    })
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/broadcasts/bc-3'))
    expect(mocks.toastInfo).toHaveBeenCalledWith(
      'Broadcast cancelled — sending stopped.',
    )

    mocks.sendBroadcast.mockRejectedValueOnce(new Error('No contacts found for this audience.'))
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('No contacts found for this audience.'),
    )
    expect(consoleErrorSpy).toHaveBeenCalled()

    mocks.sendBroadcast.mockRejectedValueOnce('nope')
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Broadcast failed'))
  })

  it('saves a draft broadcast row and reports insert failures', async () => {
    const supabase = setup({ insertError: { message: 'permission denied' } })
    renderWithIntl(<NewBroadcastPage />)
    goToStep4()

    fireEvent.click(screen.getByRole('button', { name: 'save-draft' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Give the broadcast a name before saving a draft.',
      ),
    )
    expect(
      supabase.calls.find((call) => call.table === 'broadcasts'),
    ).toBeUndefined()

    fireEvent.change(screen.getByLabelText('broadcast-name'), {
      target: { value: '  Draft name  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'save-draft' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Failed to save draft: permission denied',
      ),
    )
    expect(mocks.push).not.toHaveBeenCalled()

    supabase.calls.length = 0
    const second = setup()
    fireEvent.click(screen.getByRole('button', { name: 'save-draft' }))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Draft saved'))
    expect(mocks.push).toHaveBeenCalledWith('/broadcasts')

    const insert = second.calls.find(
      (call) => call.table === 'broadcasts' && hasOp(call, 'insert'),
    )
    expect(findOp(insert!, 'insert')!.args[0]).toEqual({
      user_id: 'user-1',
      account_id: 'acct-1',
      name: 'Draft name',
      template_name: 'promo',
      template_language: 'en_US',
      template_variables: {},
      audience_filter: {
        type: 'all',
        tagIds: undefined,
        countryCode: undefined,
      },
      status: 'draft',
      total_recipients: 0,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      replied_count: 0,
      failed_count: 0,
    })
  })

  it('guards draft saving when signed out or unlinked from an account', async () => {
    setup({ session: null })
    const first = renderWithIntl(<NewBroadcastPage />)
    goToStep4()
    fireEvent.change(screen.getByLabelText('broadcast-name'), {
      target: { value: 'Draft' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'save-draft' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Not signed in.'))
    first.unmount()

    mocks.accountId = null
    setup()
    renderWithIntl(<NewBroadcastPage />)
    goToStep4()
    fireEvent.change(screen.getByLabelText('broadcast-name'), {
      target: { value: 'Draft' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'save-draft' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Your profile is not linked to an account.',
      ),
    )
  })
})
