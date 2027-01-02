'use client'

import { useEffect, useState } from 'react'

export interface WindowGuardrailState {
  /** True once the config view has answered (or failed). */
  loaded: boolean
  /** Resolved 24-hour guardrail for the account; fail-safe true. */
  enforced: boolean
}

/**
 * Account 24-hour guardrail from GET /api/whatsapp/config.
 *
 * The API already resolves the per-account switch + env kill switch. If
 * the fetch fails we fail safe to enforced (the default) rather than
 * silently dropping the window UI.
 */
export function useWindowGuardrail(): WindowGuardrailState {
  const [state, setState] = useState<WindowGuardrailState>({
    loaded: false,
    enforced: true,
  })

  useEffect(() => {
    let cancelled = false
    fetch('/api/whatsapp/config', { cache: 'no-store' })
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
