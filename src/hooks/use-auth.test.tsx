// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, renderWithIntl, screen } from '@/test/dom'
import { AuthProvider, useAuth } from './use-auth'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))

interface ProfileResult {
  data: unknown
  error: { message: string; details?: string; hint?: string; code?: string } | null
}

function profileRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'profile-1',
    full_name: 'Ada Lovelace',
    email: 'ada@example.test',
    avatar_url: null,
    role: null,
    beta_features: [],
    account_id: 'acct-1',
    account_role: 'owner',
    ...overrides,
  }
}

function makeClient(options: {
  getSession?: () => Promise<{ data: { session: unknown }; error: unknown }>
  profileResult?: () => Promise<ProfileResult>
  accountResult?: () => Promise<{ data: unknown; error: unknown }>
}) {
  const unsubscribe = vi.fn()
  const authStateCallbacks: Array<(event: string, session: unknown) => void> = []
  const profileMaybeSingle = vi.fn(
    options.profileResult ?? (async () => ({ data: profileRow(), error: null })),
  )
  const accountMaybeSingle = vi.fn(
    options.accountResult ??
      (async () => ({ data: { id: 'acct-1', name: 'Acme', default_currency: 'EUR' }, error: null })),
  )
  const client = {
    auth: {
      getSession: vi.fn(
        options.getSession ??
          (async () => ({
            data: { session: { user: { id: 'user-1' } } },
            error: null,
          })),
      ),
      onAuthStateChange: vi.fn((cb: (event: string, session: unknown) => void) => {
        authStateCallbacks.push(cb)
        return { data: { subscription: { unsubscribe } } }
      }),
    },
    from: vi.fn((table: string) => {
      if (table === 'profiles') {
        return { select: () => ({ eq: () => ({ maybeSingle: profileMaybeSingle }) }) }
      }
      if (table === 'accounts') {
        return { select: () => ({ eq: () => ({ maybeSingle: accountMaybeSingle }) }) }
      }
      throw new Error(`unexpected table ${table}`)
    }),
  }
  return { client, unsubscribe, profileMaybeSingle, accountMaybeSingle, authStateCallbacks }
}

function Probe() {
  const auth = useAuth()
  return (
    <div>
      {JSON.stringify({
        loading: auth.loading,
        profileLoading: auth.profileLoading,
        userId: auth.user?.id ?? null,
        profileEmail: auth.profile?.email ?? null,
        accountName: auth.account?.name ?? null,
        defaultCurrency: auth.defaultCurrency,
        accountStatus: auth.accountStatus,
        detail: auth.accountStatusDetail,
      })}
    </div>
  )
}

function probeState(): {
  loading: boolean
  profileLoading: boolean
  userId: string | null
  profileEmail: string | null
  accountName: string | null
  defaultCurrency: string
  accountStatus: string
  detail: string | null
} {
  return JSON.parse(screen.getByText(/^{"loading"/).textContent ?? '{}')
}

async function flush(times = 6) {
  await act(async () => {
    for (let i = 0; i < times; i++) {
      await Promise.resolve()
    }
  })
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

let consoleWarnSpy: ReturnType<typeof vi.spyOn>
let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.createClient.mockReset()
  vi.useFakeTimers()
  consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  consoleWarnSpy.mockRestore()
  consoleErrorSpy.mockRestore()
})

describe('AuthProvider timers', () => {
  it('resolves the session and profile, then cancels the 3 s safety timer', async () => {
    const { client } = makeClient({})
    mocks.createClient.mockReturnValue(client)

    renderWithIntl(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    )
    await flush()

    expect(probeState()).toMatchObject({
      loading: false,
      profileLoading: false,
      userId: 'user-1',
      profileEmail: 'ada@example.test',
      accountName: 'Acme',
      defaultCurrency: 'EUR',
      accountStatus: 'ready',
      detail: null,
    })

    // The safety timer was cleared by the successful init — no timeout warning.
    await advance(5000)
    expect(consoleWarnSpy).not.toHaveBeenCalledWith(
      '[AuthProvider] getSession() timed out after 3s',
    )
  })

  it('falls back to signed-out loading state when getSession hangs past 3 s', async () => {
    const { client } = makeClient({
      getSession: () => new Promise(() => {}),
    })
    mocks.createClient.mockReturnValue(client)

    renderWithIntl(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    )
    await flush()
    expect(probeState()).toMatchObject({ loading: true, profileLoading: true })

    await advance(2999)
    expect(probeState()).toMatchObject({ loading: true, profileLoading: true })

    await advance(1)
    expect(probeState()).toMatchObject({ loading: false, profileLoading: false })
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      '[AuthProvider] getSession() timed out after 3s',
    )
  })

  it('does not fire the safety timer after unmount', async () => {
    const { client, unsubscribe } = makeClient({
      getSession: () => new Promise(() => {}),
    })
    mocks.createClient.mockReturnValue(client)

    const view = renderWithIntl(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    )
    await flush()
    view.unmount()

    await advance(5000)
    expect(consoleWarnSpy).not.toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('retries a failed profile fetch once after 1.5 s and recovers', async () => {
    let attempts = 0
    const { client, profileMaybeSingle } = makeClient({
      profileResult: async () => {
        attempts++
        if (attempts === 1) {
          return { data: null, error: { message: 'temporary outage', details: '', hint: '', code: 'X' } }
        }
        return { data: profileRow(), error: null }
      },
    })
    mocks.createClient.mockReturnValue(client)

    renderWithIntl(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    )
    await flush()

    // First attempt failed; the retry is waiting on the 1.5 s sleep.
    expect(profileMaybeSingle).toHaveBeenCalledTimes(1)
    expect(probeState()).toMatchObject({ loading: false, profileLoading: true, profileEmail: null })

    await advance(1499)
    expect(profileMaybeSingle).toHaveBeenCalledTimes(1)
    await advance(1)
    await flush()

    expect(profileMaybeSingle).toHaveBeenCalledTimes(2)
    expect(probeState()).toMatchObject({
      profileLoading: false,
      profileEmail: 'ada@example.test',
      accountStatus: 'ready',
      detail: null,
    })
    expect(consoleErrorSpy).toHaveBeenCalled()
  })

  it('surfaces the failure when the retry also fails', async () => {
    const { client, profileMaybeSingle } = makeClient({
      profileResult: async () => ({
        data: null,
        error: { message: 'still down', details: '', hint: '', code: 'Y' },
      }),
    })
    mocks.createClient.mockReturnValue(client)

    renderWithIntl(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    )
    await flush()
    expect(profileMaybeSingle).toHaveBeenCalledTimes(1)

    await advance(1500)
    await flush()

    expect(profileMaybeSingle).toHaveBeenCalledTimes(2)
    expect(probeState()).toMatchObject({
      loading: false,
      profileLoading: false,
      profileEmail: null,
      accountStatus: 'error',
      detail: 'still down',
    })
  })
})
