import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import {
  baileysHealthFromRow,
  type SessionHealthRow,
} from '@/lib/health/whatsapp-health'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const CACHE_HEADERS = { 'Cache-Control': 'private, max-age=300' }

const SESSION_HEALTH_COLUMNS =
  'status, phone_e164, push_name, me_jid, last_connected_at, last_disconnect_code, last_error, reconnect_attempts'

/**
 * GET /api/whatsapp/health
 *
 * Dashboard health chip: reports the WhatsApp Web session state from
 * `whatsapp_sessions` (worker-owned). Never returns credentials or auth
 * keys.
 */
export async function GET() {
  try {
    const { accountId, userId } = await getCurrentAccount()

    const limit = checkRateLimit(
      `whatsapp-health:${userId}`,
      RATE_LIMITS.whatsappHealth
    )
    if (!limit.success) return rateLimitResponse(limit)

    const { data: config } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('account_id', accountId)
      .maybeSingle()

    if (!config) {
      return NextResponse.json(
        baileysHealthFromRow(null),
        { headers: CACHE_HEADERS }
      )
    }

    const { data: session } = await supabaseAdmin()
      .from('whatsapp_sessions')
      .select(SESSION_HEALTH_COLUMNS)
      .eq('account_id', accountId)
      .maybeSingle()

    return NextResponse.json(
      baileysHealthFromRow((session ?? null) as SessionHealthRow | null),
      { headers: CACHE_HEADERS }
    )
  } catch (error) {
    return toErrorResponse(error)
  }
}
