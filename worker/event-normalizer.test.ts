import { describe, expect, it } from 'vitest'
import type { BaileysEventMap, WAMessage } from 'baileys'
import {
  normalizeBaileysMessage,
  normalizeMessagesUpsert,
} from './event-normalizer'

const CONTEXT = {
  accountId: 'acc-1',
  configOwnerUserId: 'owner-1',
  nowMs: () => 1_700_000_000_000,
}

function message(overrides: Partial<WAMessage> = {}): WAMessage {
  return {
    key: {
      remoteJid: '15551230000@s.whatsapp.net',
      fromMe: false,
      id: 'MSG-1',
    },
    messageTimestamp: 1_700_000_100,
    pushName: 'Alice',
    message: { conversation: 'hello' },
    ...overrides,
  } as WAMessage
}

describe('normalizeBaileysMessage', () => {
  it('normalizes a plain text message into a provider-neutral event', () => {
    const event = normalizeBaileysMessage(message(), CONTEXT)
    expect(event).toMatchObject({
      kind: 'message',
      provider: 'baileys',
      accountId: 'acc-1',
      configOwnerUserId: 'owner-1',
      providerMessageId: 'MSG-1',
      providerMessageKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'MSG-1',
        fromMe: false,
      },
      timestamp: 1_700_000_100,
      rawType: 'text',
      contentType: 'text',
      contentText: 'hello',
      mediaUrl: null,
      mediaType: null,
      interactiveReplyId: null,
      errorCode: null,
      errorTitle: null,
      errorDetails: null,
      replyToProviderMessageId: null,
    })
    expect(event?.identity).toEqual({
      phone: '15551230000',
      waUserId: null,
      waParentUserId: null,
      waUsername: null,
      name: 'Alice',
    })
  })

  it('extracts extended text and the quoted reply id', () => {
    const event = normalizeBaileysMessage(
      message({
        message: {
          extendedTextMessage: {
            text: 'replying to you',
            contextInfo: { stanzaId: 'PARENT-9' },
          },
        },
      }),
      CONTEXT
    )
    expect(event?.contentText).toBe('replying to you')
    expect(event?.contentType).toBe('text')
    expect(event?.replyToProviderMessageId).toBe('PARENT-9')
  })

  it('ignores fromMe echoes, groups, broadcasts and newsletters', () => {
    expect(
      normalizeBaileysMessage(message({ key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: true, id: 'x' } }), CONTEXT)
    ).toBeNull()
    expect(
      normalizeBaileysMessage(message({ key: { remoteJid: '12345@g.us', fromMe: false, id: 'x' } }), CONTEXT)
    ).toBeNull()
    expect(
      normalizeBaileysMessage(message({ key: { remoteJid: 'status@broadcast', fromMe: false, id: 'x' } }), CONTEXT)
    ).toBeNull()
    expect(
      normalizeBaileysMessage(message({ key: { remoteJid: '12345@newsletter', fromMe: false, id: 'x' } }), CONTEXT)
    ).toBeNull()
  })

  it('turns non-text messages into a placeholder keyed by their kind', () => {
    const event = normalizeBaileysMessage(
      message({ message: { imageMessage: { caption: 'look' } } as WAMessage['message'] }),
      CONTEXT
    )
    expect(event).toMatchObject({
      contentType: 'text',
      contentText: null,
      rawType: 'image',
    })
  })

  it('resolves the phone number from remoteJidAlt for LID-addressed chats', () => {
    const event = normalizeBaileysMessage(
      message({
        key: {
          remoteJid: '998877665544@lid',
          remoteJidAlt: '15559876543@s.whatsapp.net',
          fromMe: false,
          id: 'LID-1',
          addressingMode: 'lid',
        },
      }),
      CONTEXT
    )
    expect(event?.identity.phone).toBe('15559876543')
    expect(event?.identity.waUserId).toBeNull()
    expect(event?.providerMessageKey?.remoteJid).toBe('998877665544@lid')
  })

  it('keys a LID-only sender on its LID JID so contacts still dedupe', () => {
    const event = normalizeBaileysMessage(
      message({
        key: { remoteJid: '998877665544@lid', fromMe: false, id: 'LID-2' },
      }),
      CONTEXT
    )
    expect(event?.identity.phone).toBe('')
    expect(event?.identity.waUserId).toBe('998877665544@lid')
  })

  it('handles Long-like timestamps and falls back to now when absent', () => {
    const longLike = {
      toNumber: () => 1_700_000_555,
    }
    const withLong = normalizeBaileysMessage(
      message({ messageTimestamp: longLike as unknown as number }),
      CONTEXT
    )
    expect(withLong?.timestamp).toBe(1_700_000_555)

    const missing = normalizeBaileysMessage(
      message({ messageTimestamp: undefined }),
      CONTEXT
    )
    expect(missing?.timestamp).toBe(1_700_000_000)
  })

  it('returns null when the message key is incomplete', () => {
    expect(
      normalizeBaileysMessage(message({ key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false } }), CONTEXT)
    ).toBeNull()
  })
})

describe('normalizeMessagesUpsert', () => {
  it('processes notify batches and ignores append history', () => {
    const upsert: BaileysEventMap['messages.upsert'] = {
      type: 'notify',
      messages: [
        message({ key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false, id: 'A' } }),
        message({ key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: true, id: 'B' } }),
        message({ key: { remoteJid: '123@g.us', fromMe: false, id: 'C' } }),
        message({ key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'D' }, message: { conversation: 'second' } }),
      ],
    }
    const events = normalizeMessagesUpsert(upsert, CONTEXT)
    expect(events.map((e) => e.providerMessageId)).toEqual(['A', 'D'])

    const append: BaileysEventMap['messages.upsert'] = {
      type: 'append',
      messages: [message()],
    }
    expect(normalizeMessagesUpsert(append, CONTEXT)).toEqual([])
  })
})
