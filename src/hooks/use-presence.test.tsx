// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, renderHook } from '@/test/dom'
import { createSupabaseMock } from '@/test/supabase-mock'
import { usePresence } from './use-presence'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  accountId: 'acct-1' as string | null,
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: mocks.accountId }) }))

const BASE = new Date('2027-01-02T12:00:00.000Z').getTime()

type PresenceRow = { user_id: string; status: string; last_seen_at: string }

function setup(rows: PresenceRow[]) {
  const supabase = createSupabaseMock({
    resolve: (call) => {
      if (call.table === 'member_presence') return { data: rows, error: null }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

async function flush(times = 6) {
  await act(async () => {
    for (let i = 0; i < times; i++) await Promise.resolve()
  })
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.accountId = 'acct-1'
  vi.useFakeTimers()
  vi.setSystemTime(BASE)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('usePresence', () => {
  it('loads the snapshot, derives online, and re-derives offline on the 15 s tick', async () => {
    const supabase = setup([
      { user_id: 'u1', status: 'online', last_seen_at: new Date(BASE).toISOString() },
    ])
    const { result, unmount } = renderHook(() => usePresence(true))
    await flush()

    expect(result.current.getPresence('u1')).toBe('online')
    expect(result.current.getRow('u1')).toEqual({
      status: 'online',
      last_seen_at: new Date(BASE).toISOString(),
    })
    expect(result.current.now).toBe(BASE)

    await advance(75_000)
    expect(result.current.now).toBe(BASE + 75_000)
    // Exactly at the staleness threshold the member is still online.
    expect(result.current.getPresence('u1')).toBe('online')

    await advance(15_000)
    expect(result.current.now).toBe(BASE + 90_000)
    expect(result.current.getPresence('u1')).toBe('offline')

    unmount()
    expect(supabase.client.removeChannel).toHaveBeenCalledWith(supabase.channel)
    const frozenNow = result.current.now
    await advance(60_000)
    expect(result.current.now).toBe(frozenNow)
  })

  it('merges realtime inserts, updates and deletes into the presence map', async () => {
    const supabase = setup([])
    const { result, unmount } = renderHook(() => usePresence(true))
    await flush()
    expect(result.current.getPresence('u1')).toBe('offline')

    expect(supabase.channelHandlers).toHaveLength(1)
    const handler = supabase.channelHandlers[0].callback
    act(() => {
      handler({
        eventType: 'INSERT',
        new: { user_id: 'u1', status: 'online', last_seen_at: new Date(BASE).toISOString() },
      })
    })
    expect(result.current.getPresence('u1')).toBe('online')

    act(() => {
      handler({
        eventType: 'UPDATE',
        new: { user_id: 'u1', status: 'away', last_seen_at: new Date(BASE).toISOString() },
      })
    })
    expect(result.current.getPresence('u1')).toBe('away')

    act(() => {
      handler({ eventType: 'DELETE', old: { user_id: 'u1' } })
    })
    expect(result.current.getPresence('u1')).toBe('offline')
    unmount()
  })

  it('keeps a newer realtime row over a staler snapshot that resolves later', async () => {
    const olderSeen = new Date(BASE - 10_000).toISOString()
    const newerSeen = new Date(BASE).toISOString()
    let resolveSnapshot!: (value: { data: PresenceRow[]; error: null }) => void
    const supabase = createSupabaseMock({
      resolve: (call) => {
        if (call.table === 'member_presence') {
          return new Promise<{ data: PresenceRow[]; error: null }>((resolve) => {
            resolveSnapshot = resolve
          }) as unknown as { data: unknown; error: unknown }
        }
        return undefined
      },
    })
    mocks.createClient.mockReturnValue(supabase.client)

    const { result, unmount } = renderHook(() => usePresence(true))
    await act(async () => {
      await Promise.resolve()
    })
    expect(supabase.channelHandlers).toHaveLength(1)

    act(() => {
      supabase.channelHandlers[0].callback({
        eventType: 'UPDATE',
        new: { user_id: 'u1', status: 'online', last_seen_at: newerSeen },
      })
    })
    expect(result.current.getPresence('u1')).toBe('online')

    await act(async () => {
      resolveSnapshot({
        data: [{ user_id: 'u1', status: 'away', last_seen_at: olderSeen }],
        error: null,
      })
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
    expect(result.current.getRow('u1')).toEqual({ status: 'online', last_seen_at: newerSeen })
    expect(result.current.getPresence('u1')).toBe('online')
    unmount()
  })

  it('does not subscribe or tick when disabled or unlinked', async () => {
    const supabase = setup([])
    const disabled = renderHook(() => usePresence(false))
    await flush(2)
    expect(supabase.calls).toHaveLength(0)
    expect(supabase.channel.on).not.toHaveBeenCalled()
    expect(disabled.result.current.getPresence('u1')).toBe('offline')
    disabled.unmount()

    mocks.accountId = null
    const unlinked = renderHook(() => usePresence(true))
    await flush(2)
    expect(supabase.calls).toHaveLength(0)
    expect(supabase.channel.on).not.toHaveBeenCalled()
    unlinked.unmount()
  })
})
