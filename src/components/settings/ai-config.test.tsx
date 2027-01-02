// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { AI_PROVIDER_DEFAULT_MODEL } from '@/lib/ai/defaults'
import { AiConfig } from './ai-config'

const mocks = vi.hoisted(() => ({
  auth: {
    accountId: 'acct-1' as string | null,
    accountRole: 'admin' as string | null,
    profileLoading: false,
  },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  invalidate: vi.fn(),
  fetchMembers: vi.fn(async () => []),
}))

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => mocks.auth }))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))
vi.mock('@/lib/ai/account-status-cache', () => ({
  invalidateAiAccountStatus: mocks.invalidate,
}))
vi.mock('@/lib/account/members', () => ({
  fetchAccountMembers: mocks.fetchMembers,
  memberLabel: (m: { user_id: string }) => m.user_id,
}))
vi.mock('./ai-knowledge', () => ({
  AiKnowledgeCard: ({ hasEmbeddingsKey }: { hasEmbeddingsKey: boolean }) => (
    <div>mock-knowledge embeddings:{String(hasEmbeddingsKey)}</div>
  ),
}))

interface ConfigFixture {
  configured?: boolean
  provider?: string
  model?: string
  base_url?: string | null
  has_key?: boolean
  has_embeddings_key?: boolean
  system_prompt?: string | null
  is_active?: boolean
  auto_reply_enabled?: boolean
  auto_reply_max_per_conversation?: number
  handoff_agent_id?: string | null
}

const UNCONFIGURED: ConfigFixture = { configured: false }

function stubFetch(
  options: {
    config?: ConfigFixture | 'error'
    save?: (body: Record<string, unknown>) => { ok: boolean; json?: unknown }
    test?: { ok: boolean; json?: unknown } | 'throw'
    remove?: { ok: boolean; json?: unknown }
  } = {}
) {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined
    calls.push({ url, method, body })

    if (url === '/api/ai/config' && method === 'GET') {
      if (options.config === 'error') {
        return { ok: false, status: 500, json: async () => ({ error: 'config unavailable' }) } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => options.config ?? UNCONFIGURED,
      } as Response
    }
    if (url === '/api/ai/config' && method === 'POST') {
      const result = options.save?.(body ?? {}) ?? { ok: true, json: { ok: true } }
      return {
        ok: result.ok,
        status: result.ok ? 200 : 400,
        json: async () => result.json ?? {},
      } as Response
    }
    if (url === '/api/ai/test' && method === 'POST') {
      if (options.test === 'throw') throw new Error('network down')
      const result = options.test ?? { ok: true }
      return {
        ok: result.ok,
        status: result.ok ? 200 : 400,
        json: async () => result.json ?? {},
      } as Response
    }
    if (url === '/api/ai/config' && method === 'DELETE') {
      const result = options.remove ?? { ok: true }
      return {
        ok: result.ok,
        status: result.ok ? 200 : 500,
        json: async () => result.json ?? {},
      } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

beforeEach(() => {
  mocks.auth.accountId = 'acct-1'
  mocks.auth.accountRole = 'admin'
  mocks.auth.profileLoading = false
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  mocks.invalidate.mockReset()
  mocks.fetchMembers.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AiConfig', () => {
  it('loads an existing configuration into the form', async () => {
    const { calls } = stubFetch({
      config: {
        configured: true,
        provider: 'openai',
        model: 'gpt-4o-mini',
        has_key: true,
        has_embeddings_key: true,
        system_prompt: 'Be concise.',
        is_active: true,
        auto_reply_enabled: true,
        auto_reply_max_per_conversation: 4,
      },
    })
    renderWithIntl(<AiConfig />)

    expect(await screen.findByText('Agent setup')).toBeTruthy()
    expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('gpt-4o-mini')
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe(
      '••••••••••••••••'
    )
    expect((screen.getByLabelText(/Business context/ ) as HTMLTextAreaElement).value).toBe(
      'Be concise.'
    )
    expect(screen.getByText('mock-knowledge embeddings:true')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Remove/ })).toBeTruthy()
    expect(calls.filter((c) => c.url === '/api/ai/config' && c.method === 'GET')).toHaveLength(1)
    expect(mocks.fetchMembers).toHaveBeenCalled()
  })

  it('reports load failures without breaking the page', async () => {
    stubFetch({ config: 'error' })
    renderWithIntl(<AiConfig />)

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('config unavailable'),
    )
    expect(screen.getByText('Agent setup')).toBeTruthy()
  })

  it('validates model and API key before saving', async () => {
    stubFetch()
    renderWithIntl(<AiConfig />)

    await screen.findByText('Agent setup')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(mocks.toastError).toHaveBeenCalledWith('Enter your API key.')

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: '  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(mocks.toastError).toHaveBeenCalledWith('Enter a model name.')
  })

  it('saves the configuration payload and refetches', async () => {
    const { calls } = stubFetch()
    renderWithIntl(<AiConfig />)

    await screen.findByText('Agent setup')
    fireEvent.change(screen.getByLabelText('API key'), {
      target: { value: ' sk-live-test ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('AI assistant saved.'),
    )
    expect(mocks.invalidate).toHaveBeenCalled()
    const post = calls.find((c) => c.url === '/api/ai/config' && c.method === 'POST')
    expect(post?.body).toEqual({
      provider: 'openai',
      model: AI_PROVIDER_DEFAULT_MODEL.openai,
      base_url: null,
      api_key: 'sk-live-test',
      embeddings_api_key: undefined,
      system_prompt: null,
      is_active: false,
      auto_reply_enabled: false,
      auto_reply_max_per_conversation: 3,
      handoff_agent_id: null,
    })
    await waitFor(() =>
      expect(calls.filter((c) => c.url === '/api/ai/config' && c.method === 'GET').length).toBeGreaterThanOrEqual(2),
    )
  })

  it('surfaces save errors from the server', async () => {
    stubFetch({ save: () => ({ ok: false, json: { error: 'invalid key' } }) })
    renderWithIntl(<AiConfig />)

    await screen.findByText('Agent setup')
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-bad' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('invalid key'))
  })

  it('tests the key through /api/ai/test and reports success or rejection', async () => {
    const { calls } = stubFetch()
    renderWithIntl(<AiConfig />)

    await screen.findByText('Agent setup')
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-test' } })
    fireEvent.click(screen.getByRole('button', { name: /Test key/ }))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Key works — the provider responded.'),
    )
    expect(calls.find((c) => c.url === '/api/ai/test')?.body).toEqual({
      provider: 'openai',
      model: AI_PROVIDER_DEFAULT_MODEL.openai,
      base_url: null,
      api_key: 'sk-test',
    })

    stubFetch({ test: { ok: false, json: { error: 'bad key' } } })
    fireEvent.click(screen.getByRole('button', { name: /Test key/ }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('bad key'))

    stubFetch({ test: 'throw' })
    fireEvent.click(screen.getByRole('button', { name: /Test key/ }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not reach the provider.'),
    )
  })

  it('removes a configured provider and reports failures', async () => {
    stubFetch({
      config: { configured: true, provider: 'openai', model: 'gpt-4o-mini', has_key: true },
      remove: { ok: false, json: { error: 'cannot remove' } },
    })
    renderWithIntl(<AiConfig />)

    await screen.findByRole('button', { name: /Remove/ })
    fireEvent.click(screen.getByRole('button', { name: /Remove/ }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('cannot remove'))

    stubFetch({
      config: { configured: true, provider: 'openai', model: 'gpt-4o-mini', has_key: true },
    })
    fireEvent.click(screen.getByRole('button', { name: /Remove/ }))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith('AI configuration removed.'),
    )
  })

  it('disables editing for roles that cannot edit settings', async () => {
    mocks.auth.accountRole = 'agent'
    stubFetch()
    renderWithIntl(<AiConfig />)

    expect(
      await screen.findByText('Only admins and owners can change the AI configuration.')
    ).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText('Model') as HTMLInputElement).disabled).toBe(true)
  })
})
