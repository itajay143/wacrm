import { NextResponse } from 'next/server'

import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getT } from '@/lib/i18n/translate'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { loadAccountProvider } from '@/lib/whatsapp/session-commands'
import {
  WHATSAPP_SESSION_COLUMNS,
  emptySessionSnapshot,
  sessionSnapshotFromRow,
  type WhatsAppSessionRow,
} from '@/lib/whatsapp/session'
import {
  isWorkerConfigured,
  workerSessionStatus,
} from '@/lib/whatsapp/worker-client'
import { localizeWorkerError } from '@/lib/whatsapp/worker-error-messages'
import type { WorkerSessionSnapshot } from '@/lib/whatsapp/worker-protocol'

const t = getT('Api')
const tw = getT('LibErrors.worker')

/**
 * GET /api/whatsapp/session/status
 *
 * Admin-only polling endpoint for the WhatsApp Web connect panel.
 * Returns the worker's live snapshot (including the short-lived pairing
 * QR while status is `pairing`) or, when the worker is unreachable, the
 * safe `whatsapp_sessions` row. Never returns credentials or auth keys.
 */
export async function GET() {
  try {
    const { accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(
      `whatsapp-session:status:${userId}`,
      RATE_LIMITS.whatsappSessionStatus
    )
    if (!limit.success) return rateLimitResponse(limit)

    const db = supabaseAdmin()
    const account = await loadAccountProvider(db, accountId)
    const provider = account?.provider ?? 'baileys'
    const configured = isWorkerConfigured()

    if (provider !== 'baileys') {
      return NextResponse.json({
        provider,
        session: null,
        worker: { configured, reachable: false, error: null },
        reason: 'cloud_api_removed',
        message: t('whatsappConfig.cloudApiRemoved'),
      })
    }

    let session: WorkerSessionSnapshot | null = null
    let reachable = false
    let workerError: string | null = null
    if (configured) {
      try {
        session = await workerSessionStatus(accountId)
        reachable = true
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : null
        workerError =
          err instanceof Error && typeof code === 'string'
            ? localizeWorkerError({ code, message: err.message })
            : err instanceof Error
              ? err.message
              : 'Worker unreachable'
        reachable = false
      }
    } else {
      workerError = tw('notConfigured')
    }

    if (!session) {
      const { data: row } = await db
        .from('whatsapp_sessions')
        .select(WHATSAPP_SESSION_COLUMNS)
        .eq('account_id', accountId)
        .maybeSingle()
      session =
        sessionSnapshotFromRow(accountId, row as WhatsAppSessionRow | null) ??
        emptySessionSnapshot(accountId)
    }

    return NextResponse.json({
      provider: 'baileys',
      session,
      worker: { configured, reachable, error: workerError },
    })
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
      return toErrorResponse(err)
    }
    console.error('Error in WhatsApp session status:', err)
    return NextResponse.json(
      { error: t('common.internalServerError') },
      { status: 500 }
    )
  }
}
