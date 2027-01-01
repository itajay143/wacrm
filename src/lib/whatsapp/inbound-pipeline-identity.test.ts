import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({
  dispatchInboundToFlows: vi.fn(),
  resumeAwaitingReply: vi.fn(),
  runAutomationsForTrigger: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  applyMessageStatus: vi.fn(),
  applyBroadcastRecipientStatus: vi.fn(),
  flagBroadcastReply: vi.fn(),
  findExistingContact: vi.fn(),
  state: {
    contacts: [] as Record<string, unknown>[],
    contactUpdates: [] as Record<string, unknown>[],
    contactInserts: [] as Record<string, unknown>[],
    messages: [] as Record<string, unknown>[],
    messageUpserts: [] as { row: Record<string, unknown>; options: unknown }[],
    reactionUpserts: [] as { row: Record<string, unknown>; options: unknown }[],
    reactionDeletes: [] as string[],
    rpcs: [] as { name: string; args: Record<string, unknown> }[],
    messageLookups: [] as [string, unknown][],
  },
}))

vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
  resumeAwaitingReply: h.resumeAwaitingReply,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: h.findExistingContact,
  isUniqueViolation: () => false,
}))
vi.mock('./message-status-sync', () => ({
  applyMessageStatus: h.applyMessageStatus,
}))
vi.mock('./broadcast-recipient-webhook', () => ({
  applyBroadcastRecipientStatus: h.applyBroadcastRecipientStatus,
  flagBroadcastReply: h.flagBroadcastReply,
}))

import { processInboundEvent } from './inbound-pipeline'
import { normalizeBaileysMessage, normalizeBaileysReaction } from './baileys-events'
import type { NormalizedInboundMessageEvent } from './events'

const PN = '15551230000@s.whatsapp.net'
const LID = '123456789012345@lid'

const ctx = {
  accountId: 'acc-1',
  configOwnerUserId: 'user-1',
  now: () => 1700000000000,
}

function matchFilters(row: Record<string, unknown>, filters: [string, unknown][]) {
  return filters.every(([col, val]) => row[col] === val)
}

function makeDb(): SupabaseClient {
  return {
    from(table: string) {
      switch (table) {
        case 'contacts':
          return {
            select: () => {
              const filters: [string, unknown][] = []
              const builder = {
                eq: (col: string, val: unknown) => {
                  filters.push([col, val])
                  return builder
                },
                maybeSingle: async () => ({
                  data: h.state.contacts.find((row) => matchFilters(row, filters)) ?? null,
                  error: null,
                }),
              }
              return builder
            },
            update: (patch: Record<string, unknown>) => {
              h.state.contactUpdates.push(patch)
              return {
                eq: (_col: string, id: unknown) => ({
                  select: () => ({
                    maybeSingle: async () => {
                      const row = h.state.contacts.find((c) => c.id === id)
                      if (!row) return { data: null, error: null }
                      Object.assign(row, patch)
                      return { data: { ...row }, error: null }
                    },
                  }),
                }),
              }
            },
            insert: (row: Record<string, unknown>) => {
              h.state.contactInserts.push(row)
              return {
                select: () => ({
                  single: async () => ({
                    data: { id: 'contact-new', ...row },
                    error: null,
                  }),
                }),
              }
            },
          }
        case 'conversations':
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: async () => ({
                      data: [
                        {
                          id: 'conv-1',
                          status: 'open',
                          first_inbound_at: '2026-01-01T00:00:00.000Z',
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
            update: () => {
              const chain = {
                eq: () => chain,
                is: () => ({
                  select: async () => ({ data: [], error: null }),
                }),
                then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }),
              }
              return chain
            },
          }
        case 'messages':
          return {
            select: () => {
              const filters: [string, unknown][] = []
              const builder = {
                eq: (col: string, val: unknown) => {
                  filters.push([col, val])
                  if (col === 'message_id' || col === 'whatsapp_message_key->>id') {
                    h.state.messageLookups.push([col, val])
                  }
                  return builder
                },
                contains: (col: string, val: unknown) => {
                  filters.push([col, val])
                  return builder
                },
                maybeSingle: async () => {
                  const match = h.state.messages.find((row) => {
                    return filters.every(([col, val]) => {
                      if (col === 'whatsapp_message_key->>id') {
                        const key = row.whatsapp_message_key as { id?: string } | null
                        return key?.id === val
                      }
                      if (col === 'whatsapp_message_parts') {
                        const parts = row.whatsapp_message_parts as
                          | Array<{ providerMessageId?: string }>
                          | undefined
                        const wanted = Array.isArray(val)
                          ? (val as Array<{ providerMessageId?: string }>)
                          : []
                        return wanted.every((needle) =>
                          parts?.some(
                            (part) =>
                              part.providerMessageId === needle.providerMessageId
                          )
                        )
                      }
                      return row[col] === val
                    })
                  })
                  return { data: match ?? null, error: null }
                },
              }
              return builder
            },
            upsert: (row: Record<string, unknown>, options: unknown) => {
              h.state.messageUpserts.push({ row, options })
              return {
                select: async () => ({ data: [{ id: 'msg-in' }], error: null }),
              }
            },
          }
        case 'message_reactions':
          return {
            delete: () => {
              const filters: string[] = []
              const chain = {
                eq: (_column: string, value: string) => {
                  filters.push(value)
                  return chain
                },
                then: (resolve: (r: { error: null }) => unknown) => {
                  h.state.reactionDeletes.push(filters.join('|'))
                  return resolve({ error: null })
                },
              }
              return chain
            },
            upsert: async (row: Record<string, unknown>, options: unknown) => {
              h.state.reactionUpserts.push({ row, options })
              return { error: null }
            },
          }
        case 'whatsapp_pending_reactions':
          return {
            select: () => {
              const chain = {
                eq: () => chain,
                then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
                  resolve({ data: [], error: null }),
              }
              return chain
            },
            upsert: async () => ({ error: null }),
            delete: () => {
              const chain = {
                eq: () => chain,
                then: (resolve: (r: { error: null }) => unknown) =>
                  resolve({ error: null }),
              }
              return chain
            },
          }
        default:
          throw new Error(`unexpected table: ${table}`)
      }
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      h.state.rpcs.push({ name, args })
      return { data: null, error: null }
    },
  } as unknown as SupabaseClient
}

beforeEach(() => {
  vi.clearAllMocks()
  h.state.contacts = []
  h.state.contactUpdates = []
  h.state.contactInserts = []
  h.state.messages = []
  h.state.messageUpserts = []
  h.state.reactionUpserts = []
  h.state.reactionDeletes = []
  h.state.rpcs = []
  h.state.messageLookups = []
  h.findExistingContact.mockResolvedValue(null)
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.resumeAwaitingReply.mockResolvedValue(false)
  h.runAutomationsForTrigger.mockResolvedValue(undefined)
  h.dispatchInboundToAiReply.mockResolvedValue(undefined)
  h.dispatchWebhookEvent.mockResolvedValue(undefined)
  h.applyMessageStatus.mockResolvedValue([])
  h.applyBroadcastRecipientStatus.mockResolvedValue('skipped')
  h.flagBroadcastReply.mockResolvedValue('skipped')
})

describe('inbound pipeline — Baileys JID/LID identity', () => {
  it('creates a LID-only contact with wa_lid and no phone', async () => {
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: LID, id: '3EB0LID1', fromMe: false },
        message: { conversation: 'hi from a LID' },
        pushName: 'Lid Person',
        messageTimestamp: 1700000000,
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.contactInserts).toHaveLength(1)
    expect(h.state.contactInserts[0]).toMatchObject({
      account_id: 'acc-1',
      user_id: 'user-1',
      phone: '',
      name: 'Lid Person',
      wa_lid: LID,
    })
    expect(h.state.contactInserts[0]).not.toHaveProperty('wa_jid')
    expect(h.state.messageUpserts).toHaveLength(1)
    expect(h.state.messageUpserts[0].row).toMatchObject({
      conversation_id: 'conv-1',
      message_id: '3EB0LID1',
      provider: 'baileys',
      whatsapp_message_key: { remoteJid: LID, id: '3EB0LID1', fromMe: false },
    })
  })

  it('never stores a raw LID as the contact name when no profile name is known', async () => {
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: LID, id: '3EB0LID3', fromMe: false },
        message: { conversation: 'anonymous' },
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.contactInserts).toHaveLength(1)
    expect(h.state.contactInserts[0]).toMatchObject({
      phone: '',
      name: '',
      wa_lid: LID,
    })
    expect(JSON.stringify(h.state.contactInserts[0])).not.toContain(`"name":"${LID}"`)
  })

  it('replaces a legacy raw-LID placeholder name once a push name arrives', async () => {
    h.state.contacts = [
      { id: 'contact-lid', account_id: 'acc-1', phone: '', wa_lid: LID, name: LID },
    ]
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: LID, id: '3EB0LID4', fromMe: false },
        message: { conversation: 'hi' },
        pushName: 'Ada',
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.contactUpdates[0]).toMatchObject({ name: 'Ada' })
  })

  it('finds an existing LID contact and backfills phone + wa_jid from the PN alt', async () => {
    h.state.contacts = [
      { id: 'contact-lid', account_id: 'acc-1', phone: '', wa_lid: LID, name: 'Lid Person' },
    ]
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: LID, id: '3EB0LID2', fromMe: false, remoteJidAlt: PN },
        message: { conversation: 'now with a phone' },
        pushName: 'Lid Person',
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.contactInserts).toHaveLength(0)
    expect(h.state.contactUpdates).toHaveLength(1)
    expect(h.state.contactUpdates[0]).toMatchObject({
      phone: '15551230000',
      wa_jid: PN,
    })
    expect(h.state.messageUpserts[0].row).toMatchObject({ conversation_id: 'conv-1' })
  })

  it('finds an existing contact by wa_jid and backfills the LID from remoteJidAlt', async () => {
    h.state.contacts = [
      {
        id: 'contact-pn',
        account_id: 'acc-1',
        phone: '15551230000',
        wa_jid: PN,
        wa_lid: null,
        name: 'Ada',
      },
    ]
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: PN, id: '3EB0PN1', fromMe: false, remoteJidAlt: LID },
        message: { conversation: 'hello' },
        pushName: 'Ada',
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.contactInserts).toHaveLength(0)
    expect(h.findExistingContact).not.toHaveBeenCalled()
    expect(h.state.contactUpdates).toHaveLength(1)
    expect(h.state.contactUpdates[0]).toMatchObject({ wa_lid: LID })
    expect(h.state.contactUpdates[0].wa_jid).toBeUndefined()
  })

  it('backfills wa_jid onto a Meta-era phone contact without rewriting its phone', async () => {
    h.state.contacts = [
      { id: 'contact-meta', account_id: 'acc-1', phone: '15551230000', name: 'Ada' },
    ]
    h.findExistingContact.mockResolvedValue(h.state.contacts[0])
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: PN, id: '3EB0META1', fromMe: false },
        message: { conversation: 'switched provider' },
        pushName: 'Ada',
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.contactInserts).toHaveLength(0)
    expect(h.state.contactUpdates[0]).toMatchObject({ wa_jid: PN })
    expect(h.state.contactUpdates[0].phone).toBeUndefined()
  })

  it('drops a delivery with no phone, BSUID, JID or LID', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const event = normalizeBaileysMessage(
        {
          key: { remoteJid: '120363000000000000@g.us', id: 'grp', fromMe: false },
          message: { conversation: 'group' },
        },
        ctx
      )
      expect(event).toBeNull()
      await processInboundEvent(makeDb(), {
        kind: 'message',
        provider: 'baileys',
        accountId: 'acc-1',
        configOwnerUserId: 'user-1',
        providerMessageId: '3EB0NONE',
        timestamp: 1700000000,
        rawType: 'text',
        contentType: 'text',
        identity: {
          phone: '',
          waUserId: null,
          waParentUserId: null,
          waUsername: null,
          name: '',
          jid: null,
          lid: null,
        },
        contentText: 'hello',
        mediaUrl: null,
        mediaType: null,
        interactiveReplyId: null,
        errorCode: null,
        errorTitle: null,
        errorDetails: null,
      })
      expect(h.state.contactInserts).toHaveLength(0)
      expect(h.state.messageUpserts).toHaveLength(0)
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('neither a phone number nor a BSUID'),
        '3EB0NONE'
      )
    } finally {
      error.mockRestore()
    }
  })
})

describe('inbound pipeline — message key lookup for reactions and quotes', () => {
  it('resolves a reaction target stored only in whatsapp_message_key', async () => {
    h.state.contacts = [
      { id: 'contact-1', account_id: 'acc-1', phone: '15551230000', wa_jid: PN, name: 'Ada' },
    ]
    h.state.messages = [
      {
        id: 'msg-target',
        conversation_id: 'conv-1',
        message_id: 'provider-id-differs',
        whatsapp_message_key: { remoteJid: PN, id: '3EB0TARGET', fromMe: false },
      },
    ]
    const event = normalizeBaileysReaction(
      {
        key: { remoteJid: PN, id: '3EB0TARGET', fromMe: false },
        reaction: {
          key: { remoteJid: PN, id: '3EB0REACT', fromMe: false },
          text: '👍',
          senderTimestampMs: 1700000000000,
        },
      },
      ctx
    )!

    await processInboundEvent(makeDb(), event)

    expect(h.state.messageLookups).toEqual([
      ['message_id', '3EB0TARGET'],
      ['whatsapp_message_key->>id', '3EB0TARGET'],
    ])
    expect(h.state.reactionUpserts).toEqual([
      {
        row: {
          message_id: 'msg-target',
          conversation_id: 'conv-1',
          actor_type: 'customer',
          actor_id: 'contact-1',
          emoji: '👍',
        },
        options: { onConflict: 'message_id,actor_type,actor_id' },
      },
    ])
  })

  it('removes a customer reaction by the same key lookup', async () => {
    h.state.contacts = [
      { id: 'contact-1', account_id: 'acc-1', phone: '15551230000', wa_jid: PN, name: 'Ada' },
    ]
    h.state.messages = [
      {
        id: 'msg-target',
        conversation_id: 'conv-1',
        message_id: 'provider-id-differs',
        whatsapp_message_key: { remoteJid: PN, id: '3EB0TARGET', fromMe: false },
      },
    ]
    const event = normalizeBaileysReaction(
      {
        key: { remoteJid: PN, id: '3EB0TARGET', fromMe: false },
        reaction: {
          key: { remoteJid: PN, id: '3EB0REACT2', fromMe: false },
          text: '',
        },
      },
      ctx
    )!
    await processInboundEvent(makeDb(), event)
    expect(h.state.reactionDeletes).toEqual(['msg-target|customer|contact-1'])
    expect(h.state.reactionUpserts).toHaveLength(0)
  })

  it('maps an inbound quote to reply_to_message_id via the key fallback', async () => {
    h.state.contacts = [
      { id: 'contact-1', account_id: 'acc-1', phone: '15551230000', wa_jid: PN, name: 'Ada' },
    ]
    h.state.messages = [
      {
        id: 'msg-quoted',
        conversation_id: 'conv-1',
        message_id: 'provider-id-differs',
        whatsapp_message_key: { remoteJid: PN, id: '3EB0QUOTED', fromMe: true },
      },
    ]
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: PN, id: '3EB0REPLY', fromMe: false },
        message: {
          extendedTextMessage: {
            text: 'This one',
            contextInfo: { stanzaId: '3EB0QUOTED', participant: PN },
          },
        },
        pushName: 'Ada',
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.messageLookups).toEqual([
      ['message_id', '3EB0QUOTED'],
      ['whatsapp_message_key->>id', '3EB0QUOTED'],
    ])
    expect(h.state.messageUpserts[0].row).toMatchObject({
      message_id: '3EB0REPLY',
      reply_to_message_id: 'msg-quoted',
    })
  })

  it('resolves a reaction on a later template part through whatsapp_message_parts', async () => {
    h.state.contacts = [
      { id: 'contact-1', account_id: 'acc-1', phone: '15551230000', wa_jid: PN, name: 'Ada' },
    ]
    h.state.messages = [
      {
        id: 'msg-template',
        conversation_id: 'conv-1',
        message_id: 'PART-1',
        whatsapp_message_parts: [
          { providerMessageId: 'PART-1', key: { remoteJid: PN, id: 'PART-1', fromMe: true } },
          { providerMessageId: 'PART-2', key: { remoteJid: PN, id: 'PART-2', fromMe: true } },
        ],
      },
    ]
    const event = normalizeBaileysReaction(
      {
        key: { remoteJid: PN, id: 'PART-2', fromMe: true },
        reaction: {
          key: { remoteJid: PN, id: '3EB0PARTREACT', fromMe: false },
          text: '🔥',
          senderTimestampMs: 1700000000000,
        },
      },
      ctx
    )!

    await processInboundEvent(makeDb(), event)

    expect(h.state.reactionUpserts[0].row).toMatchObject({
      message_id: 'msg-template',
      emoji: '🔥',
    })
  })

  it('maps a quote of a later template part to the persisted message row', async () => {
    h.state.contacts = [
      { id: 'contact-1', account_id: 'acc-1', phone: '15551230000', wa_jid: PN, name: 'Ada' },
    ]
    h.state.messages = [
      {
        id: 'msg-template',
        conversation_id: 'conv-1',
        message_id: 'PART-1',
        whatsapp_message_parts: [
          { providerMessageId: 'PART-1', key: { remoteJid: PN, id: 'PART-1', fromMe: true } },
          { providerMessageId: 'PART-2', key: { remoteJid: PN, id: 'PART-2', fromMe: true } },
        ],
      },
    ]
    const event = normalizeBaileysMessage(
      {
        key: { remoteJid: PN, id: '3EB0PARTREPLY', fromMe: false },
        message: {
          extendedTextMessage: {
            text: 'Got it',
            contextInfo: { stanzaId: 'PART-2', participant: PN },
          },
        },
        pushName: 'Ada',
      },
      ctx
    ) as NormalizedInboundMessageEvent

    await processInboundEvent(makeDb(), event)

    expect(h.state.messageUpserts[0].row).toMatchObject({
      message_id: '3EB0PARTREPLY',
      reply_to_message_id: 'msg-template',
    })
  })

  it('stores null reply_to_message_id when the quoted parent is unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      h.state.contacts = [
        { id: 'contact-1', account_id: 'acc-1', phone: '15551230000', wa_jid: PN, name: 'Ada' },
      ]
      const event = normalizeBaileysMessage(
        {
          key: { remoteJid: PN, id: '3EB0REPLY2', fromMe: false },
          message: {
            extendedTextMessage: {
              text: 'Who?',
              contextInfo: { stanzaId: '3EB0MISSING' },
            },
          },
          pushName: 'Ada',
        },
        ctx
      ) as NormalizedInboundMessageEvent
      await processInboundEvent(makeDb(), event)
      expect(h.state.messageUpserts[0].row.reply_to_message_id).toBeNull()
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('reply context parent not found'),
        '3EB0MISSING'
      )
    } finally {
      warn.mockRestore()
    }
  })
})
