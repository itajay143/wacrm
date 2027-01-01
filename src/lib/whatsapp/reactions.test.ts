import { describe, expect, it, vi } from 'vitest'

import { createFakeSupabase } from '../../../worker/test-helpers'
import {
  PENDING_REACTION_TTL_MS,
  applyCustomerReaction,
  parkPendingReaction,
  reconcilePendingReactionsForTarget,
  sweepPendingReactions,
} from './reactions'

const ACCOUNT = 'acc-1'
const CONVERSATION = 'conv-1'
const CONTACT = 'contact-1'

function setup(
  tables: Record<string, Record<string, unknown>[]> = {}
) {
  const db = createFakeSupabase({
    tables: {
      messages: [],
      message_reactions: [],
      whatsapp_pending_reactions: [],
      ...tables,
    },
  })
  return db
}

describe('applyCustomerReaction', () => {
  it('upserts a customer reaction on the target message', async () => {
    const db = setup()
    const ok = await applyCustomerReaction(db.client, {
      targetMessageId: 'msg-1',
      emoji: '👍',
      conversationId: CONVERSATION,
      contactId: CONTACT,
    })
    expect(ok).toBe(true)
    expect(db.tables.message_reactions).toEqual([
      {
        message_id: 'msg-1',
        conversation_id: CONVERSATION,
        actor_type: 'customer',
        actor_id: CONTACT,
        emoji: '👍',
      },
    ])
  })

  it('deletes the reaction when the emoji is empty (removal)', async () => {
    const db = setup({
      message_reactions: [
        {
          message_id: 'msg-1',
          conversation_id: CONVERSATION,
          actor_type: 'customer',
          actor_id: CONTACT,
          emoji: '👍',
        },
      ],
    })
    const ok = await applyCustomerReaction(db.client, {
      targetMessageId: 'msg-1',
      emoji: '',
      conversationId: CONVERSATION,
      contactId: CONTACT,
    })
    expect(ok).toBe(true)
    expect(db.tables.message_reactions).toEqual([])
  })

  it('returns false when the target id is empty', async () => {
    const db = setup()
    expect(
      await applyCustomerReaction(db.client, {
        targetMessageId: '',
        emoji: '👍',
        conversationId: CONVERSATION,
        contactId: CONTACT,
      })
    ).toBe(false)
  })
})

describe('parkPendingReaction', () => {
  it('stores a pending reaction with a TTL and dedupes by actor/target', async () => {
    const db = setup()
    const now = 1_700_000_000_000
    await parkPendingReaction(db.client, {
      accountId: ACCOUNT,
      conversationId: CONVERSATION,
      contactId: CONTACT,
      chatJid: '15551230000@s.whatsapp.net',
      senderJid: '15551230000@s.whatsapp.net',
      targetProviderMessageId: 'TARGET-1',
      providerMessageId: 'REACT-1',
      emoji: '👍',
      identity: { phone: '15551230000' },
      timestamp: 1_700_000_000,
      now,
    })
    expect(db.tables.whatsapp_pending_reactions).toHaveLength(1)
    const row = db.tables.whatsapp_pending_reactions[0]
    expect(row).toMatchObject({
      account_id: ACCOUNT,
      conversation_id: CONVERSATION,
      contact_id: CONTACT,
      chat_jid: '15551230000@s.whatsapp.net',
      sender_jid: '15551230000@s.whatsapp.net',
      target_message_id: 'TARGET-1',
      provider_message_id: 'REACT-1',
      emoji: '👍',
    })
    expect(Date.parse(String(row.expires_at))).toBe(now + PENDING_REACTION_TTL_MS)

    // A newer reaction from the same actor/target replaces the parked state.
    await parkPendingReaction(db.client, {
      accountId: ACCOUNT,
      conversationId: CONVERSATION,
      contactId: CONTACT,
      chatJid: '15551230000@s.whatsapp.net',
      targetProviderMessageId: 'TARGET-1',
      providerMessageId: 'REACT-2',
      emoji: '❤️',
      now: now + 1000,
    })
    expect(db.tables.whatsapp_pending_reactions).toHaveLength(1)
    expect(db.tables.whatsapp_pending_reactions[0].emoji).toBe('❤️')
    expect(db.tables.whatsapp_pending_reactions[0].provider_message_id).toBe('REACT-2')
  })
})

describe('reconcilePendingReactionsForTarget', () => {
  it('applies parked reactions once the target exists and removes the pending row', async () => {
    const db = setup({
      messages: [{ id: 'msg-uuid', message_id: 'TARGET-1', conversation_id: CONVERSATION }],
      whatsapp_pending_reactions: [
        {
          id: 'pending-1',
          account_id: ACCOUNT,
          conversation_id: CONVERSATION,
          contact_id: CONTACT,
          chat_jid: '15551230000@s.whatsapp.net',
          target_message_id: 'TARGET-1',
          emoji: '👍',
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2099-01-01T00:00:00.000Z',
        },
      ],
    })
    const reconciled = await reconcilePendingReactionsForTarget(db.client, {
      accountId: ACCOUNT,
      conversationId: CONVERSATION,
      targetProviderMessageId: 'TARGET-1',
    })
    expect(reconciled).toBe(1)
    expect(db.tables.message_reactions).toHaveLength(1)
    expect(db.tables.message_reactions[0]).toMatchObject({
      message_id: 'msg-uuid',
      conversation_id: CONVERSATION,
      actor_type: 'customer',
      actor_id: CONTACT,
      emoji: '👍',
    })
    expect(db.tables.whatsapp_pending_reactions).toEqual([])

    // A second reconcile is a no-op (no duplicate reaction).
    const again = await reconcilePendingReactionsForTarget(db.client, {
      accountId: ACCOUNT,
      conversationId: CONVERSATION,
      targetProviderMessageId: 'TARGET-1',
      targetInternalId: 'msg-uuid',
    })
    expect(again).toBe(0)
    expect(db.tables.message_reactions).toHaveLength(1)
  })

  it('leaves pending rows alone when the target still cannot be resolved', async () => {
    const db = setup({
      whatsapp_pending_reactions: [
        {
          id: 'pending-1',
          account_id: ACCOUNT,
          conversation_id: CONVERSATION,
          contact_id: CONTACT,
          target_message_id: 'MISSING',
          emoji: '👍',
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2099-01-01T00:00:00.000Z',
        },
      ],
    })
    const reconciled = await reconcilePendingReactionsForTarget(db.client, {
      accountId: ACCOUNT,
      conversationId: CONVERSATION,
      targetProviderMessageId: 'MISSING',
    })
    expect(reconciled).toBe(0)
    expect(db.tables.whatsapp_pending_reactions).toHaveLength(1)
    expect(db.tables.message_reactions).toHaveLength(0)
  })

  it('applies a parked removal as a delete', async () => {
    const db = setup({
      messages: [{ id: 'msg-uuid', message_id: 'TARGET-1', conversation_id: CONVERSATION }],
      message_reactions: [
        {
          message_id: 'msg-uuid',
          conversation_id: CONVERSATION,
          actor_type: 'customer',
          actor_id: CONTACT,
          emoji: '👍',
        },
      ],
      whatsapp_pending_reactions: [
        {
          id: 'pending-1',
          account_id: ACCOUNT,
          conversation_id: CONVERSATION,
          contact_id: CONTACT,
          target_message_id: 'TARGET-1',
          emoji: '',
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2099-01-01T00:00:00.000Z',
        },
      ],
    })
    expect(
      await reconcilePendingReactionsForTarget(db.client, {
        accountId: ACCOUNT,
        conversationId: CONVERSATION,
        targetProviderMessageId: 'TARGET-1',
      })
    ).toBe(1)
    expect(db.tables.message_reactions).toEqual([])
    expect(db.tables.whatsapp_pending_reactions).toEqual([])
  })
})

describe('sweepPendingReactions', () => {
  it('expires stale rows and reconciles rows whose target now exists', async () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z')
    const db = setup({
      messages: [{ id: 'msg-uuid', message_id: 'TARGET-1', conversation_id: CONVERSATION }],
      whatsapp_pending_reactions: [
        {
          id: 'expired',
          account_id: ACCOUNT,
          conversation_id: CONVERSATION,
          contact_id: 'contact-old',
          target_message_id: 'OLD-TARGET',
          emoji: '👍',
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2026-02-01T00:00:00.000Z',
        },
        {
          id: 'ready',
          account_id: ACCOUNT,
          conversation_id: CONVERSATION,
          contact_id: CONTACT,
          target_message_id: 'TARGET-1',
          emoji: '❤️',
          created_at: '2026-05-01T00:00:00.000Z',
          expires_at: '2026-06-10T00:00:00.000Z',
        },
        {
          id: 'waiting',
          account_id: ACCOUNT,
          conversation_id: CONVERSATION,
          contact_id: CONTACT,
          target_message_id: 'FUTURE-TARGET',
          emoji: '😂',
          created_at: '2026-05-02T00:00:00.000Z',
          expires_at: '2026-06-10T00:00:00.000Z',
        },
      ],
    })
    const result = await sweepPendingReactions(db.client, {
      now: () => now,
      limit: 50,
    })
    expect(result).toEqual({ reconciled: 1, expired: 1, remaining: 1 })
    expect(db.tables.message_reactions).toHaveLength(1)
    expect(db.tables.message_reactions[0]).toMatchObject({
      message_id: 'msg-uuid',
      actor_id: CONTACT,
      emoji: '❤️',
    })
    expect(db.tables.whatsapp_pending_reactions.map((row) => row.id)).toEqual([
      'waiting',
    ])
  })

  it('returns zero counts when there is nothing to do', async () => {
    const db = setup()
    const result = await sweepPendingReactions(db.client)
    expect(result).toEqual({ reconciled: 0, expired: 0, remaining: 0 })
  })

  it('logs and continues when a lookup fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const db = createFakeSupabase({
        tables: { whatsapp_pending_reactions: [] },
      })
      const result = await sweepPendingReactions(db.client)
      expect(result.reconciled).toBe(0)
    } finally {
      error.mockRestore()
    }
  })
})
