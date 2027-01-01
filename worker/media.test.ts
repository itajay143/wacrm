import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WAMessage } from 'baileys'

const downloadMediaMessage = vi.hoisted(() => vi.fn())

vi.mock('baileys', () => ({
  downloadMediaMessage,
}))

import {
  inspectBaileysMedia,
  persistBaileysInboundMedia,
  type BaileysMediaStorage,
} from './media'
import { normalizeBaileysMessage } from '../src/lib/whatsapp/baileys-events'

const ACCOUNT = '11111111-2222-3333-4444-555555555555'

function fakeStorage(uploadResult: { error: { message: string } | null } = { error: null }) {
  const uploads: {
    bucket: string
    path: string
    body: Uint8Array
    options: { contentType: string; cacheControl: string; upsert: boolean }
  }[] = []
  const storage: BaileysMediaStorage = {
    from(bucket: string) {
      return {
        upload: async (path, body, options) => {
          uploads.push({ bucket, path, body, options })
          return uploadResult
        },
      }
    },
  }
  return { storage, uploads }
}

function message(
  content: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): WAMessage {
  return {
    key: {
      remoteJid: '15551230000@s.whatsapp.net',
      id: '3EB0MEDIA1',
      fromMe: false,
    },
    message: content,
    messageTimestamp: 1700000000,
    ...overrides,
  } as unknown as WAMessage
}

const IMAGE = {
  imageMessage: {
    mimetype: 'image/jpeg',
    caption: 'Look at this',
    fileLength: 1234,
  },
}

beforeEach(() => {
  vi.clearAllMocks()
  downloadMediaMessage.mockResolvedValue(Buffer.from('image-bytes'))
})

describe('persistBaileysInboundMedia — non-media', () => {
  it('returns null for text, location and empty messages', async () => {
    const { storage, uploads } = fakeStorage()
    expect(
      await persistBaileysInboundMedia({
        message: message({ conversation: 'hello' }),
        accountId: ACCOUNT,
        storage,
      })
    ).toBeNull()
    expect(
      await persistBaileysInboundMedia({
        message: message({ locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }),
        accountId: ACCOUNT,
        storage,
      })
    ).toBeNull()
    expect(
      await persistBaileysInboundMedia({
        message: message({}),
        accountId: ACCOUNT,
        storage,
      })
    ).toBeNull()
    expect(uploads).toHaveLength(0)
    expect(downloadMediaMessage).not.toHaveBeenCalled()
  })

  it('skips our own echoes and non-person chats', async () => {
    const { storage, uploads } = fakeStorage()
    expect(
      await persistBaileysInboundMedia({
        message: message(IMAGE, {
          key: { remoteJid: '15551230000@s.whatsapp.net', id: 'echo', fromMe: true },
        }),
        accountId: ACCOUNT,
        storage,
      })
    ).toBeNull()
    expect(
      await persistBaileysInboundMedia({
        message: message(IMAGE, {
          key: { remoteJid: '120363000000000000@g.us', id: 'grp', fromMe: false },
        }),
        accountId: ACCOUNT,
        storage,
      })
    ).toBeNull()
    expect(
      await persistBaileysInboundMedia({
        message: message(IMAGE, {
          key: { remoteJid: 'status@broadcast', id: 'st', fromMe: false },
        }),
        accountId: ACCOUNT,
        storage,
      })
    ).toBeNull()
    expect(uploads).toHaveLength(0)
    expect(downloadMediaMessage).not.toHaveBeenCalled()
  })
})

describe('persistBaileysInboundMedia — success', () => {
  it('downloads, uploads to chat-media/inbound and returns a durable ref', async () => {
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
    })
    expect(downloadMediaMessage).toHaveBeenCalledWith(
      expect.objectContaining({ key: expect.objectContaining({ id: '3EB0MEDIA1' }) }),
      'buffer',
      {},
      undefined
    )
    expect(uploads).toHaveLength(1)
    expect(uploads[0]).toMatchObject({
      bucket: 'chat-media',
      path: `account-${ACCOUNT}/inbound/3EB0MEDIA1-image-1700000000.jpg`,
      options: { contentType: 'image/jpeg', cacheControl: '3600', upsert: true },
    })
    expect(Buffer.from(uploads[0].body).toString()).toBe('image-bytes')
    expect(result).toEqual({
      mediaUrl: `/api/media/chat-media/account-${ACCOUNT}/inbound/3EB0MEDIA1-image-1700000000.jpg`,
      mediaType: 'image/jpeg',
      fileName: null,
      contentText: 'Look at this',
      errorCode: null,
      errorTitle: null,
      errorDetails: null,
      placeholder: null,
    })
  })

  it('rewrites the same deterministic object on a redelivery (idempotent upsert)', async () => {
    const { storage, uploads } = fakeStorage()
    await persistBaileysInboundMedia({ message: message(IMAGE), accountId: ACCOUNT, storage })
    await persistBaileysInboundMedia({ message: message(IMAGE), accountId: ACCOUNT, storage })
    expect(uploads).toHaveLength(2)
    expect(uploads[0].path).toBe(uploads[1].path)
    expect(uploads.every((u) => u.options.upsert === true)).toBe(true)
  })

  it('uses the injected downloader (e.g. a session-bound wrapper) and accepts Uint8Array', async () => {
    const { storage, uploads } = fakeStorage()
    const download = vi.fn(async () => new Uint8Array([1, 2, 3]))
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      download,
    })
    expect(download).toHaveBeenCalledTimes(1)
    expect(downloadMediaMessage).not.toHaveBeenCalled()
    expect(result?.placeholder).toBeNull()
    expect(uploads[0].body.byteLength).toBe(3)
  })

  it('passes the download context (reupload/logger) through to Baileys', async () => {
    const { storage } = fakeStorage()
    const downloadContext = {
      reuploadRequest: vi.fn(),
      logger: {} as never,
    }
    await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      downloadContext,
    })
    expect(downloadMediaMessage).toHaveBeenCalledWith(
      expect.anything(),
      'buffer',
      {},
      downloadContext
    )
  })

  it('stores documents with filename fallback caption and voice notes as audio/ogg', async () => {
    const { storage, uploads } = fakeStorage()
    const doc = await persistBaileysInboundMedia({
      message: message({
        documentMessage: { fileName: 'invoice.pdf', mimetype: 'application/pdf' },
      }),
      accountId: ACCOUNT,
      storage,
    })
    expect(doc).toMatchObject({
      mediaType: 'application/pdf',
      fileName: 'invoice.pdf',
      contentText: 'invoice.pdf',
      placeholder: null,
    })
    expect(uploads[0].path).toBe(`account-${ACCOUNT}/inbound/3EB0MEDIA1-invoice.pdf`)

    const voice = await persistBaileysInboundMedia({
      message: message({ audioMessage: { ptt: true, fileLength: 100 } }),
      accountId: ACCOUNT,
      storage,
    })
    expect(voice).toMatchObject({ mediaType: 'audio/ogg', contentText: null, placeholder: null })
    expect(uploads[1].options.contentType).toBe('audio/ogg')
    expect(uploads[1].path.endsWith('.ogg')).toBe(true)
  })

  it('handles wrapped (ephemeral/view-once) media', async () => {
    const { storage } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message({
        viewOnceMessageV2: { message: IMAGE },
      }),
      accountId: ACCOUNT,
      storage,
    })
    expect(result).toMatchObject({
      mediaType: 'image/jpeg',
      contentText: 'Look at this',
      placeholder: null,
    })
  })
})

describe('persistBaileysInboundMedia — placeholders on failure', () => {
  it('skips downloading and uploading when the declared size exceeds 16 MB', async () => {
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message({
        documentMessage: {
          fileName: 'huge.zip',
          mimetype: 'application/pdf',
          fileLength: 16 * 1024 * 1024 + 1,
          caption: 'Big file',
        },
      }),
      accountId: ACCOUNT,
      storage,
    })
    expect(downloadMediaMessage).not.toHaveBeenCalled()
    expect(uploads).toHaveLength(0)
    expect(result).toMatchObject({
      mediaUrl: null,
      mediaType: null,
      fileName: 'huge.zip',
      contentText: 'Big file\n[document — file exceeds the 16 MB limit (16777217 bytes)]',
      placeholder: {
        errorCode: 413,
        errorTitle: 'Media too large',
      },
    })
  })

  it('rejects oversize downloads even when the declared size was small', async () => {
    downloadMediaMessage.mockResolvedValue(Buffer.alloc(16 * 1024 * 1024 + 1))
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
    })
    expect(uploads).toHaveLength(0)
    expect(result?.placeholder).toMatchObject({ errorCode: 413, errorTitle: 'Media too large' })
    expect(result?.contentText).toContain('[image — file exceeds the 16 MB limit')
  })

  it('rejects MIME types outside the chat-media allow-list before downloading', async () => {
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message({
        documentMessage: { fileName: 'archive.zip', mimetype: 'application/zip' },
      }),
      accountId: ACCOUNT,
      storage,
    })
    expect(downloadMediaMessage).not.toHaveBeenCalled()
    expect(uploads).toHaveLength(0)
    expect(result).toMatchObject({
      mediaUrl: null,
      placeholder: {
        errorCode: 415,
        errorTitle: 'Unsupported media type',
      },
    })
    expect(result?.placeholder?.contentText).toContain('application/zip')
  })

  it('turns a download/decrypt failure into a placeholder and logs a warning', async () => {
    downloadMediaMessage.mockRejectedValue(new Error('media expired'))
    const { storage, uploads } = fakeStorage()
    const logger = { warn: vi.fn() }
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      logger,
    })
    expect(uploads).toHaveLength(0)
    expect(result?.placeholder).toMatchObject({
      errorCode: 502,
      errorTitle: 'Media download failed',
    })
    expect(result?.placeholder?.contentText).toContain('media expired')
    expect(result?.contentText).toContain('[image — could not be downloaded (media expired)]')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[worker/media] download failed'),
      'media expired'
    )
  })

  it('treats an empty download as a failure', async () => {
    downloadMediaMessage.mockResolvedValue(Buffer.alloc(0))
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
    })
    expect(uploads).toHaveLength(0)
    expect(result?.placeholder).toMatchObject({ errorCode: 502 })
    expect(result?.placeholder?.contentText).toContain('empty media payload')
  })

  it('turns a storage upload error into a placeholder and logs a warning', async () => {
    const { storage } = fakeStorage({ error: { message: 'bucket rejected mime' } })
    const logger = { warn: vi.fn() }
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      logger,
    })
    expect(result).toMatchObject({
      mediaUrl: null,
      mediaType: null,
      placeholder: { errorCode: 502, errorTitle: 'Media storage failed' },
    })
    expect(result?.placeholder?.contentText).toContain('bucket rejected mime')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[worker/media] upload failed'),
      'bucket rejected mime'
    )
  })
})

describe('inspectBaileysMedia', () => {
  it('reads metadata without downloading', () => {
    expect(inspectBaileysMedia(message(IMAGE))).toMatchObject({
      kind: 'image',
      mimeType: 'image/jpeg',
      caption: 'Look at this',
    })
    expect(inspectBaileysMedia(message({ conversation: 'hi' }))).toBeNull()
  })
})

describe('worker media → event normalizer hand-off', () => {
  it('feeds the stored ref + MIME + caption into normalizeBaileysMessage', async () => {
    const { storage } = fakeStorage()
    const msg = message(IMAGE)
    const media = await persistBaileysInboundMedia({
      message: msg,
      accountId: ACCOUNT,
      storage,
    })
    const event = normalizeBaileysMessage(msg, {
      accountId: ACCOUNT,
      configOwnerUserId: 'user-1',
      media,
    })
    expect(event).toMatchObject({
      contentType: 'image',
      rawType: 'image',
      contentText: 'Look at this',
      mediaUrl: `/api/media/chat-media/account-${ACCOUNT}/inbound/3EB0MEDIA1-image-1700000000.jpg`,
      mediaType: 'image/jpeg',
      errorCode: null,
      errorTitle: null,
      errorDetails: null,
    })
  })

  it('feeds a failure placeholder into normalizeBaileysMessage error columns', async () => {
    downloadMediaMessage.mockRejectedValue(new Error('gone'))
    const { storage } = fakeStorage()
    const msg = message(IMAGE)
    const media = await persistBaileysInboundMedia({
      message: msg,
      accountId: ACCOUNT,
      storage,
    })
    const event = normalizeBaileysMessage(msg, {
      accountId: ACCOUNT,
      configOwnerUserId: 'user-1',
      media,
    })
    expect(event).toMatchObject({
      contentType: 'image',
      mediaUrl: null,
      mediaType: null,
      errorCode: 502,
      errorTitle: 'Media download failed',
    })
    expect(event?.contentText).toContain('[image — could not be downloaded (gone)]')
  })
})
