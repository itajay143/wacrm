// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, renderWithIntl } from '@/test/dom'
import { PresenceHeartbeat } from './presence-heartbeat'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  accountId: 'acct-1' as string | null,
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: mocks.accountId }) }))

const BASE = new Date('2027-01-02T12:00:00.000Z').getTime()

function setup(rpcImpl?: () => Promise<{ error: { message: string } | null }>) {
  const rpc = vi.fn(rpcImpl ?? (async () => ({ error: null })))
  mocks.createClient.mockReturnValue({ rpc })
  return { rpc }
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  })
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.accountId = 'acct-1'
  vi.useFakeTimers()
  vi.setSystemTime(BASE)
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  consoleErrorSpy.mockRestore()
  delete (document as unknown as { hidden?: unknown }).hidden
})

describe('PresenceHeartbeat', () => {
  it('beats online on mount and then every 30 s', async () => {
    const { rpc } = setup()
    const view = renderWithIntl(<PresenceHeartbeat />)
    await flush()
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'online' })

    await advance(29_999)
    expect(rpc).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'online' })

    await advance(30_000)
    expect(rpc).toHaveBeenCalledTimes(3)
    view.unmount()
  })

  it('coalesces a focus + visibilitychange double-fire within 1 s', async () => {
    const { rpc } = setup()
    const view = renderWithIntl(<PresenceHeartbeat />)
    await flush()
    expect(rpc).toHaveBeenCalledTimes(1)

    // Within 1 s of the mount beat the refocus burst is swallowed.
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    expect(rpc).toHaveBeenCalledTimes(1)

    await advance(2000)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    // One immediate beat, the duplicate in the same burst is coalesced.
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'online' })
    view.unmount()
  })

  it('reports away while the tab is hidden and online again on return', async () => {
    const { rpc } = setup()
    let hidden = false
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    })
    const view = renderWithIntl(<PresenceHeartbeat />)
    await flush()
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'online' })
    // Past the 1 s burst-coalescing window before switching tabs.
    await advance(2000)

    hidden = true
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'away' })

    await advance(30_000)
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'away' })

    hidden = false
    await advance(2000)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flush()
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'online' })
    view.unmount()
  })

  it('flips to away after five minutes without input and back to online on activity', async () => {
    const { rpc } = setup()
    const view = renderWithIntl(<PresenceHeartbeat />)
    await flush()

    await advance(330_000)
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'away' })

    await act(async () => {
      document.dispatchEvent(new Event('keydown'))
    })
    await advance(30_000)
    expect(rpc).toHaveBeenLastCalledWith('touch_presence', { p_status: 'online' })
    view.unmount()
  })

  it('does not beat when no account is linked', async () => {
    mocks.accountId = null
    const { rpc } = setup()
    const view = renderWithIntl(<PresenceHeartbeat />)
    await flush()
    await advance(120_000)
    expect(rpc).not.toHaveBeenCalled()
    expect(mocks.createClient).not.toHaveBeenCalled()
    view.unmount()
  })

  it('clears the interval and listeners on unmount', async () => {
    const { rpc } = setup()
    const view = renderWithIntl(<PresenceHeartbeat />)
    await flush()
    expect(rpc).toHaveBeenCalledTimes(1)

    view.unmount()
    await advance(120_000)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('keydown'))
    })
    await flush()
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('logs a failed beat without stopping the heartbeat', async () => {
    const { rpc } = setup(async () => ({ error: { message: 'rpc missing' } }))
    const view = renderWithIntl(<PresenceHeartbeat />)
    await flush()
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[PresenceHeartbeat] touch_presence failed:',
      'rpc missing',
    )
    await advance(30_000)
    expect(rpc).toHaveBeenCalledTimes(2)
    view.unmount()
  })
})
