/**
 * Provider-neutral inbound WhatsApp pipeline.
 *
 * Identity → contact → conversation resolution, reactions, idempotent
 * message insert, unread bump, broadcast-reply flagging, flows,
 * automations, AI auto-reply and public-webhook delivery live here.
 * The worker's internal events route maps Baileys events into
 * `NormalizedInboundEvent`s (`events.ts`) and hands them to
 * `processInboundEvent`.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import { normalizePhone } from './phone-utils'
import { lookupMessageByProviderId } from './message-keys'
import {
  applyCustomerReaction,
  lookupReactionTargetInternalId,
  parkPendingReaction,
  reconcilePendingReactionsForTarget,
} from './reactions'
import {
  hasUsableIdentity,
  identityDisplayName,
  isPlaceholderContactName,
  type WaIdentity,
} from './wa-identity'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import {
  enrichIdentityWithLidMapping,
  findMatchingContacts,
  identitiesFromContact,
  identitiesFromWaIdentity,
  mergeMatchedContacts,
  recordLidMappingFromIdentity,
  registerContactIdentities,
} from '@/lib/contacts/identity'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound'
import { captureReferralSource } from '@/lib/contacts/referral-source'
import { resumeAwaitingReply, runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import {
  applyBroadcastRecipientStatus,
  flagBroadcastReply,
  flagBroadcastReplyForRecipient,
} from './broadcast-recipient-webhook'
import { applyMessageStatus } from './message-status-sync'
import type {
  NormalizedInboundEvent,
  NormalizedInboundMessageEvent,
  NormalizedInboundReactionEvent,
  NormalizedStatusEvent,
} from './events'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processInboundMessage. */
  wasCreated: boolean
}

interface ConversationRow {
  id: string
  status?: string | null
  first_inbound_at?: string | null
}

interface ConversationOutcome {
  conversation: ConversationRow
  created: boolean
}

interface ResolvedThread {
  contact: ContactRow
  conversation: ConversationRow
  wasCreated: boolean
}

/**
 * Process one normalized inbound event. Status events are independent of
 * the contact/conversation flow; message and reaction events share the
 * thread-resolution prologue.
 */
export async function processInboundEvent(
  db: SupabaseClient,
  event: NormalizedInboundEvent
): Promise<void> {
  switch (event.kind) {
    case 'message':
      return processInboundMessage(db, event)
    case 'reaction':
      return processInboundReaction(db, event)
    case 'status':
      return processStatusUpdate(db, event)
  }
}

function timestampToIso(timestamp: string | number): string | null {
  const seconds = Number.parseInt(String(timestamp), 10)
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null
}

export async function processStatusUpdate(
  db: SupabaseClient,
  event: NormalizedStatusEvent
): Promise<void> {
  const failure = event.failure
  if (failure) {
    console.warn(
      `WhatsApp message ${event.providerMessageId} failed: [${failure.code}] ${failure.title}` +
        (failure.details ? ` — ${failure.details}` : '')
    )
  }

  if (!event.accountId) return
  const accountId = event.accountId

  const advancedMessages = await applyMessageStatus(db, accountId, {
    wamid: event.providerMessageId,
    status: event.status,
    failure,
    statusAt: timestampToIso(event.timestamp),
  })

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  await applyBroadcastRecipientStatus(db, accountId, {
    whatsappMessageId: event.providerMessageId,
    status: event.status,
    occurredAt: timestampToIso(event.timestamp) ?? new Date().toISOString(),
    failure,
  })

  // 3) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  for (const advanced of advancedMessages) {
    await dispatchWebhookEvent(db, accountId, 'message.status_updated', {
      whatsapp_message_id: event.providerMessageId,
      conversation_id: advanced.conversation_id,
      status: event.status,
    })
  }
}

/**
 * Resolve the sender's contact + conversation and emit
 * `conversation.created` when the thread is first opened.
 *
 * Shared by message and reaction events. Returns null when the delivery
 * carries neither a phone number nor a BSUID (nothing to key a contact
 * on), or when a DB write failed.
 */
async function resolveThread(
  db: SupabaseClient,
  args: {
    accountId: string
    configOwnerUserId: string
    identity: WaIdentity
    providerMessageId: string
    referral?: unknown
    timestamp: number
  }
): Promise<ResolvedThread | null> {
  // Phone number OR business-scoped user ID — WhatsApp sends only the
  // latter for a sender who has adopted a WhatsApp username (#519).
  if (!hasUsableIdentity(args.identity)) {
    // Neither key present. Creating a row anyway would mean an
    // unreachable contact that can never be matched again, so drop the
    // delivery loudly instead of silently accumulating them.
    console.error(
      '[webhook] inbound message carries neither a phone number nor a BSUID nor a JID; skipping:',
      args.providerMessageId
    )
    return null
  }

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    db,
    args.accountId,
    args.configOwnerUserId,
    args.identity
  )
  if (!contactOutcome) return null
  const contactRecord = contactOutcome.contact

  if (args.referral && !contactRecord.referral_source) {
    await captureReferralSource(
      db,
      contactRecord.id,
      args.referral,
      args.timestamp
    )
  }

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    db,
    args.accountId,
    args.configOwnerUserId,
    contactRecord.id
  )
  if (!convResult) return null
  const conversation = convResult.conversation

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // any reaction short-circuit — so a conversation first opened by a
  // reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(db, args.accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  return {
    contact: contactRecord,
    conversation,
    wasCreated: contactOutcome.wasCreated,
  }
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * A reaction whose target message is not stored yet (media download/DB
 * write still in flight, offline replay ordering, or a restart) is
 * parked in `whatsapp_pending_reactions` instead of being dropped; it is
 * reconciled when the target message is inserted or by the worker's
 * periodic sweep.
 */
export async function processInboundReaction(
  db: SupabaseClient,
  event: NormalizedInboundReactionEvent
): Promise<void> {
  const thread = await resolveThread(db, {
    accountId: event.accountId,
    configOwnerUserId: event.configOwnerUserId,
    identity: event.identity,
    providerMessageId: event.providerMessageId,
    referral: event.referral,
    timestamp: event.timestamp,
  })
  if (!thread) return

  if (!event.targetProviderMessageId) return
  const targetInternalId = await lookupReactionTargetInternalId(
    db,
    event.targetProviderMessageId,
    thread.conversation.id
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; parking for reconciliation',
      event.targetProviderMessageId
    )
    const identity = event.identity
    const chatJid =
      event.providerMessageKey?.remoteJid ??
      identity.jid ??
      identity.lid ??
      identity.phone ??
      ''
    const senderJid =
      identity.jid ?? identity.lid ?? identity.phone ?? chatJid
    await parkPendingReaction(db, {
      accountId: event.accountId,
      conversationId: thread.conversation.id,
      contactId: thread.contact.id,
      chatJid,
      senderJid: senderJid || null,
      targetProviderMessageId: event.targetProviderMessageId,
      providerMessageId: event.providerMessageId,
      emoji: event.emoji,
      identity,
      timestamp: event.timestamp,
    })
    return
  }

  await applyCustomerReaction(db, {
    targetMessageId: targetInternalId,
    emoji: event.emoji,
    conversationId: thread.conversation.id,
    contactId: thread.contact.id,
  })
}

export async function processInboundMessage(
  db: SupabaseClient,
  event: NormalizedInboundMessageEvent
): Promise<void> {
  const thread = await resolveThread(db, {
    accountId: event.accountId,
    configOwnerUserId: event.configOwnerUserId,
    identity: event.identity,
    providerMessageId: event.providerMessageId,
    referral: event.referral,
    timestamp: event.timestamp,
  })
  if (!thread) return
  const contactRecord = thread.contact
  const conversation = thread.conversation
  const {
    accountId,
    configOwnerUserId,
    providerMessageId,
    contentType,
    contentText,
    interactiveReplyId,
  } = event

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null
  let replyToBroadcastRecipientId: string | null = null
  if (event.replyToProviderMessageId) {
    const parent = await lookupReplyTarget(
      db,
      event.replyToProviderMessageId,
      conversation.id
    )
    replyToInternalId = parent?.id ?? null
    replyToBroadcastRecipientId = parent?.broadcastRecipientId ?? null
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        event.replyToProviderMessageId
      )
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, media_type, template_name, message_id, status,
  //   created_at
  const receivedAt = timestampToIso(event.timestamp) ?? new Date().toISOString()

  // Idempotent insert. Provider retries deliver the same event again (a
  // slow ack, a transient 5xx), replaying the exact same message.id. The
  // unique index on (conversation_id, message_id) added in migration 037
  // makes a replay conflict; `ignoreDuplicates` turns that into an ON
  // CONFLICT DO NOTHING, and the `.select()` then returns the inserted row
  // ONLY on a genuine first insert — an empty result means this delivery
  // was a replay. This is the single idempotency boundary that must sit
  // BEFORE the unread bump and all downstream fan-out below (issue #367).
  const { data: insertedRows, error: msgError } = await db
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'customer',
        content_type: contentType,
        content_text: contentText,
        media_url: event.mediaUrl,
        // Provider's MIME type for the attachment (migration 039).
        media_type: event.mediaType,
        message_id: providerMessageId,
        status: 'delivered',
        created_at: receivedAt,
        reply_to_message_id: replyToInternalId,
        // Only populated for content_type='interactive'. Migration 010 added
        // the column; null for every other content_type so existing inserts
        // behave identically.
        interactive_reply_id: interactiveReplyId,
        // Non-null only for a `type: 'unsupported'` delivery, where they
        // hold the provider's reason. Inbound rows are never
        // status='failed', so the thread's delivery-failure banner (which
        // gates on that) is unaffected; these are here so the reason
        // survives and can be queried.
        error_code: event.errorCode,
        error_title: event.errorTitle,
        error_details: event.errorDetails,
        // Baileys message key (migration 080) for reactions, quotes and
        // edits.
        whatsapp_message_key: event.providerMessageKey ?? null,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    )
    .select('id')

  if (msgError) {
    console.error('Error inserting message:', msgError)
    return
  }

  // Replayed delivery: the message already exists, so acknowledge it as a
  // no-op. Returning here is what keeps a retry from double-bumping unread,
  // re-advancing flows, re-firing automations, re-invoking AI handling, and
  // re-dispatching public webhooks (issue #367).
  if (!insertedRows || insertedRows.length === 0) {
    console.info(
      '[webhook] duplicate inbound message ignored (idempotent replay):',
      providerMessageId
    )
    try {
      await reconcilePendingReactionsForTarget(db, {
        accountId,
        conversationId: conversation.id,
        targetProviderMessageId: providerMessageId,
      })
    } catch (err) {
      console.error('[webhook] pending reaction reconcile failed:', err)
    }
    return
  }

  // A parked reaction can arrive before its target message row exists;
  // reconcile it now that the message is stored.
  try {
    await reconcilePendingReactionsForTarget(db, {
      accountId,
      conversationId: conversation.id,
      targetProviderMessageId: providerMessageId,
      targetInternalId:
        (insertedRows[0] as { id?: string } | undefined)?.id ?? null,
    })
  } catch (err) {
    console.error('[webhook] pending reaction reconcile failed:', err)
  }

  let isFirstInboundMessage = false
  try {
    isFirstInboundMessage = await claimFirstInboundMessage(
      db,
      conversation,
      receivedAt
    )
  } catch (err) {
    console.error('[webhook] first-inbound claim failed:', err)
  }

  // Update conversation. The unread bump is done DB-side (migration 037's
  // bump_conversation_on_inbound) rather than as a read-modify-write of the
  // snapshot loaded above: two inbound messages for the same conversation
  // can process concurrently, and computing `snapshot + 1` in the app let
  // both reads see the same value and write the same increment, losing one
  // (issue #369). The RPC increments in a single UPDATE and refreshes the
  // last-message summary in the same statement.
  const { error: convError } = await db.rpc('bump_conversation_on_inbound', {
    p_conversation_id: conversation.id,
    p_last_message_text: contentText || `[${event.rawType}]`,
  })

  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  // A customer writing again re-opens the thread (issue #409). Kept as a
  // separate conditional statement rather than a `status` field on the
  // update above so the write can be gated on the row's CURRENT status in
  // SQL — see the helper for why that matters.
  try {
    await reopenClosedConversation(db, conversation)
  } catch (err) {
    console.error('[webhook] reopening closed conversation failed:', err)
  }

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(
    db,
    accountId,
    contactRecord.id,
    replyToBroadcastRecipientId
  )

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message: interactiveReplyId
      ? {
          kind: 'interactive_reply',
          reply_id: interactiveReplyId,
          reply_title: contentText ?? '',
          provider_message_id: providerMessageId,
        }
      : {
          kind: 'text',
          text: contentText ?? '',
          provider_message_id: providerMessageId,
        },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // events route's response.
  const inboundText = contentText ?? ''

  // An automation parked at a "wait for reply" Send Buttons / Send List
  // step takes this message as its reply — a tap or typed text — and
  // continues from the step after the send. Like a Flow consuming the
  // message, that suppresses the content-level triggers and AI reply
  // below so the customer doesn't get a second bot answering. Runs
  // BEFORE the trigger dispatch so the message that parks a run can
  // never also resume it. Flows still win: only checked if no flow
  // consumed the message. Never throws.
  const automationConsumed = flowConsumed
    ? false
    : await resumeAwaitingReply({
        accountId,
        contactId: contactRecord.id,
        context: {
          message_text: inboundText,
          conversation_id: conversation.id,
          interactive_reply_id: interactiveReplyId ?? undefined,
        },
      })
  const contentConsumed = flowConsumed || automationConsumed

  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  // Content-level triggers are suppressed when a flow or a waiting
  // automation consumed the message — see the comment blocks above.
  if (!contentConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  // new_contact_created fires only when the pipeline just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (thread.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  // Awaited — not fire-and-forget. We're inside the route's `after()`
  // block, which only keeps the function alive for promises it can see, so
  // a detached dispatch can be frozen part-way through: the log row is
  // inserted, then the steps never run. That is issue #301's failure mode
  // recurring one level down, and it's what issue #409 reported as runs
  // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
  // and never throws; the `.catch` is belt-and-braces so one trigger
  // type's failure can't skip the rest of the loop.
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // AI auto-reply. Runs only for plain-text inbound the deterministic
  // flow runner did NOT consume (flows win over the LLM), and only when
  // the account has enabled it. Awaited inside `after()` (same reason as
  // the webhook dispatch below); `dispatchInboundToAiReply` owns its
  // eligibility gates + try/catch and never throws.
  if (!contentConsumed && !interactiveReplyId && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      // Lets the bot show "typing…" (and mark the message read) while
      // the reply is generated.
      inboundMessageId: providerMessageId,
    })
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(db, accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: providerMessageId,
    content_type: contentType,
    text: contentText,
  })
}

/**
 * Flip the contact's most recent broadcast recipient row to `replied`
 * when it was sent within the reply window and isn't already replied.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  quotedRecipientId: string | null = null
) {
  try {
    if (quotedRecipientId) {
      // Explicit quote: attribute the reply to the broadcast recipient the
      // quoted message row belongs to (migration 095) instead of guessing.
      const quoted = await flagBroadcastReplyForRecipient(
        db,
        accountId,
        quotedRecipientId
      );
      if (quoted.matched) return;
    }
    await flagBroadcastReply(db, accountId, contactId)
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a provider-side message_id into the matching internal message
 * row, scoped to one conversation. Returns null when we never received
 * the parent (e.g. a swipe-reply to a message older than this CRM
 * install). The row's `broadcast_recipient_id` lets an explicit quote of
 * a broadcast message attribute the reply to that recipient.
 */
async function lookupReplyTarget(
  db: SupabaseClient,
  providerId: string,
  conversationId: string
): Promise<{ id: string; broadcastRecipientId: string | null } | null> {
  // Matches on `message_id` first, then on the Baileys key column
  // (`whatsapp_message_key->>id`) so quote/reaction targets resolve for
  // stored messages.
  const row = await lookupMessageByProviderId(db, {
    conversationId,
    providerMessageId: providerId,
  })
  if (!row) return null
  return {
    id: row.id,
    broadcastRecipientId:
      typeof row.broadcast_recipient_id === 'string' && row.broadcast_recipient_id
        ? row.broadcast_recipient_id
        : null,
  }
}

/**
 * Fields worth writing back onto a contact we just matched, given what
 * this delivery told us. Returns null when nothing changed, so the
 * common case costs no UPDATE.
 *
 * Identity columns are only ever filled when blank: an existing value
 * is a reliable identifier owned by this contact, and a differing value
 * from a merged or secondary delivery is kept as an alias in
 * `contact_identities` rather than clobbering the primary column.
 */
function contactIdentityPatch(
  existing: ContactRow,
  identity: WaIdentity
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {}

  // Only ever from a label WhatsApp actually supplied. `identityDisplayName`
  // falls back to the phone number / BSUID, which is the right choice
  // for a brand-new row but would clobber an agent's hand-edited name
  // on every inbound message from a contact with no WhatsApp profile
  // name.
  const name = identity.name || identity.waUsername
  if (name && name !== existing.name && isPlaceholderContactName(existing)) {
    patch.name = name
  }

  if (identity.waUserId && !String(existing.wa_user_id ?? '').trim()) {
    patch.wa_user_id = identity.waUserId
  }
  if (
    identity.waParentUserId &&
    !String(existing.wa_parent_user_id ?? '').trim()
  ) {
    patch.wa_parent_user_id = identity.waParentUserId
  }
  if (identity.waUsername && identity.waUsername !== existing.wa_username) {
    patch.wa_username = identity.waUsername
  }
  // Only ever fills a blank. An existing number is left alone — the
  // send path's variant retry already owns correcting it, and provider
  // formatting differences are not a reason to rewrite it.
  if (identity.phone && !normalizePhone(existing.phone ?? '')) {
    patch.phone = identity.phone
  }

  // WhatsApp Web JID/LID (migration 081). Only set by Baileys identities
  // (`identity.jid` / `identity.lid`). A delivery backfills whichever
  // address was missing.
  if (identity.jid && !String(existing.wa_jid ?? '').trim()) {
    patch.wa_jid = identity.jid
  }
  if (identity.lid && !String(existing.wa_lid ?? '').trim()) {
    patch.wa_lid = identity.lid
  }

  return Object.keys(patch).length > 0 ? patch : null
}

async function applyIdentityBackfill(
  db: SupabaseClient,
  accountId: string,
  existingContact: ContactRow,
  identity: WaIdentity,
  deliveryIdentities: ReturnType<typeof identitiesFromWaIdentity>
): Promise<ContactRow> {
  let contact = existingContact
  const patch = contactIdentityPatch(contact, identity)
  if (patch) {
    const { data: updated, error: updateError } = await db
      .from('contacts')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', contact.id)
      .select()
      .maybeSingle()

    if (updateError) {
      // A backfill can lose a race with a concurrent delivery that
      // already claimed the identifier for another row. Not fatal — the
      // message still belongs to the contact we matched.
      console.error(
        '[webhook] contact identity backfill failed:',
        updateError.message
      )
    } else if (updated) {
      contact = updated
    }
  }

  // Register every alias this delivery and the contact row know about
  // (best effort; the DB trigger also syncs the contact's own columns).
  await registerContactIdentities(db, accountId, contact.id, [
    ...deliveryIdentities,
    ...identitiesFromContact(contact),
  ])
  return contact
}

async function findOrCreateContact(
  db: SupabaseClient,
  accountId: string,
  configOwnerUserId: string,
  rawIdentity: WaIdentity
): Promise<ContactOutcome | null> {
  // Fill in the other side of a known LID ↔ PN pairing before matching,
  // so a LID-only Baileys delivery can still find the existing contact
  // that owns the same phone number.
  const identity = await enrichIdentityWithLidMapping(db, accountId, rawIdentity)
  const deliveryIdentities = identitiesFromWaIdentity(identity)

  // Persist a newly learned LID ↔ PN pairing for future deliveries.
  if (identity.lid && (identity.jid || identity.phone)) {
    await recordLidMappingFromIdentity(db, accountId, identity)
  }

  // Gather every contact that matches any identifier on this delivery
  // (alias table first, then the legacy columns). Two matches mean one
  // delivery tied two rows to the same person (e.g. a phone contact and a
  // LID contact) — merge them without losing history.
  const matches = await findMatchingContacts(db, accountId, deliveryIdentities)

  if (matches.length > 0) {
    let existingContact: ContactRow
    if (matches.length > 1) {
      const merged = await mergeMatchedContacts(db, accountId, matches)
      existingContact = merged.survivor
    } else {
      existingContact = matches[0]
    }
    const contact = await applyIdentityBackfill(
      db,
      accountId,
      existingContact,
      identity,
      deliveryIdentities
    )
    return { contact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  //
  // `phone` stays NOT NULL in the schema, so a BSUID-only sender is
  // stored with '' — which migration 022's partial unique index
  // tolerates, and migration 040's BSUID index is what keeps them
  // unique instead.
  const { data: newContact, error: createError } = await db
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone: identity.phone,
      name: identityDisplayName(identity),
      wa_user_id: identity.waUserId,
      wa_parent_user_id: identity.waParentUserId,
      wa_username: identity.waUsername,
      ...(identity.jid ? { wa_jid: identity.jid } : {}),
      ...(identity.lid ? { wa_lid: identity.lid } : {}),
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and a unique
    // index (022's phone, 040's BSUID, 081's JID/LID) rejected the
    // duplicate. Re-resolve the existing row(s) instead of dropping the
    // message.
    if (isUniqueViolation(createError)) {
      const racedMatches = await findMatchingContacts(
        db,
        accountId,
        deliveryIdentities
      )
      if (racedMatches.length > 0) {
        let raced: ContactRow
        if (racedMatches.length > 1) {
          const merged = await mergeMatchedContacts(db, accountId, racedMatches)
          raced = merged.survivor
        } else {
          raced = racedMatches[0]
        }
        const contact = await applyIdentityBackfill(
          db,
          accountId,
          raced,
          identity,
          deliveryIdentities
        )
        return { contact, wasCreated: false }
      }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  await registerContactIdentities(db, accountId, newContact.id, [
    ...deliveryIdentities,
    ...identitiesFromContact(newContact),
  ])
  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  db: SupabaseClient,
  accountId: string,
  configOwnerUserId: string,
  contactId: string
): Promise<ConversationOutcome | null> {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — a provider retry, or a batch
  // fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  const { data: existingRows, error: findError } = await db
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0] as ConversationRow, created: false }
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await db
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migration 036) rejected the duplicate. Re-resolve the winning
    // row instead of dropping the message — mirrors findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await db
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0] as ConversationRow, created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv as ConversationRow, created: true }
}
