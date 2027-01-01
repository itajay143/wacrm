import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
} from '@/lib/flows/meta-send'
import {
  getTransport,
  normalizeProvider,
  type ProviderSendResult,
} from '@/lib/whatsapp/transport'
import {
  persistBotMessage,
  resolveEngineRecipient,
  sendWithPhoneVariants,
} from '@/lib/whatsapp/engine-send'
import {
  resolveTemplateRow,
  templateContentText,
  templateHeaderMediaUrl,
  templateHeaderText,
} from '@/lib/whatsapp/template-body'
import { templateInteractivePayloadForSend } from '@/lib/whatsapp/template-render'
import {
  templateSendRequirements,
} from '@/lib/whatsapp/template-param-requirements'
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators'
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder'
import { storedMessageParts } from '@/lib/whatsapp/message-keys';
import { supabaseAdmin } from './admin-client'
import { getT } from '@/lib/i18n/translate'
import {
  checkFreeFormSendGuardrail,
  windowExpiredMessage,
} from '@/lib/whatsapp/session-window'

const t = getT('LibErrors')

// ------------------------------------------------------------
// Automation-side Meta sender.
//
// Mirrors the logic in src/app/api/whatsapp/send/route.ts but uses
// the service-role client (engine has no cookies) and accepts the
// user / conversation / contact identifiers the engine already has
// on hand. Kept here (rather than refactoring the user-facing send
// route) to avoid risk to the working manual-send path — they can
// converge in a later refactor.
// ------------------------------------------------------------

interface SendTextArgs {
  /** Account-level tenancy key. Drives contact + whatsapp_config
   *  lookups so an automation authored by user A still sends through
   *  the WhatsApp number user B saved on the same account. */
  accountId: string
  /** Original author of the automation/flow — used for INSERT audit
   *  columns (messages.sender_id-ish) and for resolving the agent's
   *  identity in logs. Not consulted for tenancy. */
  userId: string
  conversationId: string
  contactId: string
  text: string
}

interface SendTemplateArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  templateName: string
  language?: string
  params?: string[]
  /** Header-text and URL/COPY_CODE button values for this send. */
  messageParams?: SendTimeParams
}

export async function engineSendText(args: SendTextArgs): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'text' })
}

export async function engineSendTemplate(
  args: SendTemplateArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendViaMeta({ ...args, kind: 'template' })
}

interface SendInteractiveArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  payload: InteractiveMessagePayload
}

/**
 * Send an interactive (reply-buttons or list) message from the
 * automation engine.
 *
 * Delegates to the Flows interactive senders
 * (`engineSendInteractiveButtons` / `engineSendInteractiveList`), which
 * already own the account-scoped lookup, phone-variant retry, and the
 * `messages` insert with `interactive_payload` + `sender_type='bot'`.
 * Both engines want identical behaviour here, so there's one
 * implementation rather than a second hand-rolled copy that could drift.
 */
export async function engineSendInteractive(
  args: SendInteractiveArgs,
): Promise<{ whatsapp_message_id: string }> {
  const { payload, accountId, userId, conversationId, contactId } = args
  const common = { accountId, userId, conversationId, contactId }
  if (payload.kind === 'buttons') {
    return engineSendInteractiveButtons({
      ...common,
      bodyText: payload.body,
      headerText: payload.header,
      footerText: payload.footer,
      buttons: payload.buttons,
    })
  }
  return engineSendInteractiveList({
    ...common,
    bodyText: payload.body,
    buttonLabel: payload.button_label,
    headerText: payload.header,
    footerText: payload.footer,
    sections: payload.sections,
  })
}

type SendInput =
  | (SendTextArgs & { kind: 'text' })
  | (SendTemplateArgs & { kind: 'template' })

async function sendViaMeta(input: SendInput): Promise<{ whatsapp_message_id: string }> {
  const db = supabaseAdmin()

  const recipient = await resolveEngineRecipient(db, input)

  const { data: config, error: configErr } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', input.accountId)
    .single()
  if (configErr || !config) {
    throw new Error(t('send.notConfigured'))
  }

  const provider = normalizeProvider(config.provider);
  const transport = await getTransport(input.accountId, { config })

  // Server-side 24-hour guardrail for free-form automation sends; templates
  // reopen the window and are always allowed.
  if (input.kind !== 'template') {
    const { data: conversation } = await db
      .from('conversations')
      .select('last_inbound_at')
      .eq('id', input.conversationId)
      .eq('account_id', input.accountId)
      .maybeSingle()
    const guardrail = checkFreeFormSendGuardrail({
      provider,
      enforce24hWindow: config.enforce_24h_window,
      messageType: input.kind,
      lastInboundAt: conversation?.last_inbound_at ?? null,
    })
    if (!guardrail.allowed) {
      throw new Error(windowExpiredMessage(provider))
    }
  }

  // Local template row. For Cloud API a missing row is fine: Meta still
  // sends by template name and we just can't reconstruct the text the
  // customer saw. Baileys renders templates locally (`template-render.ts`)
  // so the row is required — fail with an actionable message instead of
  // an opaque render error inside the transport.
  const resolvedTemplate =
    input.kind === 'template'
      ? await resolveTemplateRow(
          db,
          input.accountId,
          input.templateName,
          input.language,
          provider,
        )
      : null;
  if (provider === 'baileys' && resolvedTemplate?.malformed) {
    throw new Error(t('send.templateMalformedLocal'));
  }
  if (
    provider === 'baileys' &&
    input.kind === 'template' &&
    !resolvedTemplate?.row
  ) {
    throw new Error(t('send.templateNotFoundLocal'));
  }
  const templateRow = resolvedTemplate?.row ?? null;

  // WhatsApp Web renders templates locally (no Meta-side validation), so
  // reject missing body / header / button values here instead of shipping
  // literal {{1}} placeholders. Cloud API keeps Meta's own validation.
  if (provider === 'baileys' && input.kind === 'template' && templateRow) {
    const missing: string[] = []
    const bodyKeys = extractTemplateVariables(templateRow.body_text ?? '')
    bodyKeys.forEach((key, index) => {
      if (!input.params?.[index]?.trim()) missing.push(`{{${key}}}`)
    })
    const requirements = templateSendRequirements(templateRow)
    if (
      requirements.headerTextVariable &&
      !input.messageParams?.headerText?.trim()
    ) {
      missing.push(`{{${requirements.headerTextVariable}}}`)
    }
    for (const field of requirements.buttonParams) {
      if (
        field.required &&
        !input.messageParams?.buttonParams?.[field.index]?.trim()
      ) {
        missing.push(field.label)
      }
    }
    if (missing.length > 0) {
      throw new Error(
        t('send.templateParamsRequired', { fields: missing.join(', ') }),
      )
    }
  }

  const attempt = async (phone: string): Promise<ProviderSendResult> => {
    if (input.kind === 'template') {
      return transport.sendTemplate({
        to: phone,
        accountId: input.accountId,
        templateName: input.templateName,
        language: input.language,
        template: templateRow ?? undefined,
        messageParams: input.messageParams,
        params: input.params,
      })
    }
    return transport.sendText({
      to: phone,
      text: input.text,
    })
  }

  const outcome = await sendWithPhoneVariants(db, recipient, attempt)
  const waMessageId = outcome.whatsappMessageId
  const messageParts = storedMessageParts(outcome.parts)

  const content_type = input.kind === 'template' ? 'template' : 'text'
  // Templates persist the substituted body, same as the manual and
  // public-API send paths. This was unconditionally null, so every
  // automation template send rendered as an empty bubble (issue #483).
  const content_text =
    input.kind === 'text'
      ? input.text
      : templateContentText(templateRow, input.params ?? [])
  const template_name = input.kind === 'template' ? input.templateName : null
  const template_header_text =
    input.kind === 'template'
      ? templateHeaderText(templateRow, input.messageParams)
      : null
  const template_header_media_url =
    input.kind === 'template'
      ? templateHeaderMediaUrl(templateRow, input.messageParams)
      : null
  // Template quick replies are rendered locally on WhatsApp Web; keep the
  // interactive payload so quoted numeric replies map back to the button.
  const interactivePayload =
    transport.provider === 'baileys' && input.kind === 'template' && templateRow
      ? templateInteractivePayloadForSend({
          template: templateRow,
          params: input.params ?? [],
          messageParams: input.messageParams,
        })
      : null

  await persistBotMessage(db, {
    accountId: input.accountId,
    conversationId: input.conversationId,
    row: {
      content_type,
      content_text,
      media_url: template_header_media_url,
      template_header_text,
      template_name,
      message_id: waMessageId,
      status: 'sent',
      provider: transport.provider,
      ...(interactivePayload ? { interactive_payload: interactivePayload } : {}),
      ...(outcome.key ? { whatsapp_message_key: outcome.key } : {}),
      ...(messageParts ? { whatsapp_message_parts: messageParts } : {}),
    },
    lastMessageText:
      input.kind === 'template'
        ? (content_text ?? `[template:${input.templateName}]`)
        : input.text,
  })

  return { whatsapp_message_id: waMessageId }
}
