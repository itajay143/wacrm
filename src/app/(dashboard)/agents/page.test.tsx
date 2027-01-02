// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import AgentsPage from './page'

const mocks = vi.hoisted(() => ({
  auth: { accountRole: 'admin' as string | null },
}))

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => mocks.auth }))
vi.mock('@/components/agents/ai-playground', () => ({
  AiPlayground: ({ onGoToSetup }: { onGoToSetup: () => void }) => (
    <div>
      mock-playground
      <button onClick={onGoToSetup}>mock-go-to-setup</button>
    </div>
  ),
}))
vi.mock('@/components/agents/ai-usage', () => ({
  AiUsageCard: () => <div>mock-usage</div>,
}))
vi.mock('@/components/settings/ai-config', () => ({
  AiConfig: () => <div>mock-ai-config</div>,
}))

function stubConfig(body: unknown, ok = true) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/ai/config') {
      return {
        ok,
        status: ok ? 200 : 500,
        json: async () => body,
      } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  mocks.auth.accountRole = 'admin'
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AgentsPage', () => {
  it('lands a configured account on the Playground tab', async () => {
    const fetchMock = stubConfig({ configured: true })
    renderWithIntl(<AgentsPage />)

    expect(screen.getByText('AI Agents')).toBeTruthy()
    expect(await screen.findByText('mock-playground')).toBeTruthy()
    expect(screen.queryByText('mock-ai-config')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Playground' }).getAttribute('aria-selected')).toBe('true')
    expect(fetchMock).toHaveBeenCalledWith('/api/ai/config')
  })

  it('lands an unconfigured account on the Setup tab', async () => {
    stubConfig({ configured: false })
    renderWithIntl(<AgentsPage />)

    expect(await screen.findByText('mock-ai-config')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Setup' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByText('mock-playground')).toBeNull()
  })

  it('falls back to Setup when the config request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down')
      })
    )
    renderWithIntl(<AgentsPage />)

    expect(await screen.findByText('mock-ai-config')).toBeTruthy()
  })

  it('switches tabs and lets the playground send the user to Setup', async () => {
    stubConfig({ configured: true })
    renderWithIntl(<AgentsPage />)

    await screen.findByText('mock-playground')
    fireEvent.click(screen.getByRole('button', { name: 'mock-go-to-setup' }))
    expect(await screen.findByText('mock-ai-config')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Playground' }))
    expect(await screen.findByText('mock-playground')).toBeTruthy()
  })

  it('shows the Usage tab only to roles that can edit settings', async () => {
    stubConfig({ configured: true })
    const view = renderWithIntl(<AgentsPage />)

    await screen.findByText('mock-playground')
    expect(screen.getByRole('tab', { name: 'Usage' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Usage' }))
    expect(await screen.findByText('mock-usage')).toBeTruthy()
    view.unmount()

    mocks.auth.accountRole = 'agent'
    renderWithIntl(<AgentsPage />)
    await waitFor(() => expect(screen.getByText('mock-playground')).toBeTruthy())
    expect(screen.queryByRole('tab', { name: 'Usage' })).toBeNull()
  })
})
