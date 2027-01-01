/**
 * Worker-side inbound media persistence for WhatsApp Web (Baileys).
 *
 * Baileys media is encrypted inside the message and downloadable only
 * with that message's keys (and WhatsApp's media URLs expire), so the
 * worker MUST persist inbound media at ingest — there is no Meta-style
 * media proxy to fall back on. For every media message this module:
 *
 *   1. unwraps the message content and extracts MIME / size / caption
 *      (shared rules in `src/lib/whatsapp/baileys-media.ts`),
 *   2. skips oversized (> 16 MB bucket cap) or non-allow-listed MIME
 *      files before downloading,
 *   3. downloads + decrypts via Baileys' `downloadMediaMessage`,
 *   4. uploads the bytes to private `chat-media/account-<id>/inbound/`
 *      under a deterministic object name (message key id prefix), so a
 *      redelivery overwrites the same object,
 *   5. returns the durable `/api/media/chat-media/...` ref + MIME +
 *      caption, or — on any failure — a readable placeholder + error
 *      columns (`error_code`/`error_title`/`error_details`).
 *
 * Never throws: the caller is the worker's inbound pipeline, and a
 * failed attachment must not drop the message itself.
 */

import { downloadMediaMessage } from 'baileys'
import type { DownloadMediaMessageContext, WAMessage } from 'baileys'

import {
  BAILEYS_MEDIA_BUCKET,
  BAILEYS_MEDIA_MAX_BYTES,
  buildBaileysMediaObjectName,
  buildBaileysMediaObjectPath,
  buildBaileysMediaRef,
  checkBaileysMediaSize,
  combineCaptionAndPlaceholder,
  defaultMediaCaption,
  isAllowedChatMediaMime,
  mediaInfoFromContent,
  mediaPlaceholder,
  mimeTypeForFileName,
  normalizeMimeType,
  toFiniteNumber,
  unwrapBaileysContent,
  type BaileysMediaFailureReason,
  type BaileysMediaPlaceholder,
} from '../src/lib/whatsapp/baileys-media'
import { isIgnoredInboundChatJid } from '../src/lib/whatsapp/jid'
import type { BaileysMediaResolution } from '../src/lib/whatsapp/baileys-events'
import {
  mediaOwnerMatchesAccount,
  parseMediaUrl,
  resolveMediaOwnerAccount,
} from '../src/lib/storage/media-ref'
import { pinnedFetch } from '../src/lib/webhooks/pinned-fetch'
import { explainBaileysErrorCode } from '../src/lib/whatsapp/baileys-errors'
import { TimeoutError, withTimeout } from './concurrency'
import { WorkerError } from './errors'

/** Minimal service-role Storage surface this needs (fakeable in tests). */
export interface BaileysMediaStorage {
  from(bucket: string): {
    upload(
      path: string,
      body: Uint8Array | Buffer,
      options: { contentType: string; cacheControl: string; upsert: boolean }
    ): Promise<{ error: { message: string } | null }>
  }
}

export interface BaileysMediaLogger {
  warn(message: string, ...args: unknown[]): void
}

export interface PersistBaileysMediaArgs {
  message: WAMessage
  accountId: string
  storage: BaileysMediaStorage
  /** Override the downloader (tests, or a session-bound wrapper). */
  download?: (message: WAMessage) => Promise<Uint8Array | Buffer>
  /** Passed to Baileys so expired media can be re-uploaded by the phone. */
  downloadContext?: DownloadMediaMessageContext
  logger?: BaileysMediaLogger
  /** Clock override for tests (unix ms). */
  now?: () => number
  /** Total download attempts including the first (default 1, no retry). */
  downloadAttempts?: number
  /** Per-attempt timeout in ms (default 0 = no timeout). */
  downloadTimeoutMs?: number
  /** Delay between download attempts in ms (default 0). */
  downloadRetryDelayMs?: number
  /** Test seam for retry backoff. */
  sleep?: (ms: number) => Promise<void>
}

export interface BaileysInboundMediaResult extends BaileysMediaResolution {
  /** Durable `/api/media/chat-media/...` ref, or null on placeholder. */
  mediaUrl: string | null
  mediaType: string | null
  fileName: string | null
  /** Caption, or caption + placeholder on failure. */
  contentText: string | null
  /** Same values as `placeholder.errorCode/Title/Details`, flattened so
   *  the result can be passed straight through as `ctx.media` to
   *  `normalizeBaileysMessage`. */
  errorCode: number | null
  errorTitle: string | null
  errorDetails: string | null
  placeholder: BaileysMediaPlaceholder | null
}

class MediaTooLargeError extends Error {
  constructor() {
    super(`media exceeds the ${BAILEYS_MEDIA_MAX_BYTES}-byte limit`)
    this.name = 'MediaTooLargeError'
  }
}

/**
 * Download through Baileys' stream mode and enforce the 16 MB bucket
 * cap while reading, so a missing/lying `fileLength` or a huge payload
 * cannot buffer unbounded memory before the size check.
 */
async function defaultDownload(
  message: WAMessage,
  context?: DownloadMediaMessageContext
): Promise<Buffer> {
  const stream = await downloadMediaMessage(message, 'stream', {}, context)
  if (Buffer.isBuffer(stream)) return stream
  if (stream instanceof Uint8Array) return Buffer.from(stream)
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of stream as AsyncIterable<Uint8Array | Buffer | string>) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.byteLength
      if (total > BAILEYS_MEDIA_MAX_BYTES) {
        throw new MediaTooLargeError()
      }
      chunks.push(buffer)
    }
  } catch (err) {
    try {
      ;(stream as { destroy?: () => void }).destroy?.()
    } catch {
      // stream already closed
    }
    throw err
  }
  return Buffer.concat(chunks, total)
}

/**
 * Persist one inbound Baileys message's media into `chat-media`.
 *
 * Returns null when the message carries no media (text, location,
 * interactive reply, …). For media it always returns a result: either
 * the stored media ref or a placeholder with error details.
 */
export async function persistBaileysInboundMedia(
  args: PersistBaileysMediaArgs
): Promise<BaileysInboundMediaResult | null> {
  const { message, accountId, storage, logger } = args
  const key = message?.key
  // Only customer media in 1:1 chats is persisted; our own echoes and
  // group/status/newsletter media are out of scope (same filter as the
  // event normalizer).
  if (key?.fromMe === true) return null
  if (isIgnoredInboundChatJid(key?.remoteJid ?? null)) return null
  const content = unwrapBaileysContent(message?.message)
  const info = mediaInfoFromContent(content)
  if (!info) return null

  const caption = defaultMediaCaption(info)
  const fail = (
    reason: BaileysMediaFailureReason,
    detail?: string | null
  ): BaileysInboundMediaResult => {
    const placeholder = mediaPlaceholder(info.rawType, reason, detail)
    return {
      mediaUrl: null,
      mediaType: null,
      fileName: info.fileName,
      contentText: combineCaptionAndPlaceholder(caption, placeholder.contentText),
      errorCode: placeholder.errorCode,
      errorTitle: placeholder.errorTitle,
      errorDetails: placeholder.errorDetails,
      placeholder,
    }
  }

  const mime = info.mimeType
  if (!mime || !isAllowedChatMediaMime(mime)) {
    return fail('unsupported_mime', mime ?? 'unknown')
  }

  const declaredSize = checkBaileysMediaSize(info.fileSize)
  if (!declaredSize.ok && declaredSize.reason === 'too_large') {
    return fail('too_large', `${info.fileSize} bytes`)
  }

  const download =
    args.download ??
    ((msg: WAMessage) => defaultDownload(msg, args.downloadContext))
  const attempts = Math.max(1, Math.floor(args.downloadAttempts ?? 1))
  const retryDelayMs = Math.max(0, args.downloadRetryDelayMs ?? 0)
  const sleep =
    args.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const messageIdLabel = message?.key?.id ?? 'message'
  let downloaded: Uint8Array | Buffer | null = null
  let downloadError: unknown = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      downloaded = await withTimeout(
        download(message),
        args.downloadTimeoutMs,
        'media download'
      )
      downloadError = null
      break
    } catch (err) {
      downloadError = err
      if (err instanceof MediaTooLargeError) break
      if (attempt < attempts) {
        const detail = err instanceof Error ? err.message : String(err)
        logger?.warn(
          `[worker/media] download attempt ${attempt}/${attempts} failed for ${messageIdLabel}; retrying:`,
          detail
        )
        if (retryDelayMs > 0) await sleep(retryDelayMs)
      }
    }
  }
  if (!downloaded) {
    const detail =
      downloadError instanceof Error
        ? downloadError.message
        : String(downloadError ?? 'unknown error')
    if (downloadError instanceof MediaTooLargeError) {
      return fail('too_large', `stream exceeded ${BAILEYS_MEDIA_MAX_BYTES} bytes`)
    }
    if (downloadError instanceof TimeoutError) {
      logger?.warn(`[worker/media] download timed out for ${messageIdLabel}:`, detail)
      return fail('download_failed', detail)
    }
    logger?.warn(`[worker/media] download failed for ${messageIdLabel}:`, detail)
    return fail('download_failed', detail)
  }

  const bytes = Buffer.isBuffer(downloaded) ? downloaded : Buffer.from(downloaded)
  if (bytes.byteLength === 0) {
    return fail('download_failed', 'empty media payload')
  }
  const measuredSize = checkBaileysMediaSize(bytes.byteLength)
  if (!measuredSize.ok) {
    return fail(
      measuredSize.reason === 'too_large' ? 'too_large' : 'download_failed',
      `${bytes.byteLength} bytes`
    )
  }

  const messageId = message?.key?.id?.trim() || 'media'
  const timestamp =
    toFiniteNumber(message?.messageTimestamp) ?? Math.floor((args.now?.() ?? Date.now()) / 1000)
  const objectName = buildBaileysMediaObjectName({
    messageId,
    kind: info.kind,
    mimeType: mime,
    fileName: info.fileName,
    timestamp,
  })
  const path = buildBaileysMediaObjectPath({ accountId, objectName })

  try {
    const { error } = await storage.from(BAILEYS_MEDIA_BUCKET).upload(path, bytes, {
      contentType: mime,
      cacheControl: '3600',
      upsert: true,
    })
    if (error) {
      logger?.warn(
        `[worker/media] upload failed for ${messageId} (${mime}):`,
        error.message
      )
      return fail('upload_failed', error.message)
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    logger?.warn(`[worker/media] upload threw for ${messageId} (${mime}):`, detail)
    return fail('upload_failed', detail)
  }

  return {
    mediaUrl: buildBaileysMediaRef(path),
    mediaType: mime,
    fileName: info.fileName,
    contentText: caption,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
    placeholder: null,
  }
}

// ============================================================
// Outbound media (Baileys send paths)
// ============================================================

export type OutboundMediaKind = 'image' | 'video' | 'document' | 'audio'

/** Per-kind outbound caps (mirrors the audit's Baileys media limits). */
export const OUTBOUND_MEDIA_MAX_BYTES: Record<OutboundMediaKind, number> = {
  image: 5 * 1024 * 1024,
  video: BAILEYS_MEDIA_MAX_BYTES,
  audio: BAILEYS_MEDIA_MAX_BYTES,
  document: BAILEYS_MEDIA_MAX_BYTES,
}

/** Minimal service-role Storage surface used to download stored media. */
export interface OutboundMediaStorage {
  from(bucket: string): {
    download(path: string): Promise<{
      data?: unknown
      error?: { message?: string } | null
    }>
  }
}

export interface LoadOutboundMediaArgs {
  accountId: string
  link: string
  kind: OutboundMediaKind
  storage?: OutboundMediaStorage | null
  /** Resolves a user-owned object's account for the ownership check. */
  lookupAccountForUser?: (userId: string) => Promise<string | null>
  /** Test seam replacing the pinned (SSRF-guarded) fetch. */
  fetchUrl?: (url: string, maxBytes: number) => Promise<Response>
}

export interface OutboundMediaResult {
  buffer: Buffer
  mimetype: string
  fileName: string | null
  source: 'storage' | 'url'
}

function defaultOutboundMime(kind: OutboundMediaKind): string {
  switch (kind) {
    case 'image':
      return 'image/jpeg'
    case 'video':
      return 'video/mp4'
    case 'audio':
      return 'audio/ogg'
    case 'document':
      return 'application/octet-stream'
  }
}

function outboundError(
  workerCode: WorkerError['code'],
  message: string,
  httpStatus: number,
  failureCode: number | undefined,
  detail: string,
  kind: 'media' | 'send' = 'media'
): WorkerError {
  const explained = explainBaileysErrorCode(failureCode, {
    detail,
    kind,
  })
  return new WorkerError(workerCode, message, httpStatus, {
    failure: {
      code: explained.code,
      title: explained.title,
      details: explained.details,
    },
    action: explained.action,
    retryable: explained.retryable,
  })
}

function invalidMediaError(message: string, detail: string): WorkerError {
  return outboundError('bad_request', message, 400, 400, detail)
}

function mediaTooLargeError(
  kind: OutboundMediaKind,
  limit: number,
  actual: number
): WorkerError {
  const message = `Media exceeds the ${kind} size limit (${limit} bytes)`
  return outboundError(
    'bad_request',
    message,
    400,
    413,
    `${actual} bytes exceeds the ${limit}-byte ${kind} limit`,
    'media'
  )
}

async function storageObjectToBuffer(data: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (
    data &&
    typeof data === 'object' &&
    'arrayBuffer' in data &&
    typeof (data as { arrayBuffer: unknown }).arrayBuffer === 'function'
  ) {
    const ab = await (data as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer()
    return Buffer.from(ab)
  }
  throw new Error('Unsupported media storage payload')
}

async function defaultFetchMediaUrl(
  url: string,
  maxBytes: number
): Promise<Response> {
  return pinnedFetch(
    url,
    { method: 'GET', redirect: 'manual' },
    { maxResponseBytes: maxBytes }
  )
}

function isTooLargeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const record = err as { name?: unknown; message?: unknown }
  return (
    record.name === 'ResponseTooLargeError' ||
    (typeof record.message === 'string' &&
      record.message.startsWith('Response is larger than'))
  )
}

/**
 * Resolve an outbound media link to bytes for a Baileys send.
 *
 * Stored refs (`/api/media/chat-media/...` and legacy public storage
 * URLs) are ownership-checked against `accountId` and downloaded with
 * the worker's service-role storage client. External http(s) URLs are
 * fetched through the app's SSRF-guarded pinned fetch (`redirect:
 * 'manual'`, public addresses only, size-capped stream) — never a bare
 * `fetch`.
 */
export async function loadOutboundMedia(
  args: LoadOutboundMediaArgs
): Promise<OutboundMediaResult> {
  const { accountId, kind } = args
  const link = typeof args.link === 'string' ? args.link.trim() : ''
  if (!link) {
    throw invalidMediaError('Media link is required', 'missing media link')
  }
  const limit = OUTBOUND_MEDIA_MAX_BYTES[kind]

  const ref = parseMediaUrl(link)
  if (ref) {
    const ownerAccount = await resolveMediaOwnerAccount(
      ref.owner,
      args.lookupAccountForUser ?? (async () => null)
    )
    if (!mediaOwnerMatchesAccount(ownerAccount, accountId)) {
      throw invalidMediaError(
        'Media object belongs to another account',
        'stored media ownership mismatch'
      )
    }
    if (!args.storage) {
      throw new WorkerError(
        'internal',
        'Worker media storage is not configured'
      )
    }
    let downloaded: { data?: unknown; error?: { message?: string } | null }
    try {
      downloaded = await args.storage.from(ref.bucket).download(ref.path)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw outboundError(
        'send_failed',
        `Failed to load media: ${detail}`,
        502,
        undefined,
        detail
      )
    }
    if (downloaded.error || !downloaded.data) {
      const detail = downloaded.error?.message ?? 'object not found'
      throw outboundError(
        'send_failed',
        `Failed to load media: ${detail}`,
        502,
        undefined,
        detail
      )
    }
    let buffer: Buffer
    try {
      buffer = await storageObjectToBuffer(downloaded.data)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw outboundError(
        'send_failed',
        `Failed to load media: ${detail}`,
        502,
        undefined,
        detail
      )
    }
    if (buffer.byteLength === 0) {
      throw outboundError(
        'send_failed',
        'Media file is empty',
        502,
        undefined,
        'empty media object'
      )
    }
    if (buffer.byteLength > limit) {
      throw mediaTooLargeError(kind, limit, buffer.byteLength)
    }
    const reportedType =
      downloaded.data &&
      typeof downloaded.data === 'object' &&
      typeof (downloaded.data as { type?: unknown }).type === 'string'
        ? normalizeMimeType((downloaded.data as { type: string }).type)
        : null
    const mimetype =
      reportedType && reportedType !== 'application/octet-stream'
        ? reportedType
        : (mimeTypeForFileName(ref.path) ?? defaultOutboundMime(kind))
    const storedName = (() => {
      const last = ref.path.split('/').pop() ?? ''
      try {
        return decodeURIComponent(last)
      } catch {
        return last
      }
    })()
    const fileName = kind === 'document' && storedName ? storedName : null
    return { buffer, mimetype, fileName, source: 'storage' }
  }

  let parsed: URL
  try {
    parsed = new URL(link)
  } catch {
    throw invalidMediaError(
      'Media link must be a stored media ref or an http(s) URL',
      'malformed media URL'
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw invalidMediaError(
      'Media link must be a stored media ref or an http(s) URL',
      `unsupported URL protocol ${parsed.protocol}`
    )
  }

  const fetchUrl = args.fetchUrl ?? defaultFetchMediaUrl
  let response: Response
  try {
    response = await fetchUrl(link, limit)
  } catch (err) {
    if (isTooLargeError(err)) {
      throw mediaTooLargeError(kind, limit, limit + 1)
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw outboundError(
      'send_failed',
      `Failed to fetch media: ${detail}`,
      502,
      undefined,
      detail
    )
  }
  if (response.status >= 300 && response.status < 400) {
    throw invalidMediaError(
      'Media URL redirected — only direct media links are allowed',
      `HTTP ${response.status} redirect`
    )
  }
  if (!response.ok) {
    throw outboundError(
      'send_failed',
      `Failed to fetch media (HTTP ${response.status})`,
      502,
      undefined,
      `HTTP ${response.status}`
    )
  }
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > limit) {
    throw mediaTooLargeError(kind, limit, declared)
  }
  let buffer: Buffer
  try {
    buffer = Buffer.from(await response.arrayBuffer())
  } catch (err) {
    if (isTooLargeError(err)) {
      throw mediaTooLargeError(kind, limit, limit + 1)
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw outboundError(
      'send_failed',
      `Failed to read media: ${detail}`,
      502,
      undefined,
      detail
    )
  }
  if (buffer.byteLength === 0) {
    throw outboundError(
      'send_failed',
      'Media file is empty',
      502,
      undefined,
      'empty media response'
    )
  }
  if (buffer.byteLength > limit) {
    throw mediaTooLargeError(kind, limit, buffer.byteLength)
  }
  const headerType = normalizeMimeType(response.headers.get('content-type'))
  const pathName = (() => {
    const last = parsed.pathname.split('/').pop() ?? ''
    try {
      return decodeURIComponent(last)
    } catch {
      return last
    }
  })()
  const mimetype =
    headerType && headerType !== 'application/octet-stream'
      ? headerType
      : (mimeTypeForFileName(pathName) ?? defaultOutboundMime(kind))
  const fileName = kind === 'document' && pathName ? pathName : null
  return { buffer, mimetype, fileName, source: 'url' }
}
