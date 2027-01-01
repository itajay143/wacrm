import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getSessionUser, resolveProfileAccountId } from '@/lib/auth/session-user'
import { decrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { mediaProxyHeaders } from '@/lib/media/proxy-response-headers'
import {
  getLegacyMetaMediaUrl,
  isMetaMediaId,
  openLegacyMetaMediaStream,
} from '@/lib/whatsapp/legacy-meta-media'

const t = getT('Api')

/**
 * Legacy Cloud API media proxy — COMPAT WINDOW ONLY.
 *
 * Serves historical `messages.media_url = /api/whatsapp/media/<id>` rows
 * while the account still holds a Meta access token. Accounts without a
 * token (all WhatsApp Web accounts) get 404; the data migration
 * backfills these rows into `chat-media`. Delete with
 * `legacy-meta-media.ts` in the schema-drop wave.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId } = await params

    if (!mediaId || !isMetaMediaId(mediaId)) {
      return NextResponse.json(
        { error: t('media.idRequired') },
        { status: 400 }
      )
    }

    const session = await getSessionUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const limit = checkRateLimit(`whatsapp-media:${user.id}`, RATE_LIMITS.whatsappMedia)
    if (!limit.success) return rateLimitResponse(limit)

    // whatsapp_config is per account, not per user.
    const accountId = await resolveProfileAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json(
        { error: t('common.profileNotLinked') },
        { status: 403 },
      )
    }

    // Fetch the legacy Meta credentials (if any).
    const { data: config, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('access_token')
      .eq('account_id', accountId)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfigured') },
        { status: 400 }
      )
    }

    // WhatsApp Web (Baileys) accounts have no Meta access token and no
    // Meta-hosted media ids — their inbound media lives in chat-media and
    // is served through /api/media. Old Meta pointers cannot be fetched.
    if (!config.access_token) {
      return NextResponse.json({ error: t('media.notFound') }, { status: 404 })
    }

    let accessToken: string
    try {
      accessToken = decrypt(config.access_token)
    } catch {
      return NextResponse.json(
        { error: t('media.legacyUnavailable'), code: 'legacy_media_unsupported' },
        { status: 410 }
      )
    }

    const mediaInfo = await getLegacyMetaMediaUrl({ mediaId, accessToken })

    const { stream, contentType, contentLength } = await openLegacyMetaMediaStream({
      downloadUrl: mediaInfo.url,
      accessToken,
    })

    const headers = new Headers(mediaProxyHeaders(mediaId, contentType || mediaInfo.mimeType))
    if (contentLength !== null) headers.set('Content-Length', String(contentLength))

    return new Response(stream, { status: 200, headers })
  } catch (error) {
    console.error('Error in WhatsApp media GET:', error)
    return NextResponse.json(
      { error: t('media.fetchFailed') },
      { status: 500 }
    )
  }
}
