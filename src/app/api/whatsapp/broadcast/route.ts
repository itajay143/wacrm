import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import type { SendTimeParams } from '@/lib/whatsapp/send-time-params'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import {
  enqueueBroadcastRecipients,
  sanitizeTemplateMessageParams,
  type EnqueueRecipient,
} from '@/lib/whatsapp/broadcast-queue'
import { sanitizePhone, isValidE164 } from '@/lib/whatsapp/phone-utils'
import { resolveBaileysSendTarget } from '@/lib/whatsapp/wa-identity'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

interface BroadcastResult {
  phone: string
  status: 'failed' | 'queued'
  error?: string
}

/**
 * Two input shapes are accepted:
 *
 *   NEW (preferred — supports per-recipient variable substitution):
 *     {
 *       recipients: Array<{ phone: string; params: string[] }>,
 *       template_name, template_language
 *     }
 *
 *   LEGACY (all phones receive the same params — kept so existing
 *   callers don't break):
 *     {
 *       phone_numbers: string[],
 *       template_params: string[],
 *       template_name, template_language
 *     }
 *
 * Previous implementation only supported the legacy shape, and the
 * sending hook was forced to ship every batch with `templateParams[0]`
 * — meaning every recipient got contact-0's personalization. The new
 * shape is what actually fixes that.
 */
interface NewRecipient {
  phone: string
  /** Body variable values, one per {{N}}. Legacy field. */
  params?: string[]
  /**
   * Structured per-send values (header text variable, media URL
   * override, URL/COPY_CODE button values). When set, takes
   * precedence over `params` for the body too — see
   * sendTemplateMessage for the merge rules.
   */
  messageParams?: SendTimeParams
  /** Broadcast recipient row id (Baileys queue path). */
  recipient_id?: string
}

export async function POST(request: Request) {
  try {
    // Requires the 'agent' role — `canSendMessages` in lib/auth/roles is
    // explicit that running broadcasts is a write operation and that
    // viewers are read-only.
    //
    // Starting a broadcast persists the broadcast/recipient rows and
    // enqueues them for the worker. Resolving `account_id` off the
    // profile (which any viewer has) must not be the only gate: a viewer could otherwise blast a
    // template to arbitrary phone numbers, and that cannot be undone —
    // so the role check belongs here.
    const { supabase, accountId, userId } = await requireRole('agent')

    // Per-user broadcast budget. Note: this limits how often a user
    // can *start* a campaign, not how many messages go out inside
    // one — the fan-out loop below runs without additional gating.
    const limit = checkRateLimit(`broadcast:${userId}`, RATE_LIMITS.broadcast)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    const body = await request.json()
    const {
      recipients: newRecipients,
      phone_numbers,
      template_name,
      template_language,
      template_params,
      broadcast_id,
    } = body

    // Normalize to a list of {phone, params} regardless of shape.
    let recipients: NewRecipient[]
    if (Array.isArray(newRecipients) && newRecipients.length > 0) {
      recipients = newRecipients
    } else if (Array.isArray(phone_numbers) && phone_numbers.length > 0) {
      const shared: string[] = Array.isArray(template_params)
        ? template_params
        : []
      recipients = phone_numbers.map((phone: string) => ({
        phone,
        params: shared,
      }))
    } else {
      return NextResponse.json(
        {
          error:
            t('broadcast.recipientsRequired'),
        },
        { status: 400 }
      )
    }

    if (!template_name) {
      return NextResponse.json(
        { error: t('broadcast.templateNameRequired') },
        { status: 400 }
      )
    }

    const { data: config, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('account_id', accountId)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        {
          error:
            t('common.whatsappNotConfiguredSetup'),
        },
        { status: 400 }
      )
    }

    // Load the template row once so the transport can build
    // header + button components on each iteration. Loading inside
    // the loop would N+1 against Supabase for every recipient.
    // Guard against a malformed local row crashing every send in
    // the loop with the same opaque TypeError — fail loudly once.
    const resolvedTemplate = await resolveTemplateRow(
      supabase,
      accountId,
      template_name,
      template_language,
    )
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        { error: t('broadcast.templateMalformedLocal') },
        { status: 500 },
      )
    }
    const templateRow = resolvedTemplate.row
    if (!templateRow) {
      return NextResponse.json(
        { error: t('broadcast.templateNotFoundLocal') },
        { status: 400 },
      )
    }

    // Enqueue into the worker's paced outbound queue. Idempotency keys
    // are per broadcast recipient when the caller passes `broadcast_id`
    // + `recipient_id`.
    // Tenancy: `broadcast_id` / `recipient_id` arrive in the request
    // body, so they must be proven to belong to the caller's account
    // before they can steer queue rows, requeues or recipient resets.
    // Without this an agent knowing another tenant's ids could requeue
    // a victim's queue row with attacker-controlled payload.
    const admin = supabaseAdmin()
    let ownedBroadcastId: string | null = null
    if (typeof broadcast_id === 'string' && broadcast_id) {
      const { data: ownedBroadcast, error: bcErr } = await admin
        .from('broadcasts')
        .select('id, status')
        .eq('id', broadcast_id)
        .eq('account_id', accountId)
        .maybeSingle()
      if (bcErr) {
        console.error('Error validating broadcast ownership:', bcErr.message)
        return NextResponse.json(
          { error: t('common.unknownError') },
          { status: 500 },
        )
      }
      if (!ownedBroadcast) {
        return NextResponse.json(
          { error: t('broadcast.broadcastNotFound') },
          { status: 404 },
        )
      }
      if ((ownedBroadcast as { status?: string }).status === 'cancelled') {
        return NextResponse.json(
          {
            error: t('broadcast.broadcastCancelled'),
            code: 'broadcast_cancelled',
          },
          { status: 409 },
        )
      }
      ownedBroadcastId = broadcast_id
    }

    const recipientIds = [
      ...new Set(
        recipients
          .map((r) =>
            typeof r.recipient_id === 'string' && r.recipient_id
              ? r.recipient_id
              : null,
          )
          .filter((id): id is string => id !== null),
      ),
    ]
    // Contacts of the owned recipient rows, used to address contacts with
    // no usable phone number by their WhatsApp Web JID/LID (Baileys-only).
    const recipientContacts = new Map<string, Record<string, unknown>>()
    if (recipientIds.length > 0) {
      if (!ownedBroadcastId) {
        return NextResponse.json(
          { error: t('broadcast.invalidRecipient') },
          { status: 400 },
        )
      }
      const { data: ownedRecipients, error: recErr } = await admin
        .from('broadcast_recipients')
        .select('id, contact:contacts(id, phone, wa_jid, wa_lid, wa_user_id)')
        .eq('broadcast_id', ownedBroadcastId)
        .in('id', recipientIds)
      if (recErr) {
        console.error('Error validating broadcast recipients:', recErr.message)
        return NextResponse.json(
          { error: t('common.unknownError') },
          { status: 500 },
        )
      }
      const ownedRows = (ownedRecipients ?? []) as Array<{
        id: string
        contact?: unknown
      }>
      const ownedSet = new Set(ownedRows.map((r) => r.id))
      for (const row of ownedRows) {
        const contact = Array.isArray(row.contact) ? row.contact[0] : row.contact
        if (row.id && contact && typeof contact === 'object') {
          recipientContacts.set(row.id, contact as Record<string, unknown>)
        }
      }
      if (recipientIds.some((id) => !ownedSet.has(id))) {
        return NextResponse.json(
          { error: t('broadcast.invalidRecipient') },
          { status: 400 },
        )
      }
    }

    const results: BroadcastResult[] = []
    const enqueueRecipients: EnqueueRecipient[] = []
    for (const recipient of recipients) {
      const sanitized = sanitizePhone(recipient.phone)
      let phone = sanitized
      let target: string | undefined
      if (!isValidE164(sanitized)) {
        // WhatsApp Web (Baileys) can address a contact by its stored JID /
        // LID even when there is no usable phone number. Only contacts of
        // recipient rows proven to belong to this account's broadcast are
        // consulted.
        const contact =
          typeof recipient.recipient_id === 'string'
            ? recipientContacts.get(recipient.recipient_id) ?? null
            : null
        const jidTarget = resolveBaileysSendTarget(
          contact as {
            phone?: string | null
            wa_jid?: string | null
            wa_lid?: string | null
            wa_user_id?: string | null
          } | null,
        )
        if (!jidTarget) {
          results.push({
            phone: recipient.phone,
            status: 'failed',
            error: t('broadcast.invalidPhoneFormat'),
          })
          continue
        }
        phone = ''
        target = jidTarget.jid
      }
      const messageParams = sanitizeTemplateMessageParams(
        recipient.messageParams,
      )
      enqueueRecipients.push({
        recipientRowId:
          ownedBroadcastId && typeof recipient.recipient_id === 'string'
            ? recipient.recipient_id
            : '',
        phone,
        ...(target ? { target } : {}),
        params: Array.isArray(recipient.params) ? recipient.params : [],
        ...(messageParams ? { messageParams } : {}),
      })
      results.push({ phone: recipient.phone || target || '', status: 'queued' })
    }

    const enqueued = await enqueueBroadcastRecipients(admin, {
      accountId,
      broadcastId: ownedBroadcastId,
      templateName: template_name,
      templateLanguage: resolvedTemplate.language,
      templateRow,
      recipients: enqueueRecipients,
    })

    return NextResponse.json(
      {
        success: true,
        queued: enqueued.enqueued + enqueued.requeued,
        skipped: enqueued.skipped,
        total: recipients.length,
        sent: 0,
        failed: results.filter((r) => r.status === 'failed').length,
        results,
      },
      { status: 202 },
    )
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp broadcast POST:', error)
    return toErrorResponse(error)
  }
}
