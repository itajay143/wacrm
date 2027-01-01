import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WAMessage } from 'baileys'

const downloadMediaMessage = vi.hoisted(() => vi.fn())

vi.mock('baileys', () => ({
  downloadMediaMessage,
}))

import {
  OUTBOUND_MEDIA_MAX_BYTES,
  loadOutboundMedia,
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
      'stream',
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
      'stream',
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

  it('streams the media download and concatenates chunks under the cap', async () => {
    const destroy = vi.fn()
    const stream = {
      destroy,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('image-')
        yield Buffer.from('bytes')
      },
    }
    downloadMediaMessage.mockResolvedValue(stream)
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
    })
    expect(downloadMediaMessage).toHaveBeenCalledWith(
      expect.anything(),
      'stream',
      {},
      undefined
    )
    expect(uploads).toHaveLength(1)
    expect(Buffer.from(uploads[0].body).toString()).toBe('image-bytes')
    expect(result?.placeholder).toBeNull()
    expect(destroy).not.toHaveBeenCalled()
  })

  it('aborts a stream that exceeds the cap before buffering the whole file', async () => {
    const destroy = vi.fn()
    const stream = {
      destroy,
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(8 * 1024 * 1024)
        yield Buffer.alloc(8 * 1024 * 1024 + 1)
      },
    }
    downloadMediaMessage.mockResolvedValue(stream)
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
    })
    expect(uploads).toHaveLength(0)
    expect(destroy).toHaveBeenCalled()
    expect(result?.placeholder).toMatchObject({
      errorCode: 413,
      errorTitle: 'Media too large',
    })
    expect(result?.contentText).toContain('stream exceeded')
  })

  it('turns a mid-stream failure into a download_failed placeholder', async () => {
    const destroy = vi.fn()
    const stream = {
      destroy,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('partial')
        throw new Error('stream broke')
      },
    }
    downloadMediaMessage.mockResolvedValue(stream)
    const { storage, uploads } = fakeStorage()
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
    })
    expect(uploads).toHaveLength(0)
    expect(destroy).toHaveBeenCalled()
    expect(result?.placeholder).toMatchObject({
      errorCode: 502,
      errorTitle: 'Media download failed',
    })
    expect(result?.placeholder?.contentText).toContain('stream broke')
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

describe('loadOutboundMedia', () => {
  const OTHER_ACCOUNT = '99999999-8888-7777-6666-555555555555'
  const USER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

  function fakeDownloadStorage(result?: {
    data?: unknown
    error?: { message?: string } | null
  }) {
    const downloads: Array<{ bucket: string; path: string }> = []
    const storage = {
      from(bucket: string) {
        return {
          download: async (path: string) => {
            downloads.push({ bucket, path })
            if (result) return result
            return {
              data: {
                type: 'application/pdf',
                arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
              },
              error: null,
            }
          },
        }
      },
    }
    return { storage, downloads }
  }

  it('downloads a stored chat-media ref owned by the account', async () => {
    const { storage, downloads } = fakeDownloadStorage()
    const result = await loadOutboundMedia({
      accountId: ACCOUNT,
      kind: 'document',
      link: `/api/media/chat-media/account-${ACCOUNT}/inbound/doc.pdf`,
      storage,
    })
    expect(downloads).toEqual([
      { bucket: 'chat-media', path: `account-${ACCOUNT}/inbound/doc.pdf` },
    ])
    expect(result.source).toBe('storage')
    expect(result.mimetype).toBe('application/pdf')
    expect(result.fileName).toBe('doc.pdf')
    expect(result.buffer.toString('hex')).toBe('01020304')
  })

  it('rejects stored media owned by another account', async () => {
    const { storage, downloads } = fakeDownloadStorage()
    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'document',
        link: `/api/media/chat-media/account-${OTHER_ACCOUNT}/inbound/doc.pdf`,
        storage,
      })
    ).rejects.toMatchObject({
      code: 'bad_request',
      message: expect.stringContaining('another account'),
    })
    expect(downloads).toEqual([])
  })

  it('checks user-owned objects through the profile lookup', async () => {
    const { storage } = fakeDownloadStorage()
    const link = `/api/media/flow-media/${USER_ID}/file.pdf`
    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'document',
        link,
        storage,
        lookupAccountForUser: async () => OTHER_ACCOUNT,
      })
    ).rejects.toMatchObject({ code: 'bad_request' })
    const result = await loadOutboundMedia({
      accountId: ACCOUNT,
      kind: 'document',
      link,
      storage,
      lookupAccountForUser: async () => ACCOUNT,
    })
    expect(result.source).toBe('storage')
  })

  it('fails clearly when storage is missing or the download errors', async () => {
    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'image',
        link: `/api/media/chat-media/account-${ACCOUNT}/inbound/x.jpg`,
        storage: null,
      })
    ).rejects.toMatchObject({ code: 'internal' })

    const { storage } = fakeDownloadStorage({
      data: null,
      error: { message: 'object not found' },
    })
    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'image',
        link: `/api/media/chat-media/account-${ACCOUNT}/inbound/x.jpg`,
        storage,
      })
    ).rejects.toMatchObject({
      code: 'send_failed',
      failure: { code: 500, title: 'WhatsApp send failed' },
    })
  })

  it('fetches external URLs through the injected pinned fetch and infers MIME', async () => {
    const fetchUrl = vi.fn(async () => {
      return new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { 'content-type': 'image/png; charset=binary' },
      })
    })
    const result = await loadOutboundMedia({
      accountId: ACCOUNT,
      kind: 'image',
      link: 'https://cdn.example.com/path/pic.png',
      fetchUrl,
    })
    expect(fetchUrl).toHaveBeenCalledWith(
      'https://cdn.example.com/path/pic.png',
      OUTBOUND_MEDIA_MAX_BYTES.image
    )
    expect(result).toMatchObject({
      source: 'url',
      mimetype: 'image/png',
      fileName: null,
    })
    expect(result.buffer.toString('hex')).toBe('090807')
  })

  it('rejects redirects, non-OK responses, bad protocols and empty payloads', async () => {
    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'image',
        link: 'https://cdn.example.com/a.png',
        fetchUrl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/x' } }),
      })
    ).rejects.toMatchObject({ code: 'bad_request', failure: { code: 400 } })

    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'image',
        link: 'https://cdn.example.com/a.png',
        fetchUrl: async () => new Response('nope', { status: 404 }),
      })
    ).rejects.toMatchObject({ code: 'send_failed' })

    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'image',
        link: 'ftp://cdn.example.com/a.png',
        fetchUrl: async () => new Response('x'),
      })
    ).rejects.toMatchObject({ code: 'bad_request' })

    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'image',
        link: 'https://cdn.example.com/a.png',
        fetchUrl: async () => new Response(new Uint8Array(0), { status: 200 }),
      })
    ).rejects.toMatchObject({ code: 'send_failed' })

    await expect(
      loadOutboundMedia({
        accountId: ACCOUNT,
        kind: 'image',
        link: '   ',
      })
    ).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('enforces per-kind size caps (image 5 MB, others 16 MB)', async () => {
    const declared = await loadOutboundMedia({
      accountId: ACCOUNT,
      kind: 'image',
      link: 'https://cdn.example.com/big.png',
      fetchUrl: async () =>
        new Response(new Uint8Array([1]), {
          status: 200,
          headers: { 'content-length': String(OUTBOUND_MEDIA_MAX_BYTES.image + 1) },
        }),
    }).catch((e: unknown) => e)
    expect(declared).toMatchObject({
      code: 'bad_request',
      failure: { code: 413, title: 'Message too large' },
    })

    const bytes = Buffer.alloc(OUTBOUND_MEDIA_MAX_BYTES.image + 1, 1)
    const measured = await loadOutboundMedia({
      accountId: ACCOUNT,
      kind: 'image',
      link: 'https://cdn.example.com/big.png',
      fetchUrl: async () => new Response(bytes, { status: 200 }),
    }).catch((e: unknown) => e)
    expect(measured).toMatchObject({
      code: 'bad_request',
      failure: { code: 413 },
    })
  })

  it('uses the URL filename for documents and falls back by kind when MIME is unknown', async () => {
    const result = await loadOutboundMedia({
      accountId: ACCOUNT,
      kind: 'document',
      link: 'https://cdn.example.com/files/contract.pdf',
      fetchUrl: async () =>
        new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
    })
    expect(result).toMatchObject({
      mimetype: 'application/pdf',
      fileName: 'contract.pdf',
    })
  })
})

describe('persistBaileysInboundMedia — download retries and timeouts', () => {
  it('retries a transient download failure and succeeds', async () => {
    downloadMediaMessage
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(Buffer.from('recovered-bytes'))
    const { storage, uploads } = fakeStorage()
    const logger = { warn: vi.fn() }
    const sleep = vi.fn(async () => {})
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      logger,
      downloadAttempts: 3,
      downloadRetryDelayMs: 25,
      sleep,
    })
    expect(downloadMediaMessage).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(25)
    expect(uploads).toHaveLength(1)
    expect(Buffer.from(uploads[0].body).toString()).toBe('recovered-bytes')
    expect(result?.placeholder).toBeNull()
    expect(result?.mediaUrl).toContain('3EB0MEDIA1-image-1700000000.jpg')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('download attempt 1/3 failed'),
      'connection reset'
    )
  })

  it('keeps placeholder semantics after exhausting all attempts', async () => {
    downloadMediaMessage.mockRejectedValue(new Error('still offline'))
    const { storage, uploads } = fakeStorage()
    const logger = { warn: vi.fn() }
    const sleep = vi.fn(async () => {})
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      logger,
      downloadAttempts: 3,
      downloadRetryDelayMs: 10,
      sleep,
    })
    expect(downloadMediaMessage).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
    expect(uploads).toHaveLength(0)
    expect(result?.placeholder).toMatchObject({
      errorCode: 502,
      errorTitle: 'Media download failed',
    })
    expect(result?.placeholder?.contentText).toContain('still offline')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[worker/media] download failed'),
      'still offline'
    )
  })

  it('does not retry an oversized stream', async () => {
    const destroy = vi.fn()
    const stream = {
      destroy,
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(16 * 1024 * 1024 + 1)
      },
    }
    downloadMediaMessage.mockResolvedValue(stream)
    const { storage } = fakeStorage()
    const sleep = vi.fn(async () => {})
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      downloadAttempts: 3,
      downloadRetryDelayMs: 10,
      sleep,
    })
    expect(downloadMediaMessage).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
    expect(result?.placeholder).toMatchObject({
      errorCode: 413,
      errorTitle: 'Media too large',
    })
  })

  it('turns a hung download into a download_failed placeholder after the timeout', async () => {
    downloadMediaMessage.mockImplementation(() => new Promise(() => {}))
    const { storage, uploads } = fakeStorage()
    const logger = { warn: vi.fn() }
    const result = await persistBaileysInboundMedia({
      message: message(IMAGE),
      accountId: ACCOUNT,
      storage,
      logger,
      downloadAttempts: 1,
      downloadTimeoutMs: 10,
    })
    expect(uploads).toHaveLength(0)
    expect(result?.placeholder).toMatchObject({
      errorCode: 502,
      errorTitle: 'Media download failed',
    })
    expect(result?.placeholder?.contentText).toContain('timed out')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('download timed out'),
      expect.stringContaining('timed out after 10ms')
    )
  })
})
