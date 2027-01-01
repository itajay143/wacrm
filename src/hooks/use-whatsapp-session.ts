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
  provider: 'cloud_api' | 'baileys'
  session: WorkerSessionSnapshot | null
  worker: SessionWorkerInfo
  reason?: string | null
  message?: string | null
}

export interface SessionActionResult {
  ok: boolean
  error?: string
}

export interface UseWhatsAppSessionResult {
  provider: 'cloud_api' | 'baileys'
  session: WorkerSessionSnapshot | null
  worker: SessionWorkerInfo | null
  message: string | null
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
  const [provider, setProvider] = useState<'cloud_api' | 'baileys'>('baileys')
  const [session, setSession] = useState<WorkerSessionSnapshot | null>(null)
  const [worker, setWorker] = useState<SessionWorkerInfo | null>(null)
  const [message, setMessage] = useState<string | null>(null)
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
      setProvider(data.provider ?? 'baileys')
      setSession(data.session)
      setWorker(data.worker)
      setMessage(typeof data.message === 'string' ? data.message : null)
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

    const schedule = () => {
      if (cancelled) return
      clearTimer()
      timerRef.current = setTimeout(() => {
        void tick()
      }, pollIntervalFor(statusRef.current))
    }

    const tick = async () => {
      await fetchStatus()
      schedule()
    }

    setLoading(true)
    void tick()
    return () => {
      cancelled = true
      clearTimer()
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
    provider,
    session,
    worker,
    message,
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
