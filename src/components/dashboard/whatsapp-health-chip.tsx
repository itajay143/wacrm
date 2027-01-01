'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  isBaileysSessionFault,
  type WhatsAppHealth,
} from '@/lib/health/whatsapp-health'
import { cn } from '@/lib/utils'

const DOT_CLASS = {
  GREEN: 'bg-status-good',
  YELLOW: 'bg-status-warning',
  RED: 'bg-status-critical',
  UNKNOWN: 'bg-muted-foreground/60',
} as const

export function WhatsAppHealthChip() {
  const t = useTranslations('Dashboard.overview.health')
  const [health, setHealth] = useState<WhatsAppHealth | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch('/api/whatsapp/health')
      .then((res) => (res.ok ? (res.json() as Promise<WhatsAppHealth>) : null))
      .then((body) => {
        if (!cancelled && body) setHealth(body)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  if (!health) return null

  const sessionStatus = health.session?.status ?? 'disconnected'
  const label =
    health.state === 'connected'
      ? [health.displayPhoneNumber, t(`session.${sessionStatus}`)]
          .filter(Boolean)
          .join(' · ')
      : t(`session.${sessionStatus}`)

  const dot =
    health.state === 'connected'
      ? DOT_CLASS[health.quality]
      : isBaileysSessionFault(sessionStatus)
        ? DOT_CLASS.RED
        : DOT_CLASS.UNKNOWN

  return (
    <Link
      href="/settings?tab=whatsapp"
      title={t('title')}
      className="inline-flex h-8 max-w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <span className={cn('size-2 shrink-0 rounded-full', dot)} aria-hidden />
      <span className="truncate">{label}</span>
    </Link>
  )
}
