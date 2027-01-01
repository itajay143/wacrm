import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { getTransport, normalizeProvider } from '@/lib/whatsapp/transport'
import type { SendTimeParams } from '@/lib/whatsapp/send-time-params'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import { storedMessagePartIds } from '@/lib/whatsapp/message-keys'
import {
  enqueueBroadcastRecipients,
  sanitizeTemplateMessageParams,
  type EnqueueRecipient,
} from '@/lib/whatsapp/broadcast-queue'
import { sanitizePhone, isValidE164, phoneVariants } from '@/lib/whatsapp/phone-utils'
import { isRecipientNotAllowedError } from '@/lib/whatsapp/meta-phone-retry'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

interface BroadcastResult {
  phone: string
  status: 'sent' | 'failed' | 'queued'
  whatsapp_message_id?: string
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
    // This endpoint writes NOTHING to the database: it reads the config
    // and template, then calls Meta directly. So unlike the rest of the
    // app there was no RLS policy backstopping a missing role check —
    // resolving `account_id` straight off the profile (which only needs
    // 'viewer') was the ONLY gate, and it let a viewer blast a template
    // to arbitrary phone numbers from the account's WhatsApp number.
    // Nothing about that is recoverable after the fact, so the check has
    // to happen here.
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
      .select('*')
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

    const provider = normalizeProvider(config.provider)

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
      provider,
    )
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        {
          error:
            provider === 'baileys'
              ? t('broadcast.templateMalformedLocal')
              : t('broadcast.templateMalformed'),
        },
        { status: 500 },
      )
    }
    const templateRow = resolvedTemplate.row

    // Baileys: enqueue into the worker's paced outbound queue instead of
    // sending inline. Idempotency keys are per broadcast recipient when
    // the caller passes `broadcast_id` + `recipient_id`.
    if (provider === 'baileys') {
      if (!templateRow) {
        return NextResponse.json(
          { error: t('broadcast.templateNotFoundLocal') },
          { status: 400 },
        )
      }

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
      if (recipientIds.length > 0) {
        if (!ownedBroadcastId) {
          return NextResponse.json(
            { error: t('broadcast.invalidRecipient') },
            { status: 400 },
          )
        }
        const { data: ownedRecipients, error: recErr } = await admin
          .from('broadcast_recipients')
          .select('id')
          .eq('broadcast_id', ownedBroadcastId)
          .in('id', recipientIds)
        if (recErr) {
          console.error('Error validating broadcast recipients:', recErr.message)
          return NextResponse.json(
            { error: t('common.unknownError') },
            { status: 500 },
          )
        }
        const ownedSet = new Set(
          ((ownedRecipients ?? []) as Array<{ id: string }>).map((r) => r.id),
        )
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
        if (!isValidE164(sanitized)) {
          results.push({
            phone: recipient.phone,
            status: 'failed',
            error: t('broadcast.invalidPhoneFormat'),
          })
          continue
        }
        const messageParams = sanitizeTemplateMessageParams(
          recipient.messageParams,
        )
        enqueueRecipients.push({
          recipientRowId:
            ownedBroadcastId && typeof recipient.recipient_id === 'string'
              ? recipient.recipient_id
              : '',
          phone: sanitized,
          params: Array.isArray(recipient.params) ? recipient.params : [],
          ...(messageParams ? { messageParams } : {}),
        })
        results.push({ phone: recipient.phone, status: 'queued' })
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
    }

    const transport = await getTransport(accountId, { config })

    const results: BroadcastResult[] = []
    let sentCount = 0
    let failedCount = 0

    for (const recipient of recipients) {
      const sanitized = sanitizePhone(recipient.phone)

      if (!isValidE164(sanitized)) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: t('broadcast.invalidPhoneFormat'),
        })
        failedCount++
        continue
      }

      // Retry with phone variants on "not in allowed list" so numbers
      // that differ only in a trunk-prefix 0 still reach recipients.
      const variants = phoneVariants(sanitized)
      let sentMessageId: string | null = null
      let sentMessageIds: string[] | null = null
      let lastError: string | null = null

      for (const variant of variants) {
        try {
          const result = await transport.sendTemplate({
            to: variant,
            accountId,
            templateName: template_name,
            language: resolvedTemplate.language,
            template: templateRow ?? undefined,
            messageParams: recipient.messageParams,
            params: recipient.params ?? [],
          })
          sentMessageId = result.providerMessageId
          sentMessageIds = storedMessagePartIds(result.parts)
          lastError = null
          break
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : t('common.unknownError')
          if (!isRecipientNotAllowedError(errorMessage)) {
            lastError = errorMessage
            break
          }
          lastError = errorMessage
          // retry with next variant
        }
      }

      if (sentMessageId) {
        if (broadcast_id && recipient.recipient_id && sentMessageIds) {
          await supabase
            .from('broadcast_recipients')
            .update({ whatsapp_message_ids: sentMessageIds })
            .eq('id', recipient.recipient_id)
            .eq('broadcast_id', broadcast_id)
        }
        results.push({
          phone: recipient.phone,
          status: 'sent',
          whatsapp_message_id: sentMessageId,
        })
        sentCount++
      } else {
        console.error(
          `Failed to send broadcast to ${recipient.phone}:`,
          lastError
        )
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: lastError || t('common.unknownError'),
        })
        failedCount++
      }
    }

    return NextResponse.json({
      success: true,
      total: recipients.length,
      sent: sentCount,
      failed: failedCount,
      results,
    })
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp broadcast POST:', error)
    return toErrorResponse(error)
  }
}
