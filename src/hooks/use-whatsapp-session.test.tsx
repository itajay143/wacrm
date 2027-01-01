// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { act, jsonResponse, renderHook, waitFor } from '@/test/dom'
import type { WorkerSessionSnapshot } from '@/lib/whatsapp/worker-protocol'
import { useWhatsAppSession } from './use-whatsapp-session'

function snapshot(overrides: Partial<WorkerSessionSnapshot> = {}): WorkerSessionSnapshot {
  return {
    accountId: 'acct-1',
    provider: 'baileys',
    status: 'disconnected',
    qr: null,
    meJid: null,
    meLid: null,
    phoneE164: null,
    pushName: null,
    lastConnectedAt: null,
    lastDisconnectCode: null,
    lastError: null,
    reconnectAttempts: 0,
    workerId: 'worker-1',
    updatedAt: '2027-01-01T10:00:00.000Z',
    ...overrides,
  }
}

const READY_WORKER = { configured: true, reachable: true, error: null }

function statusPayload(session: WorkerSessionSnapshot | null) {
  return { provider: 'baileys', session, worker: READY_WORKER }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('useWhatsAppSession', () => {
  it('fetches the session status once on mount and exposes the snapshot', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('/api/whatsapp/session/status')
      return jsonResponse(statusPayload(snapshot({ status: 'connected', phoneE164: '+15551234567' })))
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    expect(result.current.loading).toBe(true)

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.session?.status).toBe('connected')
    expect(result.current.session?.phoneE164).toBe('+15551234567')
    expect(result.current.worker).toEqual(READY_WORKER)
    expect(result.current.error).toBeNull()
    expect(fetchMock).toHaveBeenCalledWith('/api/whatsapp/session/status', { cache: 'no-store' })
    unmount()
  })

  it('exposes the provider and removal message for legacy cloud_api accounts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          provider: 'cloud_api',
          session: null,
          worker: { configured: true, reachable: false, error: null },
          reason: 'cloud_api_removed',
          message: 'WhatsApp Cloud API is no longer supported.',
        }),
      ),
    )

    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.provider).toBe('cloud_api')
    expect(result.current.session).toBeNull()
    expect(result.current.message).toBe('WhatsApp Cloud API is no longer supported.')
    unmount()
  })

  it('does not fetch or poll when disabled', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const { result, unmount } = renderHook(() => useWhatsAppSession(false))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.current.session).toBeNull()
    unmount()
  })

  it('polls every 5s when idle and every 2s while pairing', async () => {
    vi.useFakeTimers()
    let status: WorkerSessionSnapshot = snapshot({ status: 'disconnected' })
    const fetchMock = vi.fn(async () => jsonResponse(statusPayload(status)))
    vi.stubGlobal('fetch', fetchMock)

    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current.session?.status).toBe('disconnected')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_999)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    status = snapshot({
      status: 'pairing',
      qr: { value: 'qr-1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.current.session?.status).toBe('pairing')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    unmount()
  })

  it('posts session commands, updates the snapshot and refetches status', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/whatsapp/session/status') {
        return jsonResponse(statusPayload(snapshot({ status: 'connected' })))
      }
      if (url === '/api/whatsapp/session/connect') {
        expect(init).toMatchObject({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
        return jsonResponse({
          success: true,
          command_id: 'cmd-1',
          session: snapshot({ status: 'connecting' }),
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let actionPromise: Promise<{ ok: boolean; error?: string }> = Promise.resolve({ ok: true })
    await act(async () => {
      actionPromise = result.current.connect()
    })
    const outcome = await actionPromise
    expect(outcome).toEqual({ ok: true })
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/whatsapp/session/connect')).toBe(
      true,
    )
    // Status is refetched after the command.
    const statusCalls = fetchMock.mock.calls.filter(
      ([url]) => String(url) === '/api/whatsapp/session/status',
    )
    expect(statusCalls.length).toBeGreaterThanOrEqual(2)
    expect(result.current.session?.status).toBe('connected')
    expect(result.current.busy).toBe(false)
    unmount()
  })

  it('treats a queued 202 response as success', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/whatsapp/session/status') {
        return jsonResponse(statusPayload(snapshot({ status: 'disconnected' })))
      }
      if (url === '/api/whatsapp/session/restart') {
        return jsonResponse({ success: true, queued: true, command_id: 'cmd-2' }, 202)
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let outcome: { ok: boolean; error?: string } = { ok: false }
    await act(async () => {
      outcome = await result.current.restart()
    })
    expect(outcome).toEqual({ ok: true })
    expect(result.current.error).toBeNull()
    unmount()
  })

  it('maps command errors to the action result and error state', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/whatsapp/session/status') {
        return jsonResponse(statusPayload(snapshot()))
      }
      return jsonResponse({ error: 'WhatsApp Web is not enabled' }, 400)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let outcome: { ok: boolean; error?: string } = { ok: true }
    await act(async () => {
      outcome = await result.current.disconnect()
    })
    expect(outcome).toEqual({ ok: false, error: 'WhatsApp Web is not enabled' })
    expect(result.current.error).toBe('WhatsApp Web is not enabled')
    expect(result.current.busy).toBe(false)
    unmount()
  })

  it('handles HTTP and network errors from the status endpoint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'worker down' }, 503)),
    )
    const first = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(first.result.current.loading).toBe(false))
    expect(first.result.current.error).toBe('worker down')
    first.unmount()

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({}, 500)),
    )
    const second = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(second.result.current.loading).toBe(false))
    expect(second.result.current.error).toBe('HTTP 500')
    second.unmount()

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline')
      }),
    )
    const third = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(third.result.current.loading).toBe(false))
    expect(third.result.current.error).toBe('offline')
    third.unmount()
  })

  it('returns the failure from a network error during a command', async () => {
    let call = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call++
        if (call === 1) return jsonResponse(statusPayload(snapshot()))
        throw new Error('network down')
      }),
    )
    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let outcome: { ok: boolean; error?: string } = { ok: true }
    await act(async () => {
      outcome = await result.current.logout()
    })
    expect(outcome).toEqual({ ok: false, error: 'network down' })
    expect(result.current.error).toBe('network down')
    unmount()
  })

  it('refresh() re-reads the status endpoint', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(statusPayload(snapshot())))
    vi.stubGlobal('fetch', fetchMock)
    const { result, unmount } = renderHook(() => useWhatsAppSession(true))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const before = fetchMock.mock.calls.length
    await act(async () => {
      await result.current.refresh()
    })
    expect(fetchMock.mock.calls.length).toBe(before + 1)
    unmount()
  })
})
