/**
 * Customer reaction persistence and pending-reaction parking.
 *
 * WhatsApp reactions are per-(target message, actor) state stored in
 * `message_reactions` (never new `messages` rows). A reaction can arrive
 * before the target message is inserted (media download/DB write still
 * in flight, offline replay ordering, or a worker restart); instead of
 * dropping it we park it in `whatsapp_pending_reactions` (migration 085)
 * and reconcile it when the target message becomes available — inline
 * after the inbound message insert, and via the worker's periodic sweep.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import { lookupMessageByProviderId } from './message-keys'

export const PENDING_REACTION_TTL_MS = 7 * 24 * 60 * 60 * 1000

export interface PendingReactionRow {
  id: string
  account_id: string
  conversation_id: string
  contact_id: string
  chat_jid: string
  sender_jid: string | null
  target_message_id: string
  provider_message_id: string | null
  emoji: string
  created_at: string
  expires_at: string
}

export async function applyCustomerReaction(
  db: SupabaseClient,
  args: {
    targetMessageId: string
    emoji: string
    conversationId: string
    contactId: string
  }
): Promise<boolean> {
  if (!args.targetMessageId) return false

  if (!args.emoji) {
    const { error: delError } = await db
      .from('message_reactions')
      .delete()
      .eq('message_id', args.targetMessageId)
      .eq('actor_type', 'customer')
      .eq('actor_id', args.contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
      return false
    }
    return true
  }

  const { error: upsertError } = await db
    .from('message_reactions')
    .upsert(
      {
        message_id: args.targetMessageId,
        conversation_id: args.conversationId,
        actor_type: 'customer',
        actor_id: args.contactId,
        emoji: args.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
    return false
  }
  return true
}

export async function lookupReactionTargetInternalId(
  db: SupabaseClient,
  providerMessageId: string,
  conversationId: string
): Promise<string | null> {
  const row = await lookupMessageByProviderId(db, {
    conversationId,
    providerMessageId,
  })
  return row?.id ?? null
}

export async function parkPendingReaction(
  db: SupabaseClient,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    chatJid: string
    senderJid?: string | null
    targetProviderMessageId: string
    providerMessageId?: string | null
    emoji: string
    identity?: unknown
    timestamp?: number
    now?: number
  }
): Promise<boolean> {
  const timestamp = args.now ?? Date.now()
  const { error } = await db.from('whatsapp_pending_reactions').upsert(
    {
      account_id: args.accountId,
      conversation_id: args.conversationId,
      contact_id: args.contactId,
      chat_jid: args.chatJid,
      sender_jid: args.senderJid ?? null,
      target_message_id: args.targetProviderMessageId,
      provider_message_id: args.providerMessageId ?? null,
      emoji: args.emoji,
      payload: {
        emoji: args.emoji,
        providerMessageId: args.providerMessageId ?? null,
        identity: args.identity ?? null,
        timestamp: args.timestamp ?? null,
      },
      created_at: new Date(timestamp).toISOString(),
      expires_at: new Date(timestamp + PENDING_REACTION_TTL_MS).toISOString(),
    },
    {
      onConflict: 'account_id,conversation_id,target_message_id,contact_id',
    }
  )
  if (error) {
    console.error('[webhook] parking pending reaction failed:', error.message)
    return false
  }
  return true
}

/**
 * Apply any parked reactions for a message that just became available.
 * Rows whose target still cannot be resolved are left in place for the
 * periodic sweep (or expiry cleanup).
 */
export async function reconcilePendingReactionsForTarget(
  db: SupabaseClient,
  args: {
    accountId: string
    conversationId: string
    targetProviderMessageId: string
    targetInternalId?: string | null
  }
): Promise<number> {
  if (!args.targetProviderMessageId) return 0
  let targetInternalId = args.targetInternalId ?? null
  if (targetInternalId === null) {
    targetInternalId = await lookupReactionTargetInternalId(
      db,
      args.targetProviderMessageId,
      args.conversationId
    )
  }
  if (!targetInternalId) return 0

  let pending: PendingReactionRow[] = []
  try {
    const { data, error } = await db
      .from('whatsapp_pending_reactions')
      .select(
        'id, account_id, conversation_id, contact_id, chat_jid, sender_jid, target_message_id, provider_message_id, emoji, created_at, expires_at'
      )
      .eq('account_id', args.accountId)
      .eq('conversation_id', args.conversationId)
      .eq('target_message_id', args.targetProviderMessageId)
    if (error) {
      console.error(
        '[webhook] pending reaction lookup failed:',
        error.message
      )
      return 0
    }
    pending = (data ?? []) as PendingReactionRow[]
  } catch (err) {
    console.error('[webhook] pending reaction lookup threw:', err)
    return 0
  }
  if (pending.length === 0) return 0

  let reconciled = 0
  for (const row of pending) {
    const ok = await applyCustomerReaction(db, {
      targetMessageId: targetInternalId,
      emoji: row.emoji ?? '',
      conversationId: row.conversation_id,
      contactId: row.contact_id,
    })
    if (!ok) continue
    const { error: deleteError } = await db
      .from('whatsapp_pending_reactions')
      .delete()
      .eq('id', row.id)
    if (deleteError) {
      console.error(
        '[webhook] deleting reconciled pending reaction failed:',
        deleteError.message
      )
      continue
    }
    reconciled += 1
  }
  return reconciled
}

export interface PendingReactionSweepResult {
  reconciled: number
  expired: number
  remaining: number
}

/**
 * Periodic worker sweep: expire unresolved reactions past their TTL and
 * reconcile any parked reaction whose target message now exists.
 */
export async function sweepPendingReactions(
  db: SupabaseClient,
  options: { now?: () => number; limit?: number } = {}
): Promise<PendingReactionSweepResult> {
  const nowMs = options.now?.() ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 100), 500))

  let expired = 0
  try {
    const { data: expiredRows, error: expiredError } = await db
      .from('whatsapp_pending_reactions')
      .select('id')
      .lte('expires_at', nowIso)
    if (expiredError) {
      console.error(
        '[pending-reactions] expiry lookup failed:',
        expiredError.message
      )
    } else {
      expired = (expiredRows ?? []).length
      if (expired > 0) {
        const { error: deleteError } = await db
          .from('whatsapp_pending_reactions')
          .delete()
          .lte('expires_at', nowIso)
        if (deleteError) {
          console.error(
            '[pending-reactions] expiry cleanup failed:',
            deleteError.message
          )
        }
      }
    }
  } catch (err) {
    console.error('[pending-reactions] expiry cleanup threw:', err)
  }

  let rows: PendingReactionRow[] = []
  try {
    const { data, error } = await db
      .from('whatsapp_pending_reactions')
      .select(
        'id, account_id, conversation_id, contact_id, chat_jid, sender_jid, target_message_id, provider_message_id, emoji, created_at, expires_at'
      )
      .order('created_at', { ascending: true })
      .limit(limit)
    if (error) {
      console.error('[pending-reactions] sweep lookup failed:', error.message)
      return { reconciled: 0, expired, remaining: 0 }
    }
    rows = (data ?? []) as PendingReactionRow[]
  } catch (err) {
    console.error('[pending-reactions] sweep lookup threw:', err)
    return { reconciled: 0, expired, remaining: 0 }
  }

  let reconciled = 0
  for (const row of rows) {
    const targetInternalId = await lookupReactionTargetInternalId(
      db,
      row.target_message_id,
      row.conversation_id
    )
    if (!targetInternalId) continue
    const ok = await applyCustomerReaction(db, {
      targetMessageId: targetInternalId,
      emoji: row.emoji ?? '',
      conversationId: row.conversation_id,
      contactId: row.contact_id,
    })
    if (!ok) continue
    const { error: deleteError } = await db
      .from('whatsapp_pending_reactions')
      .delete()
      .eq('id', row.id)
    if (deleteError) {
      console.error(
        '[pending-reactions] deleting reconciled row failed:',
        deleteError.message
      )
      continue
    }
    reconciled += 1
  }

  return { reconciled, expired, remaining: rows.length - reconciled }
}
