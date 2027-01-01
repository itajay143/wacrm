import { describe, expect, it } from 'vitest'
import type { InteractiveButtonsPayload } from './interactive'
import {
  normalizeBaileysMessage,
  normalizeBaileysReaction,
  normalizeBaileysReactionBatch,
  normalizeBaileysUpsert,
  type BaileysEventContext,
  type BaileysMessageLike,
} from './baileys-events'

const PN = '15551230000@s.whatsapp.net'
const LID = '123456789012345@lid'

const ctx: BaileysEventContext = {
  accountId: 'acc-1',
  configOwnerUserId: 'user-1',
  now: () => 1700000000000,
}

function message(overrides: Partial<BaileysMessageLike> = {}): BaileysMessageLike {
  return {
    key: { remoteJid: PN, id: '3EB0MSG1', fromMe: false },
    message: { conversation: 'hello' },
    pushName: 'Ada',
    messageTimestamp: 1699999900,
    ...overrides,
  }
}

const BUTTON_PAYLOAD: InteractiveButtonsPayload = {
  kind: 'buttons',
  body: 'Pick one',
  buttons: [
    { id: 'home', title: 'Home' },
    { id: 'work', title: 'Work' },
  ],
}

describe('normalizeBaileysMessage — text', () => {
  it('maps a plain conversation into a normalized inbound message event', () => {
    expect(normalizeBaileysMessage(message(), ctx)).toEqual({
      kind: 'message',
      provider: 'baileys',
      accountId: 'acc-1',
      configOwnerUserId: 'user-1',
      providerMessageId: '3EB0MSG1',
      providerMessageKey: { remoteJid: PN, id: '3EB0MSG1', fromMe: false },
      timestamp: 1699999900,
      identity: {
        phone: '15551230000',
        waUserId: null,
        waParentUserId: null,
        waUsername: null,
        name: 'Ada',
        jid: PN,
        lid: null,
      },
      replyToProviderMessageId: null,
      replyToParticipant: null,
      rawType: 'text',
      contentType: 'text',
      contentText: 'hello',
      mediaUrl: null,
      mediaType: null,
      interactiveReplyId: null,
      errorCode: null,
      errorTitle: null,
      errorDetails: null,
    })
  })

  it('reads extendedTextMessage text and its quote contextInfo', () => {
    const event = normalizeBaileysMessage(
      message({
        message: {
          extendedTextMessage: {
            text: 'Replying to you',
            contextInfo: { stanzaId: '3EB0PARENT', participant: PN },
          },
        },
      }),
      ctx
    )
    expect(event).toMatchObject({
      contentText: 'Replying to you',
      replyToProviderMessageId: '3EB0PARENT',
      replyToParticipant: PN,
    })
  })

  it('maps an empty conversation to a null contentText and falls back to now()', () => {
    const event = normalizeBaileysMessage(
      message({ message: { conversation: '' }, messageTimestamp: undefined }),
      ctx
    )
    expect(event?.contentText).toBeNull()
    expect(event?.timestamp).toBe(1700000000)
  })

  it('ignores fromMe echoes, non-person chats, missing keys and edits/revokes', () => {
    expect(
      normalizeBaileysMessage(
        message({ key: { remoteJid: PN, id: 'x', fromMe: true } }),
        ctx
      )
    ).toBeNull()
    expect(
      normalizeBaileysMessage(
        message({ key: { remoteJid: '120363000000000000@g.us', id: 'x', fromMe: false } }),
        ctx
      )
    ).toBeNull()
    expect(
      normalizeBaileysMessage(
        message({ key: { remoteJid: 'status@broadcast', id: 'x', fromMe: false } }),
        ctx
      )
    ).toBeNull()
    expect(
      normalizeBaileysMessage(
        message({ key: { remoteJid: '120363000000000000@newsletter', id: 'x', fromMe: false } }),
        ctx
      )
    ).toBeNull()
    expect(
      normalizeBaileysMessage(message({ key: { remoteJid: PN, id: '', fromMe: false } }), ctx)
    ).toBeNull()
    expect(normalizeBaileysMessage(message({ message: {} }), ctx)).toBeNull()
    expect(
      normalizeBaileysMessage(
        message({ message: { protocolMessage: { type: 0 } } }),
        ctx
      )
    ).toBeNull()
    expect(
      normalizeBaileysMessage(
        message({ message: { reactionMessage: { text: '👍' } } }),
        ctx
      )
    ).toBeNull()
  })
})

describe('normalizeBaileysMessage — identity (JID / LID)', () => {
  it('resolves a LID chat and backfills the phone from remoteJidAlt', () => {
    const event = normalizeBaileysMessage(
      message({
        key: { remoteJid: LID, id: '3EB0LID', fromMe: false, remoteJidAlt: PN },
        pushName: 'Lid Person',
      }),
      ctx
    )
    expect(event?.identity).toEqual({
      phone: '15551230000',
      waUserId: null,
      waParentUserId: null,
      waUsername: null,
      name: 'Lid Person',
      jid: PN,
      lid: LID,
    })
    expect(event?.providerMessageKey).toEqual({ remoteJid: LID, id: '3EB0LID', fromMe: false })
  })

  it('resolves a PN chat and captures the LID from remoteJidAlt', () => {
    const event = normalizeBaileysMessage(
      message({
        key: { remoteJid: PN, id: '3EB0PN', fromMe: false, remoteJidAlt: LID },
      }),
      ctx
    )
    expect(event?.identity).toMatchObject({ phone: '15551230000', jid: PN, lid: LID })
  })

  it('resolves a LID-only sender with no phone anywhere', () => {
    const event = normalizeBaileysMessage(
      message({ key: { remoteJid: LID, id: '3EB0ONLY', fromMe: false } }),
      ctx
    )
    expect(event?.identity).toMatchObject({ phone: '', jid: null, lid: LID })
  })

  it('keeps the username when Baileys supplies one', () => {
    const event = normalizeBaileysMessage(
      message({
        key: { remoteJid: PN, id: 'u', fromMe: false, remoteJidUsername: '@ada' },
      }),
      ctx
    )
    expect(event?.identity.waUsername).toBe('ada')
  })
})

describe('normalizeBaileysMessage — media', () => {
  const IMAGE = {
    imageMessage: { mimetype: 'image/jpeg', caption: 'Look', fileLength: 1234 },
  }

  it('uses the worker media resolution (stored ref + MIME + caption)', () => {
    const event = normalizeBaileysMessage(message({ message: IMAGE }), {
      ...ctx,
      media: {
        mediaUrl: '/api/media/chat-media/account-acc-1/inbound/3EB0MSG1-image.jpg',
        mediaType: 'image/jpeg',
        contentText: 'Look',
      },
    })
    expect(event).toMatchObject({
      rawType: 'image',
      contentType: 'image',
      contentText: 'Look',
      mediaUrl: '/api/media/chat-media/account-acc-1/inbound/3EB0MSG1-image.jpg',
      mediaType: 'image/jpeg',
      errorCode: null,
      errorTitle: null,
      errorDetails: null,
    })
  })

  it('stores the placeholder text + error columns when media persistence failed', () => {
    const event = normalizeBaileysMessage(message({ message: IMAGE }), {
      ...ctx,
      media: {
        mediaUrl: null,
        mediaType: null,
        contentText: 'Look\n[image — file exceeds the 16 MB limit]',
        errorCode: 413,
        errorTitle: 'Media too large',
        errorDetails: 'The file is larger than the 16 MB chat-media limit and was not saved.',
      },
    })
    expect(event).toMatchObject({
      contentType: 'image',
      contentText: 'Look\n[image — file exceeds the 16 MB limit]',
      mediaUrl: null,
      mediaType: null,
      errorCode: 413,
      errorTitle: 'Media too large',
    })
  })

  it('falls back to a missing-media placeholder when no resolution was passed', () => {
    const event = normalizeBaileysMessage(message({ message: IMAGE }), ctx)
    expect(event).toMatchObject({
      contentType: 'image',
      rawType: 'image',
      mediaUrl: null,
      mediaType: null,
      contentText: 'Look\n[image — media missing]',
      errorCode: 400,
      errorTitle: 'Media missing',
    })
  })

  it('maps documents (filename fallback), audio voice notes and stickers', () => {
    const doc = normalizeBaileysMessage(
      message({ message: { documentMessage: { fileName: 'bill.pdf', mimetype: 'application/pdf' } } }),
      { ...ctx, media: { mediaUrl: '/api/media/chat-media/a/b.pdf', mediaType: 'application/pdf' } }
    )
    expect(doc).toMatchObject({
      rawType: 'document',
      contentType: 'document',
      contentText: 'bill.pdf',
    })

    const audio = normalizeBaileysMessage(
      message({ message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } } }),
      { ...ctx, media: { mediaUrl: '/api/media/chat-media/a/v.ogg', mediaType: 'audio/ogg' } }
    )
    expect(audio).toMatchObject({ rawType: 'audio', contentType: 'audio', contentText: null })

    const sticker = normalizeBaileysMessage(
      message({ message: { stickerMessage: { mimetype: 'image/webp' } } }),
      { ...ctx, media: { mediaUrl: '/api/media/chat-media/a/s.webp', mediaType: 'image/webp' } }
    )
    expect(sticker).toMatchObject({ rawType: 'sticker', contentType: 'image' })
  })

  it('unwraps future-proof wrappers around media', () => {
    const event = normalizeBaileysMessage(
      message({
        message: {
          ephemeralMessage: {
            message: { imageMessage: { mimetype: 'image/png', caption: 'ephemeral' } },
          },
        },
      }),
      { ...ctx, media: { mediaUrl: '/api/media/chat-media/a/x.png', mediaType: 'image/png' } }
    )
    expect(event).toMatchObject({ contentType: 'image', contentText: 'ephemeral' })
  })
})

describe('normalizeBaileysMessage — location, interactive, unsupported', () => {
  it('normalizes locationMessage into the Meta-compatible text', () => {
    const event = normalizeBaileysMessage(
      message({
        message: {
          locationMessage: {
            degreesLatitude: 54.6872,
            degreesLongitude: 25.2797,
            name: 'Office',
            address: 'Vilnius',
          },
        },
      }),
      ctx
    )
    expect(event).toMatchObject({
      rawType: 'location',
      contentType: 'location',
      contentText: 'Office - Vilnius - 54.6872,25.2797',
    })
  })

  it('normalizes button, list and template-button replies into interactive events', () => {
    const button = normalizeBaileysMessage(
      message({
        message: {
          buttonsResponseMessage: { selectedButtonId: 'home', selectedDisplayText: 'Home' },
        },
      }),
      ctx
    )
    expect(button).toMatchObject({
      rawType: 'interactive',
      contentType: 'interactive',
      contentText: 'Home',
      interactiveReplyId: 'home',
    })

    const list = normalizeBaileysMessage(
      message({
        message: {
          listResponseMessage: {
            title: 'SEO audit',
            singleSelectReply: { selectedRowId: 'seo' },
          },
        },
      }),
      ctx
    )
    expect(list).toMatchObject({
      contentType: 'interactive',
      contentText: 'SEO audit',
      interactiveReplyId: 'seo',
    })

    const template = normalizeBaileysMessage(
      message({
        message: {
          templateButtonReplyMessage: { selectedId: 'yes', selectedDisplayText: 'Yes' },
        },
      }),
      ctx
    )
    expect(template).toMatchObject({
      contentType: 'interactive',
      contentText: 'Yes',
      interactiveReplyId: 'yes',
    })
  })

  it('maps a numeric reply to the quoted numbered-text fallback into an interactive reply', () => {
    const event = normalizeBaileysMessage(
      message({
        message: {
          extendedTextMessage: {
            text: '2',
            contextInfo: { stanzaId: '3EB0FALLBACK' },
          },
        },
      }),
      { ...ctx, quotedInteractivePayload: BUTTON_PAYLOAD }
    )
    expect(event).toMatchObject({
      rawType: 'interactive',
      contentType: 'interactive',
      contentText: 'Work',
      interactiveReplyId: 'work',
      replyToProviderMessageId: '3EB0FALLBACK',
    })
  })

  it('maps an unquoted numeric reply using the last outbound prompt for the chat', () => {
    const event = normalizeBaileysMessage(
      message({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-BARE', fromMe: false },
        message: { conversation: '2' },
      }),
      { ...ctx, interactivePayloadByMessageId: { 'IN-BARE': BUTTON_PAYLOAD } }
    )
    expect(event).toMatchObject({
      rawType: 'interactive',
      contentType: 'interactive',
      contentText: 'Work',
      interactiveReplyId: 'work',
    })
  })

  it('keeps a bare numeric reply as text when the tracked prompt has no matching option', () => {
    const event = normalizeBaileysMessage(
      message({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-BARE-9', fromMe: false },
        message: { conversation: '9' },
      }),
      { ...ctx, interactivePayloadByMessageId: { 'IN-BARE-9': BUTTON_PAYLOAD } }
    )
    expect(event).toMatchObject({
      contentType: 'text',
      contentText: '9',
      interactiveReplyId: null,
    })
  })

  it('keeps numeric and non-numeric text as text without a quoted interactive payload', () => {
    const numeric = normalizeBaileysMessage(
      message({ message: { conversation: '2' } }),
      { ...ctx, quotedInteractivePayload: null }
    )
    expect(numeric).toMatchObject({ contentType: 'text', contentText: '2', interactiveReplyId: null })

    const words = normalizeBaileysMessage(
      message({ message: { conversation: 'two' } }),
      { ...ctx, quotedInteractivePayload: BUTTON_PAYLOAD }
    )
    expect(words).toMatchObject({ contentType: 'text', contentText: 'two', interactiveReplyId: null })
  })

  it('stores unsupported content types as a readable placeholder', () => {
    const event = normalizeBaileysMessage(
      message({ message: { pollCreationMessage: { name: 'Lunch?' } } }),
      ctx
    )
    expect(event).toMatchObject({
      rawType: 'pollCreationMessage',
      contentType: 'text',
      contentText: '[Unsupported message type: pollCreationMessage]',
    })
  })
})

describe('normalizeBaileysUpsert', () => {
  it('maps notify batches and drops ignored messages', () => {
    const events = normalizeBaileysUpsert(
      {
        type: 'notify',
        messages: [
          message(),
          message({ key: { remoteJid: PN, id: 'echo', fromMe: true } }),
          message({ key: { remoteJid: '120363@g.us', id: 'group', fromMe: false } }),
          message({
            key: { remoteJid: PN, id: '3EB0MSG2', fromMe: false },
            message: { conversation: 'second' },
          }),
        ],
      },
      ctx
    )
    expect(events.map((e) => e.kind === 'message' && e.providerMessageId)).toEqual([
      '3EB0MSG1',
      '3EB0MSG2',
    ])
  })

  it('skips append batches unless includeAppend is enabled', () => {
    const batch = { type: 'append', messages: [message()] }
    expect(normalizeBaileysUpsert(batch, ctx)).toEqual([])
    expect(normalizeBaileysUpsert(batch, { ...ctx, includeAppend: true })).toHaveLength(1)
    expect(normalizeBaileysUpsert({ messages: [message()] }, ctx)).toHaveLength(1)
    expect(normalizeBaileysUpsert({}, ctx)).toEqual([])
  })
})

describe('normalizeBaileysReaction', () => {
  it('normalizes a customer reaction add against the target key', () => {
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
    )
    expect(event).toMatchObject({
      kind: 'reaction',
      provider: 'baileys',
      accountId: 'acc-1',
      configOwnerUserId: 'user-1',
      providerMessageId: '3EB0REACT',
      providerMessageKey: { remoteJid: PN, id: '3EB0REACT', fromMe: false },
      timestamp: 1700000000,
      targetProviderMessageId: '3EB0TARGET',
      emoji: '👍',
      identity: {
        phone: '15551230000',
        jid: PN,
        lid: null,
      },
    })
  })

  it('treats an empty reaction text as a removal', () => {
    const event = normalizeBaileysReaction(
      {
        key: { remoteJid: PN, id: '3EB0TARGET' },
        reaction: {
          key: { remoteJid: PN, id: '3EB0REACT', fromMe: false },
          text: '',
        },
      },
      ctx
    )
    expect(event).toMatchObject({ emoji: '', targetProviderMessageId: '3EB0TARGET' })
  })

  it('resolves a LID reaction sender with its PN alt', () => {
    const event = normalizeBaileysReaction(
      {
        key: { remoteJid: LID, id: '3EB0TARGET' },
        reaction: {
          key: { remoteJid: LID, id: '3EB0REACT', fromMe: false, remoteJidAlt: PN },
          text: '❤️',
        },
      },
      ctx
    )
    expect(event?.identity).toMatchObject({ phone: '15551230000', jid: PN, lid: LID })
    expect(event?.timestamp).toBe(1700000000)
  })

  it('ignores our own reactions, non-person chats and missing keys', () => {
    expect(
      normalizeBaileysReaction(
        {
          key: { remoteJid: PN, id: 'T' },
          reaction: { key: { remoteJid: PN, id: 'R', fromMe: true }, text: '👍' },
        },
        ctx
      )
    ).toBeNull()
    expect(
      normalizeBaileysReaction(
        {
          key: { remoteJid: '120363@g.us', id: 'T' },
          reaction: { key: { remoteJid: '120363@g.us', id: 'R', fromMe: false }, text: '👍' },
        },
        ctx
      )
    ).toBeNull()
    expect(normalizeBaileysReaction({ key: { remoteJid: PN }, reaction: {} }, ctx)).toBeNull()
    expect(
      normalizeBaileysReaction({ key: { id: 'T' }, reaction: { text: '👍' } }, ctx)
    ).toBeNull()
  })

  it('synthesizes a reaction id when the reaction key has none', () => {
    const event = normalizeBaileysReaction(
      {
        key: { remoteJid: PN, id: '3EB0TARGET' },
        reaction: { key: { remoteJid: PN, fromMe: false }, text: '🔥' },
      },
      ctx
    )
    expect(event?.providerMessageId).toBe('reaction:3EB0TARGET:15551230000')
  })

  it('batch helper filters ignored reactions', () => {
    const events = normalizeBaileysReactionBatch(
      [
        {
          key: { remoteJid: PN, id: 'T1' },
          reaction: { key: { remoteJid: PN, id: 'R1', fromMe: false }, text: '👍' },
        },
        {
          key: { remoteJid: PN, id: 'T2' },
          reaction: { key: { remoteJid: PN, id: 'R2', fromMe: true }, text: '👍' },
        },
      ],
      ctx
    )
    expect(events).toHaveLength(1)
    expect(events[0].targetProviderMessageId).toBe('T1')
    expect(normalizeBaileysReactionBatch(null, ctx)).toEqual([])
  })
})

describe('normalizeBaileysUpsert — per-message context maps', () => {
  it('resolves mediaByMessageId per message and falls back to ctx.media', () => {
    const events = normalizeBaileysUpsert(
      {
        type: 'notify',
        messages: [
          message({
            key: { remoteJid: PN, id: 'IMG-1', fromMe: false },
            message: { imageMessage: { mimetype: 'image/jpeg' } },
          }),
          message({
            key: { remoteJid: PN, id: 'IMG-2', fromMe: false },
            message: { imageMessage: { mimetype: 'image/jpeg' } },
          }),
        ],
      },
      {
        ...ctx,
        media: { mediaUrl: '/api/media/chat-media/a/default.jpg', mediaType: 'image/jpeg' },
        mediaByMessageId: {
          'IMG-1': {
            mediaUrl: '/api/media/chat-media/a/img-1.jpg',
            mediaType: 'image/jpeg',
            contentText: 'first',
          },
        },
      }
    )
    expect(events[0]).toMatchObject({
      providerMessageId: 'IMG-1',
      mediaUrl: '/api/media/chat-media/a/img-1.jpg',
      contentText: 'first',
    })
    expect(events[1]).toMatchObject({
      providerMessageId: 'IMG-2',
      mediaUrl: '/api/media/chat-media/a/default.jpg',
    })
  })

  it('uses quotedInteractivePayloadByStanzaId for numbered replies', () => {
    const payload = {
      kind: 'buttons' as const,
      body: 'Pick one',
      buttons: [
        { id: 'home', title: 'Home' },
        { id: 'work', title: 'Work' },
      ],
    }
    const events = normalizeBaileysUpsert(
      {
        type: 'notify',
        messages: [
          message({
            key: { remoteJid: PN, id: 'REPLY-1', fromMe: false },
            message: {
              extendedTextMessage: {
                text: '2',
                contextInfo: { stanzaId: 'FALLBACK-9' },
              },
            },
          }),
        ],
      },
      {
        ...ctx,
        quotedInteractivePayloadByStanzaId: { 'FALLBACK-9': payload },
      }
    )
    expect(events[0]).toMatchObject({
      contentType: 'interactive',
      interactiveReplyId: 'work',
      contentText: 'Work',
      replyToProviderMessageId: 'FALLBACK-9',
    })
  })
})
