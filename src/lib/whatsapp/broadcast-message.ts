/**
 * Broadcast → Inbox message rows (Phase 22.4, migration 095).
 *
 * After a successful broadcast template send the worker calls
 * `recordBroadcastMessage`, which hands the content the session
 * rendered (the exact substituted body, resolved header and quick-reply
 * payload) to the `record_broadcast_message` RPC. The RPC finds or
 * creates the recipient's conversation, inserts one `messages` row per
 * recipient (deduped by the unique `(conversation_id, message_id)` and
 * `broadcast_recipient_id` indexes), updates the preview on a newly
 * created conversation and applies any early status receipts parked for
 * the provider ids. The insert never runs the inbound pipeline, so
 * broadcasts do not trigger automations, AI auto-replies, flows or
 * unread bumps. Best-effort: returns null (after logging) instead of
 * throwing.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { storedMessageParts } from '@/lib/whatsapp/message-keys';
import type { ProviderSendPartResult } from '@/lib/whatsapp/send-result';
import type { TemplateSendContent } from '@/lib/whatsapp/worker-protocol';

export interface BroadcastMessageInput {
  accountId: string;
  broadcastId: string;
  recipientId: string;
  /** Provider result of the successful send (first part + all parts). */
  providerMessageId: string;
  providerMessageKey?: Record<string, unknown> | null;
  parts?: ProviderSendPartResult[] | null;
  templateName: string;
  /** Rendered content the session dispatched (null when unavailable). */
  content?: TemplateSendContent | null;
  /** ISO timestamp of the send (defaults to now). */
  sentAt?: string;
}

export interface RecordedBroadcastMessage {
  id: string;
  conversationId: string;
  created: boolean;
}

export async function recordBroadcastMessage(
  db: SupabaseClient,
  input: BroadcastMessageInput
): Promise<RecordedBroadcastMessage | null> {
  const providerMessageId = input.providerMessageId?.trim();
  if (!providerMessageId) return null;

  try {
    const content = input.content ?? null;
    const { data, error } = await db.rpc('record_broadcast_message', {
      p_account_id: input.accountId,
      p_broadcast_id: input.broadcastId,
      p_recipient_id: input.recipientId,
      p_provider_message_id: providerMessageId,
      p_provider_message_key: input.providerMessageKey ?? null,
      p_parts: storedMessageParts(input.parts ?? null),
      p_content: {
        content_text: content?.contentText ?? null,
        media_url: content?.mediaUrl ?? null,
        template_header_text: content?.headerText ?? null,
        template_name: input.templateName,
        interactive_payload: content?.interactivePayload ?? null,
        preview: content?.contentText?.trim() ? content.contentText : '[template]',
        sent_at: input.sentAt ?? new Date().toISOString(),
      },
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
