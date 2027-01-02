'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  SessionCommandType,
  SessionStatus,
  WorkerSessionSnapshot,
} from '@/lib/whatsapp/worker-protocol'

export interface SessionWorkerInfo {
  configured: boolean
  reachable: boolean
  error: string | null
}

export interface SessionStatusResponse {
  session: WorkerSessionSnapshot | null
  worker: SessionWorkerInfo
}

export interface SessionActionResult {
  ok: boolean
  error?: string
}

export interface UseWhatsAppSessionResult {
  session: WorkerSessionSnapshot | null
  worker: SessionWorkerInfo | null
  loading: boolean
  error: string | null
  busy: boolean
  refresh: () => Promise<void>
  connect: () => Promise<SessionActionResult>
  disconnect: () => Promise<SessionActionResult>
  logout: () => Promise<SessionActionResult>
  restart: () => Promise<SessionActionResult>
}

const ACTIVE_POLL_MS = 2000
const IDLE_POLL_MS = 5000

function pollIntervalFor(status: SessionStatus | undefined): number {
  if (
    status === 'pairing' ||
    status === 'connecting' ||
    status === 'reconnecting'
  ) {
    return ACTIVE_POLL_MS
  }
  return IDLE_POLL_MS
}

export function useWhatsAppSession(enabled: boolean): UseWhatsAppSessionResult {
  const [session, setSession] = useState<WorkerSessionSnapshot | null>(null)
  const [worker, setWorker] = useState<SessionWorkerInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const mountedRef = useRef(true)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const statusRef = useRef<SessionStatus | undefined>(undefined)

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const fetchStatus = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/api/whatsapp/session/status', {
        cache: 'no-store',
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as
          | { error?: string }
          | null
        setError(payload?.error ?? `HTTP ${res.status}`)
        setLoading(false)
        return
      }
      const data = (await res.json()) as SessionStatusResponse
      if (!mountedRef.current) return
      setSession(data.session)
      setWorker(data.worker)
      statusRef.current = data.session?.status
      setError(null)
      setLoading(false)
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'Network error')
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimer()
    }
  }, [clearTimer])

  useEffect(() => {
    if (!enabled) {
      clearTimer()
      setLoading(false)
      return
    }
    let cancelled = false
    let inFlight = false

    const schedule = () => {
      if (cancelled) return
      clearTimer()
      // Paused while the tab is hidden — the visibility handler resumes
      // with an immediate fetch when the tab comes back.
      if (document.visibilityState === 'hidden') return
      timerRef.current = setTimeout(() => {
        void tick()
      }, pollIntervalFor(statusRef.current))
    }

    const tick = async () => {
      if (cancelled || inFlight) return
      if (document.visibilityState === 'hidden') return
      inFlight = true
      try {
        await fetchStatus()
      } finally {
        inFlight = false
      }
      schedule()
    }

    const onVisibilityChange = () => {
      if (cancelled) return
      if (document.visibilityState === 'hidden') {
        clearTimer()
      } else if (!inFlight && timerRef.current === null) {
        void tick()
      }
    }

    setLoading(true)
    void tick()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      cancelled = true
      clearTimer()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [enabled, fetchStatus, clearTimer])

  const runAction = useCallback(
    async (type: SessionCommandType): Promise<SessionActionResult> => {
      setBusy(true)
      try {
        const res = await fetch(`/api/whatsapp/session/${type}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
        const payload = (await res.json().catch(() => null)) as
          | {
              error?: string
              session?: WorkerSessionSnapshot
              queued?: boolean
            }
          | null
        if (!res.ok) {
          const message = payload?.error ?? `HTTP ${res.status}`
          setError(message)
          return { ok: false, error: message }
        }
        if (payload?.session) {
          setSession(payload.session)
          statusRef.current = payload.session.status
        }
        await fetchStatus()
        return { ok: true }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Network error'
        setError(message)
        return { ok: false, error: message }
      } finally {
        if (mountedRef.current) setBusy(false)
      }
    },
    [fetchStatus]
  )

  return {
    session,
    worker,
    loading,
    error,
    busy,
    refresh: fetchStatus,
    connect: () => runAction('connect'),
    disconnect: () => runAction('disconnect'),
    logout: () => runAction('logout'),
    restart: () => runAction('restart'),
  }
}
