import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { getSessionUser, resolveProfileAccountId } from '@/lib/auth/session-user'
import { workerSessionCommand } from '@/lib/whatsapp/worker-client'
import { resolveWindowGuardrail } from '@/lib/whatsapp/session-window'

const t = getT('Api')

// Service-role client: RLS hides other users' rows, so account-scoped
// config/session reads use the admin client.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

/**
 * GET /api/whatsapp/config
 *
 * Reports the account's WhatsApp Web session state and the resolved
 * 24-hour guardrail for the settings page and inbox. Returns 200 in all
 * non-auth cases so the UI can render an appropriate message rather than
 * show a 500.
 *
 * Response shape:
 *   { connected: true,  session: { status, phone_e164, push_name },
 *     enforce_24h_window }
 *   { connected: false, reason: 'no_config' | 'db_error' | 'no_account',
 *     session: { status: 'disconnected', ... }, enforce_24h_window,
 *     message: '...' }
 */
export async function GET() {
  try {
    const session = await getSessionUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const accountId = await resolveProfileAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json(
        {
          connected: false,
          reason: 'no_account',
          enforce_24h_window: resolveWindowGuardrail({}).enforced,
          message: t('common.profileNotLinked'),
        },
        { status: 200 },
      )
    }

    const { data: config, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id, enforce_24h_window')
      .eq('account_id', accountId)
      .maybeSingle()

    if (configError) {
      console.error('Error fetching whatsapp_config:', configError)
      return NextResponse.json(
        {
          connected: false,
          reason: 'db_error',
          enforce_24h_window: resolveWindowGuardrail({}).enforced,
          message: t('whatsappConfig.fetchFailed'),
        },
        { status: 200 }
      )
    }

    if (!config) {
      return NextResponse.json(
        {
          connected: false,
          reason: 'no_config',
          enforce_24h_window: resolveWindowGuardrail({}).enforced,
          message: t('whatsappConfig.noConfig'),
          session: { status: 'disconnected', phone_e164: null, push_name: null },
        },
        { status: 200 }
      )
    }

    const guardrail = resolveWindowGuardrail({
      enforce24hWindow: config.enforce_24h_window,
    })
    const { data: waSession } = await supabaseAdmin()
      .from('whatsapp_sessions')
      .select('status, phone_e164, push_name')
      .eq('account_id', accountId)
      .maybeSingle()
    const sessionStatus = (waSession?.status as string | undefined) ?? 'disconnected'
    const connected = sessionStatus === 'connected'
    return NextResponse.json({
      connected,
      session: {
        status: sessionStatus,
        phone_e164: waSession?.phone_e164 ?? null,
        push_name: waSession?.push_name ?? null,
      },
      enforce_24h_window: guardrail.enforced,
      message: connected ? undefined : t('whatsappSession.notConnected'),
    })
  } catch (error) {
    console.error('Error in WhatsApp config GET:', error)
    return NextResponse.json(
      { connected: false, reason: 'unknown', message: t('common.internalServerError') },
      { status: 500 }
    )
  }
}

/**
 * PATCH /api/whatsapp/config
 *
 * Admin-only toggle for the 24-hour window product guardrail
 * (`whatsapp_config.enforce_24h_window`). WhatsApp Web (Baileys) is the
 * only integration; there is no provider selection.
 */
export async function PATCH(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin)
    if (!limit.success) return rateLimitResponse(limit)

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: t('whatsappSession.invalidBody') }, { status: 400 })
    }
    const value = (body as { enforce_24h_window?: unknown } | null)?.enforce_24h_window
    if (typeof value !== 'boolean') {
      return NextResponse.json(
        { error: t('whatsappConfig.invalidGuardrailBody') },
        { status: 400 }
      )
    }

    const db = supabaseAdmin()
    const { data: existing, error: loadError } = await db
      .from('whatsapp_config')
      .select('id')
      .eq('account_id', accountId)
      .maybeSingle()
    if (loadError) {
      console.error('Error loading whatsapp_config for guardrail update:', loadError)
      return NextResponse.json(
        { error: t('whatsappConfig.fetchFailed') },
        { status: 500 }
      )
    }

    const { error } = existing
      ? await db
          .from('whatsapp_config')
          .update({ enforce_24h_window: value })
          .eq('account_id', accountId)
      : await db.from('whatsapp_config').insert({
          account_id: accountId,
          user_id: userId,
          status: 'disconnected',
          enforce_24h_window: value,
        })
    if (error) {
      return NextResponse.json(
        { error: t('whatsappConfig.guardrailUpdateFailed') },
        { status: 500 }
      )
    }

    return NextResponse.json({
      success: true,
      enforce_24h_window: resolveWindowGuardrail({ enforce24hWindow: value }).enforced,
    })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('Error updating WhatsApp guardrail settings:', error)
    return NextResponse.json(
      { error: t('whatsappConfig.guardrailUpdateFailed') },
      { status: 500 }
    )
  }
}

/**
 * DELETE /api/whatsapp/config
 *
 * Removes the authenticated user's WhatsApp configuration row and stops
 * the WhatsApp Web session. Used by the "Reset" action to recover from
 * a broken pairing/config state.
 */
export async function DELETE() {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin)
    if (!limit.success) return rateLimitResponse(limit)

    const { error: deleteError } = await supabase
      .from('whatsapp_config')
      .delete()
      .eq('account_id', accountId)

    if (deleteError) {
      console.error('Error deleting whatsapp_config:', deleteError)
      return NextResponse.json(
        { error: t('whatsappConfig.deleteFailed') },
        { status: 500 }
      )
    }

    // Stop the worker socket so it does not keep ingesting messages for
    // an account whose WhatsApp config was removed. Best-effort: when
    // the worker is unreachable mark the session disconnected so it is
    // not auto-resumed later.
    try {
      await workerSessionCommand('disconnect', accountId)
    } catch {
      await supabaseAdmin()
        .from('whatsapp_sessions')
        .update({ status: 'disconnected' })
        .eq('account_id', accountId)
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('Error in WhatsApp config DELETE:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
