import { describe, expect, it } from 'vitest'
import type { BaileysEventMap, WAMessage } from 'baileys'
import type { NormalizedInboundMessageEvent } from '../src/lib/whatsapp/events'
import {
  normalizeMessagesUpsert,
  normalizeReactionEvents,
  normalizeStatusEvents,
  numericReplyCandidate,
  quotedNumericReplyStanzaId,
  type NormalizeContext,
} from './event-normalizer'

const CONTEXT = {
  accountId: 'acc-1',
  configOwnerUserId: 'owner-1',
  nowMs: () => 1_700_000_000_000,
}

function normalizeBaileysMessage(
  message: WAMessage,
  context: NormalizeContext,
): NormalizedInboundMessageEvent | null {
  const event = normalizeMessagesUpsert(
    { messages: [message], type: 'notify' },
    context,
  )[0]
  return (event as NormalizedInboundMessageEvent | undefined) ?? null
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
      replyToParticipant: null,
    })
    expect(event?.identity).toEqual({
      phone: '15551230000',
      waUserId: null,
      waParentUserId: null,
      waUsername: null,
      name: 'Alice',
      jid: '15551230000@s.whatsapp.net',
      lid: null,
    })
  })

  it('extracts extended text and the quoted reply id', () => {
    const event = normalizeBaileysMessage(
      message({
        message: {
          extendedTextMessage: {
            text: 'replying to you',
            contextInfo: { stanzaId: 'PARENT-9', participant: '15551230000@s.whatsapp.net' },
          },
        },
      }),
      CONTEXT
    )
    expect(event?.contentText).toBe('replying to you')
    expect(event?.contentType).toBe('text')
    expect(event?.replyToProviderMessageId).toBe('PARENT-9')
    expect(event?.replyToParticipant).toBe('15551230000@s.whatsapp.net')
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

  it('turns media without a resolution into a readable placeholder with error columns', () => {
    const event = normalizeBaileysMessage(
      message({ message: { imageMessage: { caption: 'look', mimetype: 'image/jpeg' } } as WAMessage['message'] }),
      CONTEXT
    )
    expect(event).toMatchObject({
      contentType: 'image',
      rawType: 'image',
      mediaUrl: null,
      mediaType: null,
      errorCode: 400,
      errorTitle: 'Media missing',
    })
    expect(event?.contentText).toContain('look')
    expect(event?.contentText).toContain('[image — media missing]')
  })

  it('uses the persisted media resolution passed in context', () => {
    const event = normalizeBaileysMessage(
      message({ message: { imageMessage: { caption: 'look', mimetype: 'image/jpeg' } } as WAMessage['message'] }),
      {
        ...CONTEXT,
        media: {
          mediaUrl: '/api/media/chat-media/account-acc-1/inbound/x.jpg',
          mediaType: 'image/jpeg',
          contentText: 'look',
        },
      }
    )
    expect(event).toMatchObject({
      contentType: 'image',
      contentText: 'look',
      mediaUrl: '/api/media/chat-media/account-acc-1/inbound/x.jpg',
      mediaType: 'image/jpeg',
      errorCode: null,
    })
  })

  it('resolves media per message id in mixed batches', () => {
    const events = normalizeMessagesUpsert(
      {
        type: 'notify',
        messages: [
          message({ key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false, id: 'A' } }),
          message({
            key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false, id: 'B' },
            message: { imageMessage: { mimetype: 'image/jpeg' } } as WAMessage['message'],
          }),
        ],
      },
      {
        ...CONTEXT,
        mediaByMessageId: {
          B: {
            mediaUrl: '/api/media/chat-media/account-acc-1/inbound/b.jpg',
            mediaType: 'image/jpeg',
            contentText: null,
          },
        },
      }
    )
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ providerMessageId: 'A', contentText: 'hello', mediaUrl: null })
    expect(events[1]).toMatchObject({
      providerMessageId: 'B',
      mediaUrl: '/api/media/chat-media/account-acc-1/inbound/b.jpg',
      mediaType: 'image/jpeg',
      contentType: 'image',
    })
  })

  it('maps location, interactive replies and unsupported content', () => {
    const location = normalizeBaileysMessage(
      message({
        message: {
          locationMessage: {
            degreesLatitude: 54.6872,
            degreesLongitude: 25.2797,
            name: 'Office',
          },
        } as WAMessage['message'],
      }),
      CONTEXT
    )
    expect(location).toMatchObject({
      rawType: 'location',
      contentType: 'location',
      contentText: 'Office - 54.6872,25.2797',
    })

    const button = normalizeBaileysMessage(
      message({
        message: {
          buttonsResponseMessage: { selectedButtonId: 'yes', selectedDisplayText: 'Yes' },
        } as WAMessage['message'],
      }),
      CONTEXT
    )
    expect(button).toMatchObject({
      rawType: 'interactive',
      contentType: 'interactive',
      contentText: 'Yes',
      interactiveReplyId: 'yes',
    })

    const list = normalizeBaileysMessage(
      message({
        message: {
          listResponseMessage: {
            title: 'Pro',
            singleSelectReply: { selectedRowId: 'pro' },
          },
        } as WAMessage['message'],
      }),
      CONTEXT
    )
    expect(list).toMatchObject({
      contentType: 'interactive',
      contentText: 'Pro',
      interactiveReplyId: 'pro',
    })

    const unsupported = normalizeBaileysMessage(
      message({ message: { pollCreationMessage: { name: 'Lunch?' } } as WAMessage['message'] }),
      CONTEXT
    )
    expect(unsupported).toMatchObject({
      rawType: 'pollCreationMessage',
      contentType: 'text',
      contentText: '[Unsupported message type: pollCreationMessage]',
    })
  })

  it('maps a numeric reply to a quoted numbered-text fallback into an interactive reply', () => {
    const payload = {
      kind: 'buttons' as const,
      body: 'Pick one',
      buttons: [
        { id: 'home', title: 'Home' },
        { id: 'work', title: 'Work' },
      ],
    }
    const viaCtx = normalizeBaileysMessage(
      message({
        message: {
          extendedTextMessage: {
            text: '2',
            contextInfo: { stanzaId: 'FALLBACK-1' },
          },
        } as WAMessage['message'],
      }),
      { ...CONTEXT, quotedInteractivePayload: payload }
    )
    expect(viaCtx).toMatchObject({
      rawType: 'interactive',
      contentType: 'interactive',
      contentText: 'Work',
      interactiveReplyId: 'work',
      replyToProviderMessageId: 'FALLBACK-1',
    })

    const viaMap = normalizeBaileysMessage(
      message({
        message: {
          extendedTextMessage: {
            text: '#1',
            contextInfo: { stanzaId: 'FALLBACK-2' },
          },
        } as WAMessage['message'],
      }),
      {
        ...CONTEXT,
        quotedInteractivePayloadByStanzaId: { 'FALLBACK-2': payload },
      }
    )
    expect(viaMap).toMatchObject({
      contentType: 'interactive',
      contentText: 'Home',
      interactiveReplyId: 'home',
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
    expect(event?.identity.jid).toBe('15559876543@s.whatsapp.net')
    expect(event?.identity.lid).toBe('998877665544@lid')
    expect(event?.providerMessageKey?.remoteJid).toBe('998877665544@lid')
  })

  it('keys a LID-only sender on its LID identity', () => {
    const event = normalizeBaileysMessage(
      message({
        key: { remoteJid: '998877665544@lid', fromMe: false, id: 'LID-2' },
      }),
      CONTEXT
    )
    expect(event?.identity.phone).toBe('')
    expect(event?.identity.waUserId).toBeNull()
    expect(event?.identity.lid).toBe('998877665544@lid')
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
    expect(events.map((e) => e.kind === 'message' && e.providerMessageId)).toEqual(['A', 'D'])

    const append: BaileysEventMap['messages.upsert'] = {
      type: 'append',
      messages: [message()],
    }
    expect(normalizeMessagesUpsert(append, CONTEXT)).toEqual([])
  })
})

describe('normalizeReactionEvents', () => {
  it('normalizes adds, removals and ignores our own reactions', () => {
    const events = normalizeReactionEvents(
      [
        {
          key: { remoteJid: '15551230000@s.whatsapp.net', id: 'T1', fromMe: false },
          reaction: {
            key: { remoteJid: '15551230000@s.whatsapp.net', id: 'R1', fromMe: false },
            text: '👍',
            senderTimestampMs: 1_700_000_100_000,
          },
        },
        {
          key: { remoteJid: '15551230000@s.whatsapp.net', id: 'T1', fromMe: false },
          reaction: {
            key: { remoteJid: '15551230000@s.whatsapp.net', id: 'R2', fromMe: false },
            text: '',
          },
        },
        {
          key: { remoteJid: '15551230000@s.whatsapp.net', id: 'T2', fromMe: false },
          reaction: {
            key: { remoteJid: '15551230000@s.whatsapp.net', id: 'R3', fromMe: true },
            text: '👍',
          },
        },
      ],
      CONTEXT
    )
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      kind: 'reaction',
      provider: 'baileys',
      targetProviderMessageId: 'T1',
      emoji: '👍',
      timestamp: 1_700_000_100,
    })
    expect(events[0].identity).toMatchObject({
      phone: '15551230000',
      jid: '15551230000@s.whatsapp.net',
    })
    expect(events[1]).toMatchObject({ emoji: '', targetProviderMessageId: 'T1' })
    expect(normalizeReactionEvents(null, CONTEXT)).toEqual([])
  })
})

describe('normalizeStatusEvents', () => {
  it('maps message updates and receipts onto the ladder statuses', () => {
    const events = normalizeStatusEvents(
      {
        updates: [
          {
            key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
            update: { status: 3, messageTimestamp: 1_700_000_200 },
          },
          {
            key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-2', fromMe: true },
            update: { status: 0, messageStubParameters: ['463', 'reachout timelock'] },
          },
          {
            key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-3', fromMe: true },
            update: { status: 1 },
          },
        ],
        receipts: [
          {
            key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
            receipt: { readTimestamp: 1_700_000_300 },
          },
        ],
      },
      CONTEXT
    )
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({
      kind: 'status',
      provider: 'baileys',
      accountId: 'acc-1',
      providerMessageId: 'OUT-1',
      status: 'delivered',
      timestamp: 1_700_000_200,
      failure: null,
    })
    expect(events[1]).toMatchObject({
      providerMessageId: 'OUT-2',
      status: 'failed',
      failure: { code: 463, title: 'New chats restricted' },
    })
    expect(events[2]).toMatchObject({
      providerMessageId: 'OUT-1',
      status: 'read',
      timestamp: 1_700_000_300,
    })
  })
})

describe('numericReplyCandidate', () => {
  it('recognizes bare numeric conversation and quoted extended-text replies', () => {
    expect(
      numericReplyCandidate(
        message({
          message: { conversation: ' #2 ' } as WAMessage['message'],
        })
      )
    ).toEqual({ text: '#2', stanzaId: null })
    expect(
      numericReplyCandidate(
        message({
          message: {
            extendedTextMessage: {
              text: '2',
              contextInfo: { stanzaId: 'FALLBACK-1' },
            },
          } as WAMessage['message'],
        })
      )
    ).toEqual({ text: '2', stanzaId: 'FALLBACK-1' })
    expect(
      numericReplyCandidate(
        message({ message: { conversation: 'two' } as WAMessage['message'] })
      )
    ).toBeNull()
  })
})

describe('quotedNumericReplyStanzaId', () => {
  it('returns the stanza id only for numeric replies to quoted text', () => {
    expect(
      quotedNumericReplyStanzaId(
        message({
          message: {
            extendedTextMessage: {
              text: ' 2. ',
              contextInfo: { stanzaId: 'FALLBACK-1' },
            },
          } as WAMessage['message'],
        })
      )
    ).toBe('FALLBACK-1')
    expect(
      quotedNumericReplyStanzaId(
        message({
          message: {
            extendedTextMessage: {
              text: 'two',
              contextInfo: { stanzaId: 'FALLBACK-1' },
            },
          } as WAMessage['message'],
        })
      )
    ).toBeNull()
    expect(
      quotedNumericReplyStanzaId(
        message({
          message: {
            extendedTextMessage: { text: '2' },
          } as WAMessage['message'],
        })
      )
    ).toBeNull()
    expect(quotedNumericReplyStanzaId(message())).toBeNull()
    expect(
      quotedNumericReplyStanzaId(
        message({
          message: { imageMessage: { caption: '2' } } as WAMessage['message'],
        })
      )
    ).toBeNull()
  })
})
