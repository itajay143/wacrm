import type { SupabaseClient } from '@supabase/supabase-js';
import {
  resolveContactSendTarget,
  type WaSendTarget,
} from '@/lib/whatsapp/wa-identity';
import { assertConversationInAccount } from '@/lib/whatsapp/conversation-scope';
import { getT } from '@/lib/i18n/translate';
import type { ProviderMessageKey } from '@/lib/whatsapp/events';
import type { ProviderSendResult } from '@/lib/whatsapp/transport';
import type { ProviderSendPartResult } from '@/lib/whatsapp/send-result';
import { normalizeMessageParts } from '@/lib/whatsapp/message-keys';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';

const t = getT('LibErrors');

// Send plumbing shared by the Flows and automation engines.

export interface EngineContact {
  id: string;
  phone: string | null;
  wa_user_id: string | null;
  wa_jid?: string | null;
  wa_lid?: string | null;
}

export interface EngineRecipient {
  contact: EngineContact;
  sendTarget: WaSendTarget;
}

/**
 * Account-scoped contact + conversation check, then the delivery target.
 */
export async function resolveEngineRecipient(
  db: SupabaseClient,
  args: { accountId: string; conversationId: string; contactId: string }
): Promise<EngineRecipient> {
  // Service-role client bypasses RLS: scope by account_id (migration 017)
  // so nobody can send to another tenant's contact.
  const { data: contact, error: contactErr } = await db
    .from('contacts')
    .select('id, phone, wa_user_id, wa_jid, wa_lid')
    .eq('id', args.contactId)
    .eq('account_id', args.accountId)
    .maybeSingle();
  if (contactErr || !contact) {
    throw new Error(t('send.contactNotFound'));
  }

  // Same for the conversation (GHSA-m4fx-g6pr-hrw8).
  await assertConversationInAccount(db, args.conversationId, args.accountId);

  // Phone number, or the business-scoped user ID if Meta gave none (#519).
  const sendTarget = resolveContactSendTarget(contact);
  if (!sendTarget) {
    throw new Error(
      t('send.noWhatsAppAddress', { phone: contact.phone || t('send.none') })
    );
  }
  return { contact, sendTarget };
}

export interface EngineSendOutcome {
  whatsappMessageId: string;
  /** Baileys message key when the provider returned one. */
  key: ProviderMessageKey | null;
  /** Every part's result for a multi-part template send, in send order. */
  parts: ProviderSendPartResult[];
}

/**
 * Send to the resolved recipient through the account's transport.
 * Returns the provider message id plus the Baileys message key (used
 * for quotes, reactions and receipts).
 */
export async function sendToRecipient(
  { sendTarget }: EngineRecipient,
  attempt: (target: string) => Promise<ProviderSendResult>
): Promise<EngineSendOutcome> {
  const result = await attempt(sendTarget.target);
  return {
    whatsappMessageId: result?.providerMessageId ?? '',
    key: result?.key ?? null,
    parts: normalizeMessageParts(result?.parts),
  };
}

/**
 * Insert the bot's `messages` row and update the conversation preview.
 */
export async function persistBotMessage(
  db: SupabaseClient,
  args: {
    accountId: string;
    conversationId: string;
    row: Record<string, unknown>;
    lastMessageText: string;
  }
): Promise<void> {
  const { error: msgErr } = await db.from('messages').insert({
    conversation_id: args.conversationId,
    sender_type: 'bot',
    ...args.row,
  });
  if (msgErr) {
    // The message was already delivered; the engine logs this error.
    throw new Error(t('send.dbInsertFailed', { message: msgErr.message }));
  }

  // Early delivery/read receipts that arrived before the row existed are
  // parked in pending_message_statuses. Apply them now, like the manual
  // send path does, so bot/flow messages do not stay stuck at `sent`.
  const waMessageId =
    typeof args.row.message_id === 'string' ? args.row.message_id : '';
  const partIds = normalizeMessageParts(args.row.whatsapp_message_parts).map(
    (part) => part.providerMessageId
  );
  const statusIds = [
    ...new Set([waMessageId, ...partIds].filter(Boolean)),
  ];
  for (const statusId of statusIds) {
    try {
      await applyPendingMessageStatuses(db, args.accountId, statusId);
    } catch (err) {
      console.warn(
        '[engine-send] applying pending message statuses failed:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  await db
    .from('conversations')
    .update({
      last_message_text: args.lastMessageText,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', args.conversationId)
    .eq('account_id', args.accountId);
}
