// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { jsonResponse, renderHook, waitFor } from '@/test/dom'
import { useWindowGuardrail } from './use-window-guardrail'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useWindowGuardrail', () => {
  it('starts enforced and resolves to disabled when the account turns the guardrail off', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          provider: 'baileys',
          local_templates: true,
          enforce_24h_window: false,
        }),
      ),
    )
    const { result } = renderHook(() => useWindowGuardrail())

    expect(result.current).toEqual({ loaded: false, enforced: true })
    await waitFor(() =>
      expect(result.current).toEqual({ loaded: true, enforced: false }),
    )
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/whatsapp/provider', {
      cache: 'no-store',
    })
  })

  it('stays enforced when the provider enables the guardrail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          provider: 'baileys',
          local_templates: true,
          enforce_24h_window: true,
        }),
      ),
    )
    const { result } = renderHook(() => useWindowGuardrail())

    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.enforced).toBe(true)
  })

  it('fails safe to enforced when the provider lookup fails or returns an error status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'down' }, 500)))
    const first = renderHook(() => useWindowGuardrail())
    await waitFor(() => expect(first.result.current.loaded).toBe(true))
    expect(first.result.current.enforced).toBe(true)
    first.unmount()

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))))
    const second = renderHook(() => useWindowGuardrail())
    await waitFor(() => expect(second.result.current.loaded).toBe(true))
    expect(second.result.current.enforced).toBe(true)
  })
})
