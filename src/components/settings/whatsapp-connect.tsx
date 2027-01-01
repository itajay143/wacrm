'use client'

import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { toast } from 'sonner'
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  LogOut,
  QrCode,
  RefreshCw,
  RotateCcw,
  Unplug,
  WifiOff,
} from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { useWhatsAppSession } from '@/hooks/use-whatsapp-session'
import { sessionStatusLabelKey } from '@/lib/whatsapp/session'
import { localizeSessionLastError } from '@/lib/whatsapp/worker-error-messages'
import type { SessionStatus } from '@/lib/whatsapp/worker-protocol'

const STATUS_GUIDANCE: Record<SessionStatus, string> = {
  disconnected: 'guidanceDisconnected',
  pairing: 'guidancePairing',
  connecting: 'guidanceConnecting',
  connected: 'guidanceConnected',
  reconnecting: 'guidanceReconnecting',
  logged_out: 'guidanceLoggedOut',
  banned: 'guidanceBanned',
  conflict: 'guidanceConflict',
  error: 'guidanceError',
}

export function WhatsAppConnect({ isAdmin }: { isAdmin: boolean }) {
  const t = useTranslations('Settings.whatsapp.web')
  const tApi = useTranslations('Api')
  const {
    provider,
    session,
    worker,
    message,
    loading,
    error,
    busy,
    connect,
    disconnect,
    logout,
    restart,
  } = useWhatsAppSession(isAdmin)

  const [qrImage, setQrImage] = useState<{ value: string; url: string } | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const status: SessionStatus = session?.status ?? 'disconnected'
  const qr = status === 'pairing' ? session?.qr ?? null : null
  const qrValue = qr?.value ?? null
  const qrDataUrl = qrValue && qrImage?.value === qrValue ? qrImage.url : null

  useEffect(() => {
    let cancelled = false
    if (!qrValue) return
    QRCode.toDataURL(qrValue, {
      width: 256,
      margin: 1,
      errorCorrectionLevel: 'M',
    })
      .then((url) => {
        if (!cancelled) setQrImage({ value: qrValue, url })
      })
      .catch(() => {
        // keep the previous image hidden by the derived check above
      })
    return () => {
      cancelled = true
    }
  }, [qrValue])

  useEffect(() => {
    if (!qr) return
    const initial = setTimeout(() => setNowMs(Date.now()), 0)
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => {
      clearTimeout(initial)
      clearInterval(timer)
    }
  }, [qr])

  const remainingSeconds = qr
    ? Math.max(0, Math.ceil((Date.parse(qr.expiresAt) - nowMs) / 1000))
    : 0
  const qrExpired = Boolean(qr) && remainingSeconds <= 0

  async function act(
    action: () => Promise<{ ok: boolean; error?: string }>,
    successKey?: string
  ) {
    const result = await action()
    if (result.ok) {
      if (successKey) toast.success(t(successKey))
    } else {
      toast.error(result.error ?? t('actionFailed'), { duration: 8000 })
    }
  }

  async function handleLogout() {
    if (!confirm(t('confirmLogout'))) return
    await act(logout, 'logoutRequested')
  }

  if (!isAdmin) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-foreground">{t('title')}</CardTitle>
          <CardDescription className="text-muted-foreground">
            {t('description')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Alert className="bg-amber-950/30 border-amber-700/50">
            <AlertTriangle className="size-4 text-amber-400" />
            <AlertTitle className="text-amber-200">{t('adminOnlyTitle')}</AlertTitle>
            <AlertDescription className="text-amber-100/80">
              {t('adminOnly')}
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    )
  }

  if (provider !== 'baileys') {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-foreground">{t('title')}</CardTitle>
          <CardDescription className="text-muted-foreground">
            {t('description')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Alert className="bg-amber-950/30 border-amber-700/50">
            <AlertTriangle className="size-4 text-amber-400" />
            <AlertTitle className="text-amber-200">
              {t('cloudApiRemovedTitle')}
            </AlertTitle>
            <AlertDescription className="text-amber-100/80">
              {message ?? tApi('whatsappConfig.cloudApiRemoved')}
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    )
  }

  const statusIcon =
    status === 'connected' ? (
      <CheckCircle2 className="size-5 text-emerald-500" />
    ) : status === 'pairing' ? (
      <QrCode className="size-5 text-primary" />
    ) : status === 'connecting' || status === 'reconnecting' ? (
      <Loader2 className="size-5 animate-spin text-primary" />
    ) : status === 'disconnected' ? (
      <WifiOff className="size-5 text-muted-foreground" />
    ) : (
      <AlertTriangle className="size-5 text-amber-500" />
    )

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-foreground flex items-center gap-2">
            {statusIcon}
            {t('title')}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t('description')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {worker && (!worker.configured || !worker.reachable) && (
            <Alert className="bg-amber-950/30 border-amber-700/50">
              <AlertTriangle className="size-4 text-amber-400" />
              <AlertTitle className="text-amber-200">
                {worker.configured ? t('workerUnreachableTitle') : t('workerNotConfiguredTitle')}
              </AlertTitle>
              <AlertDescription className="text-amber-100/80 text-sm">
                {worker.error ?? t('workerUnreachable')}
              </AlertDescription>
            </Alert>
          )}

          {error && !session && (
            <Alert className="bg-red-950/30 border-red-700/50">
              <AlertTriangle className="size-4 text-red-400" />
              <AlertTitle className="text-red-200">{t('loadFailed')}</AlertTitle>
              <AlertDescription className="text-red-100/80 text-sm">
                {error}
              </AlertDescription>
            </Alert>
          )}

          {loading && !session ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="size-6 animate-spin text-primary" />
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={
                    'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ' +
                    (status === 'connected'
                      ? 'bg-emerald-950/50 text-emerald-300 border border-emerald-700/50'
                      : status === 'pairing' || status === 'connecting' || status === 'reconnecting'
                        ? 'bg-primary/10 text-primary border border-primary/30'
                        : 'bg-muted text-muted-foreground border border-border')
                  }
                >
                  {t(sessionStatusLabelKey(status))}
                </span>
                {session?.phoneE164 && (
                  <span className="text-sm text-foreground font-medium">
                    {session.phoneE164}
                  </span>
                )}
                {session?.pushName && (
                  <span className="text-sm text-muted-foreground">
                    {session.pushName}
                  </span>
                )}
              </div>

              <p className="text-sm text-muted-foreground">
                {t(STATUS_GUIDANCE[status])}
              </p>

              {session?.lastError && (
                <Alert className="bg-red-950/30 border-red-700/50">
                  <AlertTriangle className="size-4 text-red-400" />
                  <AlertTitle className="text-red-200">{t('lastError')}</AlertTitle>
                  <AlertDescription className="text-red-100/80 text-sm break-words">
                    {localizeSessionLastError(
                      session.lastDisconnectCode,
                      session.lastError,
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {status === 'pairing' && (
                <div className="flex flex-col items-center gap-3 rounded-md border border-border bg-card/60 p-4 sm:flex-row sm:items-start">
                  <div className="flex size-60 shrink-0 items-center justify-center rounded-md bg-white p-2">
                    {qrDataUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={qrDataUrl}
                        alt={t('qrAlt')}
                        width={224}
                        height={224}
                        className="size-56"
                      />
                    ) : (
                      <Loader2 className="size-6 animate-spin text-muted-foreground" />
                    )}
                  </div>
                  <div className="space-y-2 text-sm">
                    <p className="font-medium text-foreground">{t('qrTitle')}</p>
                    <p className="text-muted-foreground">{t('qrInstructions')}</p>
                    <p
                      className={
                        qrExpired
                          ? 'text-amber-500'
                          : 'text-muted-foreground tabular-nums'
                      }
                    >
                      {qrExpired
                        ? t('qrExpired')
                        : qr
                          ? t('qrExpiresIn', { seconds: remainingSeconds })
                          : t('qrNotReady')}
                    </p>
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => act(restart, 'refreshRequested')}
                      >
                        <RefreshCw className="size-3.5" />
                        {t('refreshQr')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => act(disconnect, 'disconnectRequested')}
                      >
                        <Unplug className="size-3.5" />
                        {t('disconnect')}
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                {(status === 'disconnected' ||
                  status === 'logged_out' ||
                  status === 'banned' ||
                  status === 'conflict' ||
                  status === 'error') && (
                  <Button
                    disabled={busy}
                    onClick={() => act(connect, 'connectRequested')}
                    className="bg-primary hover:bg-primary/90 text-primary-foreground"
                  >
                    {busy ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <QrCode className="size-4" />
                    )}
                    {t('connect')}
                  </Button>
                )}

                {(status === 'connected' ||
                  status === 'connecting' ||
                  status === 'reconnecting') && (
                  <>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => act(restart, 'restartRequested')}
                    >
                      <RotateCcw className="size-4" />
                      {t('restart')}
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => act(disconnect, 'disconnectRequested')}
                    >
                      <Unplug className="size-4" />
                      {t('disconnect')}
                    </Button>
                  </>
                )}

                {status !== 'logged_out' && status !== 'disconnected' && (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={handleLogout}
                    className="border-red-900 text-red-400 hover:text-red-300 hover:bg-red-950/40"
                  >
                    <LogOut className="size-4" />
                    {t('logout')}
                  </Button>
                )}
                {status === 'logged_out' && (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={handleLogout}
                    className="border-red-900 text-red-400 hover:text-red-300 hover:bg-red-950/40"
                  >
                    <LogOut className="size-4" />
                    {t('logout')}
                  </Button>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {session && (
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground text-base">{t('diagnosticsTitle')}</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">{t('lastDisconnectCode')}</dt>
                <dd className="text-foreground tabular-nums">
                  {session.lastDisconnectCode ?? '—'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('reconnectAttempts')}</dt>
                <dd className="text-foreground tabular-nums">{session.reconnectAttempts}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('lastConnectedAt')}</dt>
                <dd className="text-foreground">
                  {session.lastConnectedAt
                    ? new Date(session.lastConnectedAt).toLocaleString()
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('updatedAt')}</dt>
                <dd className="text-foreground">
                  {new Date(session.updatedAt).toLocaleString()}
                </dd>
              </div>
            </dl>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
