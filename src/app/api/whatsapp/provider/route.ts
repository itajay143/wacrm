import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import {
  normalizeProvider,
  type WhatsAppProvider,
} from '@/lib/whatsapp/transport'
import { isLocalTemplateProvider } from '@/lib/whatsapp/template-route-helpers'
import { resolveWindowGuardrail } from '@/lib/whatsapp/session-window'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

export interface AccountProviderView {
  provider: WhatsAppProvider
  /** True when templates are local (Baileys) — no Meta approval lifecycle. */
  local_templates: boolean
  /** Effective 24-hour window guardrail for this account. */
  enforce_24h_window: boolean
}

interface ProviderConfigRow {
  provider?: string | null
  enforce_24h_window?: boolean | null
}

async function loadProviderView(accountId: string): Promise<AccountProviderView> {
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('provider, enforce_24h_window')
    .eq('account_id', accountId)
    .maybeSingle()

  const row = (!error && data ? data : {}) as ProviderConfigRow
  const provider = normalizeProvider(row.provider)
  const guardrail = resolveWindowGuardrail({
    provider,
    enforce24hWindow: row.enforce_24h_window,
  })
  return {
    provider,
    local_templates: isLocalTemplateProvider(provider),
    enforce_24h_window: guardrail.enforced,
  }
}

/**
 * GET /api/whatsapp/provider
 *
 * Lightweight, member-readable view of the account's provider mode for
 * UI branching: template manager/picker local mode and the inbox's
 * provider-aware 24-hour guardrail copy.
 */
export async function GET() {
  try {
    const { accountId } = await requireRole('viewer')
    return NextResponse.json(await loadProviderView(accountId))
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error)
    }
    console.error('Error reading WhatsApp provider view:', error)
    return NextResponse.json(
      { error: t('common.unknownError') },
      { status: 500 },
    )
  }
}

/**
 * PATCH /api/whatsapp/provider
 *
 * Admin-only toggle for the 24-hour window product guardrail
 * (`whatsapp_config.enforce_24h_window`). The guardrail stays enforced
 * by default for both providers; Baileys accounts can switch the UI
 * gate off because WhatsApp Web does not enforce the window itself.
 */
export async function PATCH(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin,
    )
    if (!limit.success) return rateLimitResponse(limit)

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json(
        { error: t('provider.invalidBody') },
        { status: 400 },
      )
    }
    const value = (body as { enforce_24h_window?: unknown } | null)
      ?.enforce_24h_window
    if (typeof value !== 'boolean') {
      return NextResponse.json(
        { error: t('provider.invalidBody') },
        { status: 400 },
      )
    }

    // Cloud API accounts are governed by Meta's own 24-hour window; the
    // per-account guardrail switch only applies to WhatsApp Web accounts.
    if (value === false) {
      const current = await loadProviderView(accountId)
      if (current.provider !== 'baileys') {
        return NextResponse.json(
          { error: t('provider.guardrailLocked') },
          { status: 400 },
        )
      }
    }

    const { error } = await supabaseAdmin()
      .from('whatsapp_config')
      .update({ enforce_24h_window: value })
      .eq('account_id', accountId)
    if (error) {
      return NextResponse.json(
        { error: t('provider.updateFailed') },
        { status: 500 },
      )
    }

    return NextResponse.json(await loadProviderView(accountId))
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error)
    }
    console.error('Error updating WhatsApp provider settings:', error)
    return NextResponse.json(
      { error: t('provider.updateFailed') },
      { status: 500 },
    )
  }
}
