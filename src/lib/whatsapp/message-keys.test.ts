import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  buildQuotedProviderKey,
  lookupMessageByProviderId,
  messagePartForProviderId,
  normalizeMessageParts,
  normalizeProviderMessageIds,
  normalizeProviderMessageKey,
  providerKeyFromContextInfo,
  storedInteractivePayload,
  storedMessagePartIds,
  storedMessageParts,
} from './message-keys'

describe('normalizeProviderMessageKey', () => {
  it('keeps a valid key and canonicalizes its JIDs', () => {
    expect(
      normalizeProviderMessageKey({
        remoteJid: '15551230000:12@c.us',
        id: '3EB0ABC',
        fromMe: false,
      })
    ).toEqual({ remoteJid: '15551230000@s.whatsapp.net', id: '3EB0ABC', fromMe: false })
  })

  it('keeps a normalized participant and treats non-true fromMe as false', () => {
    expect(
      normalizeProviderMessageKey({
        remoteJid: '120363@g.us',
        id: 'X',
        fromMe: 1,
        participant: '123456789012345:2@lid',
      })
    ).toEqual({
      remoteJid: '120363@g.us',
      id: 'X',
      fromMe: false,
      participant: '123456789012345@lid',
    })
  })

  it('rejects keys without id or remoteJid', () => {
    expect(normalizeProviderMessageKey({ remoteJid: 'a@s.whatsapp.net', id: '' })).toBeNull()
    expect(normalizeProviderMessageKey({ id: 'x' })).toBeNull()
    expect(normalizeProviderMessageKey(null)).toBeNull()
    expect(normalizeProviderMessageKey('string')).toBeNull()
  })
})

describe('providerKeyFromContextInfo', () => {
  it('maps stanzaId and participant into quote fields', () => {
    expect(
      providerKeyFromContextInfo(
        { stanzaId: '3EB0PARENT', participant: '15551230000:3@s.whatsapp.net' },
        '15551230000@s.whatsapp.net'
      )
    ).toEqual({
      replyToProviderMessageId: '3EB0PARENT',
      replyToParticipant: '15551230000@s.whatsapp.net',
      quotedKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: '3EB0PARENT',
        fromMe: false,
        participant: '15551230000@s.whatsapp.net',
      },
    })
  })

  it('returns nulls when there is no quote context', () => {
    expect(providerKeyFromContextInfo(undefined, '15551230000@s.whatsapp.net')).toEqual({
      replyToProviderMessageId: null,
      replyToParticipant: null,
      quotedKey: null,
    })
    expect(
      providerKeyFromContextInfo({ participant: '15551230000@s.whatsapp.net' }, 'x@s.whatsapp.net')
    ).toEqual({
      replyToProviderMessageId: null,
      replyToParticipant: '15551230000@s.whatsapp.net',
      quotedKey: null,
    })
  })

  it('omits quotedKey when the chat JID is unknown', () => {
    const res = providerKeyFromContextInfo({ stanzaId: 'ABC' }, null)
    expect(res.replyToProviderMessageId).toBe('ABC')
    expect(res.quotedKey).toBeNull()
  })
})

describe('buildQuotedProviderKey', () => {
  it('prefers the stored whatsapp_message_key', () => {
    expect(
      buildQuotedProviderKey(
        {
          message_id: '3EB0A',
          sender_type: 'agent',
          whatsapp_message_key: {
            remoteJid: '15551230000@s.whatsapp.net',
            id: '3EB0A',
            fromMe: true,
          },
        },
        '15559990000@s.whatsapp.net'
      )
    ).toEqual({
      remoteJid: '15551230000@s.whatsapp.net',
      id: '3EB0A',
      fromMe: true,
    })
  })

  it('synthesizes a key from message_id + chat JID and sender_type', () => {
    expect(
      buildQuotedProviderKey(
        { message_id: 'wamid.1', sender_type: 'agent' },
        '15551230000@s.whatsapp.net'
      )
    ).toEqual({ remoteJid: '15551230000@s.whatsapp.net', id: 'wamid.1', fromMe: true })
    expect(
      buildQuotedProviderKey(
        { message_id: 'wamid.2', sender_type: 'customer' },
        '15551230000@s.whatsapp.net'
      )
    ).toEqual({ remoteJid: '15551230000@s.whatsapp.net', id: 'wamid.2', fromMe: false })
    expect(
      buildQuotedProviderKey(
        { message_id: 'wamid.3', sender_type: 'bot' },
        '15551230000@s.whatsapp.net'
      )?.fromMe
    ).toBe(true)
  })

  it('returns null without a provider id or chat address', () => {
    expect(buildQuotedProviderKey({ message_id: null }, '15551230000@s.whatsapp.net')).toBeNull()
    expect(buildQuotedProviderKey({ message_id: 'wamid.1' }, null)).toBeNull()
    expect(buildQuotedProviderKey(null, '15551230000@s.whatsapp.net')).toBeNull()
  })
})

interface QueryLog {
  filters: [string, unknown][]
  selected: string | null
}

function fakeDb(rows: (log: QueryLog) => { data: unknown; error: { message: string } | null }) {
  const queries: QueryLog[] = []
  const db = {
    from: (table: string) => {
      expect(table).toBe('messages')
      const log: QueryLog = { filters: [], selected: null }
      queries.push(log)
      const builder = {
        select: (cols: string) => {
          log.selected = cols
          return builder
        },
        eq: (col: string, value: unknown) => {
          log.filters.push([col, value])
          return builder
        },
        contains: (col: string, value: unknown) => {
          log.filters.push([col, value])
          return builder
        },
        maybeSingle: async () => rows(log),
      }
      return builder
    },
  } as unknown as SupabaseClient
  return { db, queries }
}

describe('lookupMessageByProviderId', () => {
  it('looks up by message_id first and returns the row', async () => {
    const { db, queries } = fakeDb(() => ({
      data: { id: 'msg-1', message_id: '3EB0A' },
      error: null,
    }))
    const row = await lookupMessageByProviderId(db, {
      conversationId: 'conv-1',
      providerMessageId: '3EB0A',
    })
    expect(row).toEqual({ id: 'msg-1', message_id: '3EB0A' })
    expect(queries).toHaveLength(1)
    expect(queries[0].filters).toEqual([
      ['message_id', '3EB0A'],
      ['conversation_id', 'conv-1'],
    ])
    expect(queries[0].selected).toContain('whatsapp_message_key')
    expect(queries[0].selected).toContain('interactive_payload')
  })

  it('falls back to the Baileys key column when message_id misses', async () => {
    const { db, queries } = fakeDb((log) =>
      log.filters[0]?.[0] === 'message_id'
        ? { data: null, error: null }
        : { data: { id: 'msg-2', whatsapp_message_key: { id: '3EB0B' } }, error: null }
    )
    const row = await lookupMessageByProviderId(db, {
      conversationId: 'conv-1',
      providerMessageId: '3EB0B',
    })
    expect(row).toEqual({ id: 'msg-2', whatsapp_message_key: { id: '3EB0B' } })
    expect(queries).toHaveLength(2)
    expect(queries[1].filters).toEqual([
      ['whatsapp_message_key->>id', '3EB0B'],
      ['conversation_id', 'conv-1'],
    ])
  })

  it('returns null for empty ids, misses and errors', async () => {
    const empty = fakeDb(() => ({ data: { id: 'never' }, error: null }))
    expect(
      await lookupMessageByProviderId(empty.db, { conversationId: 'c', providerMessageId: ' ' })
    ).toBeNull()
    expect(empty.queries).toHaveLength(0)

    const miss = fakeDb(() => ({ data: null, error: null }))
    expect(
      await lookupMessageByProviderId(miss.db, { conversationId: 'c', providerMessageId: 'x' })
    ).toBeNull()
    expect(miss.queries).toHaveLength(3)

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const failing = fakeDb(() => ({ data: null, error: { message: 'boom' } }))
      expect(
        await lookupMessageByProviderId(failing.db, {
          conversationId: 'c',
          providerMessageId: 'x',
        })
      ).toBeNull()
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})

describe('multi-part message helpers', () => {
  it('normalizes valid parts and drops malformed entries', () => {
    const parts = normalizeMessageParts([
      {
        providerMessageId: 'PART-1',
        key: {
          remoteJid: '15551230000:1@c.us',
          id: 'PART-1',
          fromMe: true,
        },
        timestamp: 1700000001,
      },
      { providerMessageId: '' },
      null,
      { providerMessageId: 'PART-2' },
    ])
    expect(parts).toEqual([
      {
        providerMessageId: 'PART-1',
        key: {
          remoteJid: '15551230000@s.whatsapp.net',
          id: 'PART-1',
          fromMe: true,
        },
        timestamp: 1700000001,
      },
      { providerMessageId: 'PART-2' },
    ])
  })

  it('stores parts and ids only for multi-part sends', () => {
    const one = [{ providerMessageId: 'PART-1' }]
    const two = [{ providerMessageId: 'PART-1' }, { providerMessageId: 'PART-2' }]
    expect(storedMessageParts(one)).toBeNull()
    expect(storedMessagePartIds(one)).toBeNull()
    expect(storedMessageParts(two)).toEqual(two)
    expect(storedMessagePartIds(two)).toEqual(['PART-1', 'PART-2'])
    expect(storedMessageParts(undefined)).toBeNull()
  })

  it('finds a specific part by provider id and normalizes broadcast id arrays', () => {
    const parts = [
      { providerMessageId: 'PART-1' },
      {
        providerMessageId: 'PART-2',
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'PART-2', fromMe: true },
      },
    ]
    expect(messagePartForProviderId(parts, 'PART-2')?.key?.id).toBe('PART-2')
    expect(messagePartForProviderId(parts, 'MISSING')).toBeNull()
    expect(normalizeProviderMessageIds(['PART-1', ' PART-2 ', 'PART-1', '', 3])).toEqual([
      'PART-1',
      'PART-2',
    ])
    expect(normalizeProviderMessageIds(null)).toEqual([])
  })

  it('falls back to a later part in whatsapp_message_parts', async () => {
    const { db, queries } = fakeDb((log) =>
      log.filters[0]?.[0] === 'whatsapp_message_parts'
        ? {
            data: {
              id: 'msg-3',
              whatsapp_message_parts: [{ providerMessageId: 'PART-2' }],
            },
            error: null,
          }
        : { data: null, error: null }
    )
    const row = await lookupMessageByProviderId(db, {
      conversationId: 'conv-1',
      providerMessageId: 'PART-2',
    })
    expect(row).toEqual({
      id: 'msg-3',
      whatsapp_message_parts: [{ providerMessageId: 'PART-2' }],
    })
    expect(queries).toHaveLength(3)
    expect(queries[2].filters).toEqual([
      ['whatsapp_message_parts', [{ providerMessageId: 'PART-2' }]],
      ['conversation_id', 'conv-1'],
    ])
    expect(queries[2].selected).toContain('whatsapp_message_parts')
  })
})

describe('storedInteractivePayload', () => {
  it('returns valid stored button/list payloads', () => {
    const buttons = { kind: 'buttons', body: 'Hi', buttons: [{ id: 'a', title: 'A' }] }
    const list = { kind: 'list', body: 'Pick', button_label: 'Open', sections: [{ rows: [] }] }
    expect(storedInteractivePayload({ interactive_payload: buttons })).toEqual(buttons)
    expect(storedInteractivePayload({ interactive_payload: list })).toEqual(list)
  })

  it('rejects anything else', () => {
    expect(storedInteractivePayload(null)).toBeNull()
    expect(storedInteractivePayload({ interactive_payload: null })).toBeNull()
    expect(storedInteractivePayload({ interactive_payload: { kind: 'buttons' } })).toBeNull()
    expect(storedInteractivePayload({ interactive_payload: { kind: 'text', body: 'x' } })).toBeNull()
  })
})
