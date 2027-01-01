'use client'

import { useEffect, useState } from 'react'

export interface WindowGuardrailState {
  /** True once the provider view has answered (or failed). */
  loaded: boolean
  /** Resolved 24-hour guardrail for the account; fail-safe true. */
  enforced: boolean
}

/**
 * Account 24-hour guardrail from GET /api/whatsapp/provider.
 *
 * The API already resolves provider + per-account switch + env kill
 * switch. If the fetch fails we fail safe to enforced (the default for
 * both providers) rather than silently dropping the window UI.
 */
export function useWindowGuardrail(): WindowGuardrailState {
  const [state, setState] = useState<WindowGuardrailState>({
    loaded: false,
    enforced: true,
  })

  useEffect(() => {
    let cancelled = false
    fetch('/api/whatsapp/provider', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((view) => {
        if (cancelled) return
        setState({
          loaded: true,
          enforced: view?.enforce_24h_window !== false,
        })
      })
      .catch(() => {
        if (!cancelled) setState({ loaded: true, enforced: true })
      })
    return () => {
      cancelled = true
    }
  }, [])

  return state
}
