import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  BAILEYS_MEDIA_BUCKET,
  BAILEYS_MEDIA_FOLDER,
  BAILEYS_MEDIA_MAX_BYTES,
  CHAT_MEDIA_ALLOWED_MIME_TYPES,
  buildBaileysMediaObjectName,
  buildBaileysMediaObjectPath,
  buildBaileysMediaRef,
  checkBaileysMediaSize,
  combineCaptionAndPlaceholder,
  defaultMediaCaption,
  getBaileysContentKey,
  isAllowedChatMediaMime,
  mediaInfoFromContent,
  mediaPlaceholder,
  normalizeMimeType,
  unwrapBaileysContent,
} from './baileys-media'

describe('unwrapBaileysContent / getBaileysContentKey', () => {
  it('returns plain content unchanged', () => {
    const content = { conversation: 'hi' }
    expect(unwrapBaileysContent(content)).toBe(content)
  })

  it('unwraps ephemeral, view-once and document-with-caption wrappers', () => {
    expect(
      unwrapBaileysContent({
        ephemeralMessage: { message: { extendedTextMessage: { text: 'burn' } } },
      })
    ).toEqual({ extendedTextMessage: { text: 'burn' } })

    expect(
      unwrapBaileysContent({
        viewOnceMessageV2: {
          message: {
            documentWithCaptionMessage: {
              message: { documentMessage: { fileName: 'a.pdf', mimetype: 'application/pdf' } },
            },
          },
        },
      })
    ).toEqual({ documentMessage: { fileName: 'a.pdf', mimetype: 'application/pdf' } })
  })

  it('unwraps deviceSentMessage', () => {
    expect(
      unwrapBaileysContent({
        deviceSentMessage: { message: { conversation: 'echo' } },
      })
    ).toEqual({ conversation: 'echo' })
  })

  it('returns null for non-objects and empty wrappers', () => {
    expect(unwrapBaileysContent(null)).toBeNull()
    expect(unwrapBaileysContent('text')).toBeNull()
    expect(unwrapBaileysContent({ ephemeralMessage: {} })).toEqual({ ephemeralMessage: {} })
  })

  it('finds the content field like Baileys getContentType', () => {
    expect(getBaileysContentKey({ conversation: 'hi' })).toBe('conversation')
    expect(getBaileysContentKey({ imageMessage: { mimetype: 'image/jpeg' } })).toBe('imageMessage')
    expect(
      getBaileysContentKey({
        senderKeyDistributionMessage: { groupId: 'g' },
        conversation: 'hello',
      })
    ).toBe('conversation')
    expect(
      getBaileysContentKey({
        senderKeyDistributionMessage: { groupId: 'g' },
        fastRatchetKeySenderKeyDistributionMessage: {},
      })
    ).toBeNull()
    expect(getBaileysContentKey({ messageContextInfo: {} })).toBeNull()
    expect(getBaileysContentKey(null)).toBeNull()
  })
})

describe('normalizeMimeType / allow-list', () => {
  it('lower-cases, drops parameters and folds aliases', () => {
    expect(normalizeMimeType('audio/ogg; codecs=opus')).toBe('audio/ogg')
    expect(normalizeMimeType('IMAGE/JPG')).toBe('image/jpeg')
    expect(normalizeMimeType('audio/x-m4a')).toBe('audio/mp4')
    expect(normalizeMimeType('garbage')).toBeNull()
    expect(normalizeMimeType(null)).toBeNull()
  })

  it('accepts the bucket allow-list and rejects everything else', () => {
    expect(isAllowedChatMediaMime('image/jpeg')).toBe(true)
    expect(isAllowedChatMediaMime('audio/ogg; codecs=opus')).toBe(true)
    expect(isAllowedChatMediaMime('application/pdf')).toBe(true)
    expect(isAllowedChatMediaMime('application/zip')).toBe(false)
    expect(isAllowedChatMediaMime('image/svg+xml')).toBe(false)
    expect(isAllowedChatMediaMime(null)).toBe(false)
  })

  it('stays in sync with the chat-media bucket allow-list in migration 039', () => {
    const sql = readFileSync(
      new URL('../../../supabase/migrations/039_inbound_media_mirror.sql', import.meta.url),
      'utf8'
    )
    const withoutComments = sql
      .split('\n')
      .filter((line) => !/^\s*--/.test(line))
      .join('\n')
    const arrayBlock = /ARRAY\[([\s\S]*?)\]/.exec(withoutComments)
    expect(arrayBlock).not.toBeNull()
    const fromMigration = new Set(
      [...arrayBlock![1].matchAll(/'([^']+)'/g)]
        .map((m) => m[1])
        .filter((value) => /^[a-z]+\/[\w.+-]+$/.test(value))
    )
    expect(new Set(CHAT_MEDIA_ALLOWED_MIME_TYPES)).toEqual(fromMigration)
  })
})

describe('mediaInfoFromContent', () => {
  it('extracts image metadata + caption', () => {
    const info = mediaInfoFromContent({
      imageMessage: {
        mimetype: 'image/jpeg',
        caption: 'Look',
        fileLength: 2048,
        width: 10,
        height: 20,
      },
    })
    expect(info).toMatchObject({
      kind: 'image',
      contentType: 'image',
      rawType: 'image',
      declaredMimeType: 'image/jpeg',
      mimeType: 'image/jpeg',
      caption: 'Look',
      fileSize: 2048,
      fileName: null,
      isVoiceNote: false,
    })
  })

  it('extracts document filename/caption and infers MIME from the filename when missing', () => {
    const info = mediaInfoFromContent({
      documentMessage: { fileName: 'invoice.pdf', fileLength: 100 },
    })
    expect(info).toMatchObject({
      kind: 'document',
      contentType: 'document',
      rawType: 'document',
      declaredMimeType: null,
      mimeType: 'application/pdf',
      fileName: 'invoice.pdf',
      caption: null,
    })
    expect(defaultMediaCaption(info!)).toBe('invoice.pdf')
  })

  it('keeps the caption ahead of the filename for a document', () => {
    const info = mediaInfoFromContent({
      documentMessage: {
        fileName: 'invoice.pdf',
        caption: 'March bill',
        mimetype: 'application/pdf',
      },
    })
    expect(info?.caption).toBe('March bill')
    expect(defaultMediaCaption(info!)).toBe('March bill')
  })

  it('marks push-to-talk audio as a voice note and defaults its MIME to audio/ogg', () => {
    const info = mediaInfoFromContent({
      audioMessage: { ptt: true, seconds: 7, fileLength: 999 },
    })
    expect(info).toMatchObject({
      kind: 'audio',
      contentType: 'audio',
      rawType: 'audio',
      mimeType: 'audio/ogg',
      isVoiceNote: true,
      seconds: 7,
    })
  })

  it('treats stickers as images for content_type but keeps rawType sticker', () => {
    const info = mediaInfoFromContent({ stickerMessage: { fileLength: 500 } })
    expect(info).toMatchObject({
      kind: 'sticker',
      contentType: 'image',
      rawType: 'sticker',
      mimeType: 'image/webp',
    })
  })

  it('returns null for non-media and empty content', () => {
    expect(mediaInfoFromContent({ conversation: 'hi' })).toBeNull()
    expect(mediaInfoFromContent(null)).toBeNull()
    expect(mediaInfoFromContent({})).toBeNull()
  })

  it('leaves an unknown document type without a MIME (placeholder later)', () => {
    const info = mediaInfoFromContent({
      documentMessage: { fileName: 'archive.weird' },
    })
    expect(info?.mimeType).toBeNull()
  })

  it('infers the MIME from the filename when the client sent application/octet-stream', () => {
    const info = mediaInfoFromContent({
      documentMessage: {
        fileName: 'invoice.pdf',
        mimetype: 'application/octet-stream',
      },
    })
    expect(info).toMatchObject({
      declaredMimeType: 'application/octet-stream',
      mimeType: 'application/pdf',
    })
  })
})

describe('checkBaileysMediaSize', () => {
  it('allows unknown sizes and anything up to the 16 MB bucket cap', () => {
    expect(checkBaileysMediaSize(null)).toEqual({ ok: true })
    expect(checkBaileysMediaSize(undefined)).toEqual({ ok: true })
    expect(checkBaileysMediaSize(BAILEYS_MEDIA_MAX_BYTES)).toEqual({ ok: true })
    expect(BAILEYS_MEDIA_MAX_BYTES).toBe(16 * 1024 * 1024)
  })

  it('flags oversize and invalid byte counts', () => {
    expect(checkBaileysMediaSize(BAILEYS_MEDIA_MAX_BYTES + 1)).toEqual({
      ok: false,
      reason: 'too_large',
    })
    expect(checkBaileysMediaSize(-1)).toEqual({ ok: false, reason: 'invalid' })
    expect(checkBaileysMediaSize(Number.NaN)).toEqual({ ok: false, reason: 'invalid' })
  })
})

describe('object naming, paths and refs', () => {
  it('builds deterministic, safe, short object names', () => {
    const name = buildBaileysMediaObjectName({
      messageId: '3EB0ABC123',
      kind: 'document',
      mimeType: 'application/pdf',
      fileName: 'C:\\Users\\me\\March Invoice (final).pdf',
      timestamp: 1700000000,
    })
    expect(name).toBe('3EB0ABC123-March_Invoice_final.pdf')
    expect(buildBaileysMediaObjectName({
      messageId: '3EB0ABC123',
      kind: 'image',
      mimeType: 'image/jpeg',
      fileName: null,
      timestamp: 1700000000,
    })).toBe('3EB0ABC123-image-1700000000.jpg')
    const long = buildBaileysMediaObjectName({
      messageId: 'false_15551230000@s.whatsapp.net_ABCDEFGHIJKLMNOP',
      kind: 'image',
      mimeType: 'image/jpeg',
      fileName: 'a'.repeat(200),
    })
    const base = long.replace(/\.[^.]+$/, '')
    expect(base.length).toBeLessThanOrEqual(40)
    expect(long).toMatch(/^[A-Za-z0-9_-]+\.[a-z0-9]+$/)
  })

  it('builds the account-scoped inbound path and media proxy ref', () => {
    const path = buildBaileysMediaObjectPath({
      accountId: '11111111-2222-3333-4444-555555555555',
      objectName: '3EB0ABC123-image-1700000000.jpg',
    })
    expect(path).toBe(
      'account-11111111-2222-3333-4444-555555555555/inbound/3EB0ABC123-image-1700000000.jpg'
    )
    expect(BAILEYS_MEDIA_BUCKET).toBe('chat-media')
    expect(BAILEYS_MEDIA_FOLDER).toBe('inbound')
    expect(buildBaileysMediaRef(path)).toBe(
      '/api/media/chat-media/account-11111111-2222-3333-4444-555555555555/inbound/3EB0ABC123-image-1700000000.jpg'
    )
  })
})

describe('mediaPlaceholder', () => {
  it('produces readable text + error columns for every failure reason', () => {
    expect(mediaPlaceholder('image', 'too_large')).toEqual({
      contentText: '[image — file exceeds the 16 MB limit]',
      errorCode: 413,
      errorTitle: 'Media too large',
      errorDetails:
        'The file is larger than the 16 MB chat-media limit and was not saved.',
    })
    expect(mediaPlaceholder('document', 'unsupported_mime', 'application/zip')).toMatchObject({
      contentText: '[document — unsupported file type (application/zip)]',
      errorCode: 415,
      errorTitle: 'Unsupported media type',
    })
    expect(mediaPlaceholder('video', 'download_failed').errorTitle).toBe(
      'Media download failed'
    )
    expect(mediaPlaceholder('audio', 'upload_failed').errorTitle).toBe(
      'Media storage failed'
    )
    expect(mediaPlaceholder('image', 'missing_media').errorCode).toBe(400)
  })

  it('keeps the caption ahead of the placeholder text', () => {
    expect(combineCaptionAndPlaceholder('Look at this', '[image — media missing]')).toBe(
      'Look at this\n[image — media missing]'
    )
    expect(combineCaptionAndPlaceholder('', '[image — media missing]')).toBe(
      '[image — media missing]'
    )
    expect(combineCaptionAndPlaceholder(null, '[image — media missing]')).toBe(
      '[image — media missing]'
    )
  })
})
