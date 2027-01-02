/**
 * Broadcast → Inbox message rows (Phase 22.4, migration 095).
 *
 * Broadcast template sends used to live only in `broadcast_recipients`
 * and `whatsapp_outbound_queue`, so they were invisible in the Inbox and
 * quotes/reactions/status receipts could not resolve against a message
 * row. After a successful broadcast send the worker calls
 * `recordBroadcastMessage`, which renders the same substituted content a
 * normal template send persists and hands it to the
 * `record_broadcast_message` RPC. The RPC finds or creates the
 * recipient's conversation, inserts one `messages` row per recipient
 * (deduped by the unique `(conversation_id, message_id)` and
 * `broadcast_recipient_id` indexes), updates the preview on a newly
 * created conversation and applies any early status receipts parked for
 * the provider ids. The insert never runs the inbound pipeline, so
 * broadcasts do not trigger automations, AI auto-replies, flows or
 * unread bumps. Best-effort: returns null (after logging) instead of
 * throwing.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { MessageTemplate } from '@/types';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import { storedMessageParts } from '@/lib/whatsapp/message-keys';
import type { ProviderSendPartResult } from '@/lib/whatsapp/send-result';
import type { SendTimeParams } from '@/lib/whatsapp/send-time-params';
import { renderTemplate } from '@/lib/whatsapp/template-render';

export interface BroadcastMessageInput {
  accountId: string;
  broadcastId: string;
  recipientId: string;
  /** Provider result of the successful send (first part + all parts). */
  providerMessageId: string;
  providerMessageKey?: Record<string, unknown> | null;
  parts?: ProviderSendPartResult[] | null;
  template: MessageTemplate | null;
  templateName: string;
  templateParams: string[];
  messageParams?: SendTimeParams;
  /** ISO timestamp of the send (defaults to now). */
  sentAt?: string;
}

export interface RecordedBroadcastMessage {
  id: string;
  conversationId: string;
  created: boolean;
}

interface BroadcastMessageContent {
  content_text: string | null;
  media_url: string | null;
  template_header_text: string | null;
  template_name: string;
  interactive_payload: InteractiveMessagePayload | null;
  preview: string;
  sent_at: string;
}

/**
 * Render the same substituted content a normal template send persists
 * (substituted body, resolved header, quick-reply interactive payload).
 * Never throws: a template that cannot render still records a row with
 * the `[template]` preview.
 */
export function renderBroadcastMessageContent(
  template: MessageTemplate | null,
  templateParams: string[],
  templateName: string,
  messageParams?: SendTimeParams
): Omit<BroadcastMessageContent, 'sent_at'> {
  const empty = {
    content_text: null,
    media_url: null,
    template_header_text: null,
    template_name: templateName,
    interactive_payload: null,
    preview: '[template]',
  };
  if (!template) return empty;
  try {
    const rendered = renderTemplate({
      template,
      params: templateParams,
      messageParams,
    });
    const contentText = rendered.body.trim() ? rendered.body : rendered.text;
    const header = rendered.header;
    const interactivePayload: InteractiveMessagePayload | null =
      rendered.quickReplies.length > 0 && contentText.trim()
        ? {
            kind: 'buttons',
            body: rendered.body.trim() || rendered.text.trim(),
            ...(header?.type === 'text' ? { header: header.text } : {}),
            ...(rendered.footer ? { footer: rendered.footer } : {}),
            buttons: rendered.quickReplies.map((button) => ({
              id: button.id,
              title: button.title,
            })),
          }
        : null;
    return {
      content_text: contentText || null,
      media_url: header && header.type !== 'text' ? header.link : null,
      template_header_text: header?.type === 'text' ? header.text : null,
      template_name: templateName,
      interactive_payload: interactivePayload,
      preview: contentText.trim() ? contentText : '[template]',
    };
  } catch {
    return empty;
  }
}

/** Preview text for the conversation list / last message. */
export function broadcastMessagePreview(
  template: MessageTemplate | null,
  templateParams: string[],
  messageParams?: SendTimeParams
): string {
  return renderBroadcastMessageContent(template, templateParams, '', messageParams)
    .preview;
}

export async function recordBroadcastMessage(
  db: SupabaseClient,
  input: BroadcastMessageInput
): Promise<RecordedBroadcastMessage | null> {
  const providerMessageId = input.providerMessageId?.trim();
  if (!providerMessageId) return null;

  try {
    const content: BroadcastMessageContent = {
      ...renderBroadcastMessageContent(
        input.template,
        input.templateParams,
        input.templateName,
        input.messageParams
      ),
      sent_at: input.sentAt ?? new Date().toISOString(),
    };

    const { data, error } = await db.rpc('record_broadcast_message', {
      p_account_id: input.accountId,
      p_broadcast_id: input.broadcastId,
      p_recipient_id: input.recipientId,
      p_provider_message_id: providerMessageId,
      p_provider_message_key: input.providerMessageKey ?? null,
      p_parts: storedMessageParts(input.parts ?? null),
      p_content: content,
    });

    if (error) {
      console.error(
        '[broadcast-message] recording broadcast message failed:',
        error.message
      );
      return null;
    }

    const row = (Array.isArray(data) ? data[0] : data) as
      | { message_id?: unknown; conversation_id?: unknown; created?: unknown }
      | null
      | undefined;
    const id = typeof row?.message_id === 'string' ? row.message_id : null;
    const conversationId =
      typeof row?.conversation_id === 'string' ? row.conversation_id : null;
    if (!id || !conversationId) {
      console.warn('[broadcast-message] broadcast message row was not recorded', {
        broadcastId: input.broadcastId,
        recipientId: input.recipientId,
      });
      return null;
    }
    return { id, conversationId, created: row?.created === true };
  } catch (err) {
    console.error(
      '[broadcast-message] recording broadcast message failed:',
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}
