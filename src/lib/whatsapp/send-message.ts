// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `SupabaseClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  getTransport,
  WhatsAppNotConfiguredError,
  type ProviderMessageKey,
  type ProviderSendResult,
  type TransportMediaKind,
  type WhatsAppTransport,
} from '@/lib/whatsapp/transport';
import { BaileysTransportError } from '@/lib/whatsapp/transport-baileys';
import { localizeWorkerError } from '@/lib/whatsapp/worker-error-messages';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { phoneVariants } from '@/lib/whatsapp/phone-utils';
import { isRecipientNotAllowedError } from '@/lib/whatsapp/meta-phone-retry';
import { resolveBaileysSendTarget, resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import {
  buildQuotedProviderKey,
  storedMessageParts,
} from '@/lib/whatsapp/message-keys';
import type { ProviderSendPartResult } from '@/lib/whatsapp/send-result';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import type { MessageTemplate } from '@/types';
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
  templateHeaderMediaUrl,
  templateHeaderText,
} from '@/lib/whatsapp/template-body';
import { templateInteractivePayloadForSend } from '@/lib/whatsapp/template-render';
import {
  checkFreeFormSendGuardrail,
  windowExpiredMessage,
} from '@/lib/whatsapp/session-window';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
  }
}

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
  senderId?: string | null;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API) — every query is filtered by `accountId`
 * either way, so tenancy holds regardless of which client is passed.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const { messageType, contentText, mediaUrl, templateName, interactivePayload } =
    params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  db: SupabaseClient,
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    senderId,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
  } = params;

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  });

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  // Conversation + contact, account-scoped.
  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('*, contact:contacts(*)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .single();

  if (convError || !conversation) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  const contact = conversation.contact;

  // A contact is addressable by phone number OR by business-scoped user
  // ID. Meta withholds the phone number for a customer who has adopted
  // a WhatsApp username, so those contacts carry only a BSUID and are
  // reached through Meta's `recipient` field instead of `to` (issue
  // #519). Phone stays preferred when we have one: only it supports the
  // trunk-prefix variant retry below.
  const resolvedTarget = resolveContactSendTarget(contact);
  if (!resolvedTarget) {
    throw new SendMessageError(
      'bad_request',
      contact?.phone
        ? 'Invalid phone number format'
        : 'Contact has no phone number or WhatsApp user ID',
      400
    );
  }
  const sendTarget = resolvedTarget.target;
  const hasValidPhone = resolvedTarget.isPhone;
  const sanitizedPhone = hasValidPhone ? sendTarget : '';

  // WhatsApp config, account-scoped.
  const { data: config, error: configError } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();

  if (configError || !config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  // Resolve the account's provider transport. `cloud_api` wraps the
  // existing Meta helpers; `baileys` talks to the worker over its
  // authenticated internal RPC (text/reactions/typing in this phase).
  let transport: WhatsAppTransport;
  try {
    transport = await getTransport(accountId, { config });
  } catch (err) {
    if (err instanceof WhatsAppNotConfiguredError) {
      throw new SendMessageError('whatsapp_not_configured', err.message, 400);
    }
    throw err;
  }

  // Server-side 24-hour guardrail: free-form sends outside the window
  // are rejected for both providers unless the account/env switch turns
  // the product guardrail off. Templates reopen the window and are exempt.
  const guardrail = checkFreeFormSendGuardrail({
    provider: transport.provider,
    enforce24hWindow: config.enforce_24h_window,
    messageType,
    lastInboundAt: conversation.last_inbound_at,
  });
  if (!guardrail.allowed) {
    throw new SendMessageError(
      'window_expired',
      windowExpiredMessage(transport.provider),
      403
    );
  }

  // Self-heal legacy CBC ciphertexts for Cloud API accounts. Never
  // decrypt a retained Meta token on a Baileys send: provider switching
  // keeps the token for rollback, and a missing/mismatched keyring must
  // not break WhatsApp Web sends. Fire-and-forget; idempotent.
  if (
    transport.provider !== 'baileys' &&
    config.access_token &&
    isLegacyFormat(config.access_token)
  ) {
    try {
      const accessToken = decrypt(config.access_token);
      void supabaseAdmin()
        .from('whatsapp_config')
        .update({ access_token: encrypt(accessToken) })
        .eq('id', config.id)
        .then(({ error }: { error: { message: string } | null }) => {
          if (error) {
            console.warn(
              '[send-message] access_token GCM upgrade failed:',
              error.message
            );
          }
        });
    } catch (err) {
      console.warn(
        '[send-message] legacy access_token self-heal skipped:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  // Resolve the reply target to its Meta message_id. The parent must
  // belong to this same conversation — otherwise a caller could quote
  // messages they can't see by guessing UUIDs.
  let contextMessageId: string | undefined;
  let contextKey: ProviderMessageKey | undefined;
  if (replyToMessageId) {
    const { data: parent, error: parentError } = await db
      .from('messages')
      .select('message_id, conversation_id, sender_type, whatsapp_message_key')
      .eq('id', replyToMessageId)
      .eq('conversation_id', conversationId)
      .maybeSingle();

    if (parentError || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
      // WhatsApp Web quotes address the parent by its Baileys message
      // key; Cloud API ignores this field and uses contextMessageId.
      contextKey =
        buildQuotedProviderKey(
          parent,
          resolveBaileysSendTarget(contact)?.jid ?? null
        ) ?? undefined;
    }
  }

  // Template row — needed for the send-builder's header + button
  // components AND for the body we persist. The lookup tolerates the
  // en / en_US split so a caller that omits the language still resolves
  // a row (see resolveTemplateRow).
  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  if (messageType === 'template' && templateName) {
    const resolved = await resolveTemplateRow(
      db,
      accountId,
      templateName,
      templateLanguage,
      transport.provider
    );
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        transport.provider === 'baileys'
          ? 'Template row is malformed locally — edit it in Settings → Templates.'
          : 'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
    // WhatsApp Web renders templates locally (no Meta template engine),
    // so the account's own row is required. Fail with an actionable
    // message instead of the worker's opaque "not available locally".
    if (transport.provider === 'baileys' && !templateRow) {
      throw new SendMessageError(
        'template_not_found',
        'Template not found locally — create it in Settings → Templates before sending.',
        400
      );
    }
  }

  const attempt = async (phone: string): Promise<ProviderSendResult> => {
    if (messageType === 'template') {
      return transport.sendTemplate({
        to: phone,
        accountId,
        templateName: templateName!,
        language: sendLanguage,
        template: templateRow ?? undefined,
        messageParams: templateMessageParams ?? undefined,
        params: templateParams || [],
        contextMessageId,
        contextKey,
      });
    }
    if (isMediaKind) {
      return transport.sendMedia({
        to: phone,
        accountId,
        kind: messageType as TransportMediaKind,
        link: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        contextMessageId,
        contextKey,
      });
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'buttons') {
        return transport.sendInteractiveButtons({
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
          contextKey,
        });
      }
      return transport.sendInteractiveList({
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
        contextKey,
      });
    }
    return transport.sendText({
      to: phone,
      text: contentText!,
      contextMessageId,
      contextKey,
    });
  };

  // Send via the account's transport — retry across phone-number
  // variants if Meta rejects with "recipient not in allowed list";
  // persist a working variant back to the contact so the next send goes
  // straight through.
  let waMessageId = '';
  let messageKey: ProviderMessageKey | null = null;
  let messageParts: ProviderSendPartResult[] | null = null;
  let workingPhone = sendTarget;
  try {
    // Variants only make sense for a phone number — a BSUID is opaque
    // and has exactly one correct form, so it gets a single attempt.
    const variants = hasValidPhone ? phoneVariants(sanitizedPhone) : [sendTarget];
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        const result = await attempt(variant);
        waMessageId = result.providerMessageId;
        messageKey = result.key ?? null;
        messageParts = storedMessageParts(result.parts);
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] variant "${variant}" rejected by Meta, trying next…`
        );
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    if (err instanceof BaileysTransportError) {
      console.error('[send-message] WhatsApp Web send failed:', err.code, err.message);
      const localized = localizeWorkerError(err);
      if (err.code === 'baileys_unsupported') {
        throw new SendMessageError('baileys_unsupported', localized, 501);
      }
      if (err.code === 'not_connected') {
        throw new SendMessageError('whatsapp_not_connected', localized, 503);
      }
      if (err.code === 'worker_unavailable') {
        throw new SendMessageError('whatsapp_provider_unavailable', localized, 503);
      }
      if (err.code === 'bad_request' || err.code === 'not_configured') {
        throw new SendMessageError('baileys_error', localized, 400);
      }
      throw new SendMessageError('baileys_error', localized, err.httpStatus || 502);
    }
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    console.error('[send-message] Meta send failed for all variants:', message);
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502);
  }

  if (hasValidPhone && workingPhone !== sanitizedPhone) {
    console.log(
      `[send-message] Auto-corrected contact phone: ${sanitizedPhone} → ${workingPhone}`
    );
    await db
      .from('contacts')
      .update({ phone: workingPhone })
      .eq('id', contact.id)
      .eq('account_id', accountId);
  }

  // Persist the sent message. Field names MUST match the messages
  // schema (see 001_initial_schema.sql).
  // Interactive messages persist the body as content_text (so the
  // conversation-list preview reads sensibly) plus the full structured
  // payload so the thread can re-render the buttons / rows.
  //
  // Templates persist the *substituted* body. The composer pre-renders
  // and posts it as contentText; every other caller (the public API,
  // most importantly) sends none, and storing null there left the
  // Inbox rendering an empty bubble — issue #483.
  const persistedText =
    messageType === 'interactive'
      ? interactivePayload!.body
      : messageType === 'template'
        ? templateContentText(
            templateRow,
            templateBodyParams(templateParams, templateMessageParams),
            contentText
          )
        : (contentText ?? null);

  // WhatsApp Web renders template quick replies locally (native buttons
  // or a numbered list). Persist the equivalent interactive payload so a
  // customer's quoted numeric reply resolves back to the button id.
  const persistedInteractivePayload =
    messageType === 'interactive'
      ? interactivePayload
      : messageType === 'template' &&
          transport.provider === 'baileys' &&
          templateRow
        ? templateInteractivePayloadForSend({
            template: templateRow,
            params: templateParams ?? [],
            messageParams: templateMessageParams as SendTimeParams | undefined,
          })
        : null;

  const { data: messageRecord, error: msgError } = await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: senderId ?? null,
      content_type: messageType,
      content_text: persistedText,
      media_url:
        messageType === 'template'
          ? templateHeaderMediaUrl(templateRow, templateMessageParams)
          : mediaUrl || null,
      template_header_text:
        messageType === 'template'
          ? templateHeaderText(templateRow, templateMessageParams)
          : null,
      template_name: templateName || null,
      interactive_payload: persistedInteractivePayload,
      message_id: waMessageId,
      status: 'sent',
      reply_to_message_id: replyToMessageId || null,
      provider: transport.provider,
      whatsapp_message_key: messageKey,
      ...(messageParts ? { whatsapp_message_parts: messageParts } : {}),
    })
    .select()
    .single();

  if (msgError) {
    console.error('[send-message] error inserting sent message:', msgError);
    throw new SendMessageError(
      'db_error',
      `Message sent but failed to save to DB: ${msgError.message}`,
      500
    );
  }

  const statusIds = [
    ...new Set(
      [waMessageId, ...(messageParts?.map((part) => part.providerMessageId) ?? [])].filter(
        Boolean
      )
    ),
  ];
  for (const statusId of statusIds) {
    await applyPendingMessageStatuses(supabaseAdmin(), accountId, statusId);
  }

  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${messageType}]`;

  await db
    .from('conversations')
    .update({
      last_message_text: lastMessageText,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId)
    .eq('account_id', accountId);

  // Pause any active Flow run for this contact — the agent stepping in
  // is the strongest "yield, human is here" signal. Best-effort.
  try {
    const { error: pauseErr } = await supabaseAdmin()
      .from('flow_runs')
      .update({
        status: 'paused_by_agent',
        ended_at: new Date().toISOString(),
        end_reason: 'agent_replied',
      })
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .eq('status', 'active');
    if (pauseErr) {
      console.error('[flows] pause-on-agent-send failed:', pauseErr.message);
    }
  } catch (err) {
    console.error(
      '[flows] pause-on-agent-send threw:',
      err instanceof Error ? err.message : err
    );
  }

  return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
}
