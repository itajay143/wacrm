import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getPhoneNumberHealth } from '@/lib/whatsapp/meta-api'
import {
  parseMessagingLimit,
  parseQualityRating,
  type PhoneHealth,
} from '@/lib/whatsapp/phone-health'
import { normalizeProvider } from '@/lib/whatsapp/transport'
import {
  baileysHealthFromRow,
  type SessionHealthRow,
  type WhatsAppHealth,
} from '@/lib/health/whatsapp-health'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const CACHE_HEADERS = { 'Cache-Control': 'private, max-age=300' }

function reply(body: WhatsAppHealth) {
  return NextResponse.json(body, { headers: CACHE_HEADERS })
}

const EMPTY: Omit<PhoneHealth, 'state'> = {
  displayPhoneNumber: null,
  quality: 'UNKNOWN',
  limit: null,
}

const SESSION_HEALTH_COLUMNS =
  'status, phone_e164, push_name, me_jid, last_connected_at, last_disconnect_code, last_error, reconnect_attempts'

export async function GET() {
  try {
    const { accountId, userId } = await getCurrentAccount()

    const limit = checkRateLimit(`whatsapp-health:${userId}`, RATE_LIMITS.whatsappHealth)
    if (!limit.success) return rateLimitResponse(limit)

    const { data: config } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('provider, phone_number_id, access_token, status')
      .eq('account_id', accountId)
      .maybeSingle()

    if (!config) {
      return reply({ state: 'disconnected', ...EMPTY })
    }

    // WhatsApp Web (Baileys) accounts have no Meta phone number or token:
    // their health is the worker session state in `whatsapp_sessions`.
    if (normalizeProvider(config.provider) === 'baileys') {
      const { data: session } = await supabaseAdmin()
        .from('whatsapp_sessions')
        .select(SESSION_HEALTH_COLUMNS)
        .eq('account_id', accountId)
        .maybeSingle()
      return reply(baileysHealthFromRow((session ?? null) as SessionHealthRow | null))
    }

    // Judge Cloud API by credentials, not the stored status: switching to
    // WhatsApp Web and back resets status to 'disconnected' while valid
    // Meta credentials remain, and the account is still usable.
    if (!config.phone_number_id || !config.access_token) {
      return reply({ state: 'disconnected', ...EMPTY })
    }

    try {
      const info = await getPhoneNumberHealth({
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
      })
      return reply({
        state: 'connected',
        displayPhoneNumber: info.display_phone_number ?? null,
        quality: parseQualityRating(info.quality_rating),
        limit: parseMessagingLimit(info.whatsapp_business_manager_messaging_limit),
      })
    } catch (err) {
      console.error('[whatsapp/health] lookup failed:', err instanceof Error ? err.message : err)
      return reply({ state: 'unavailable', ...EMPTY })
    }
  } catch (err) {
    return toErrorResponse(err)
  }
}
