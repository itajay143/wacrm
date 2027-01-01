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
  buildBaileysMediaObjectName,
  buildBaileysMediaObjectPath,
  buildBaileysMediaRef,
  checkBaileysMediaSize,
  combineCaptionAndPlaceholder,
  defaultMediaCaption,
  isAllowedChatMediaMime,
  mediaInfoFromContent,
  mediaPlaceholder,
  toFiniteNumber,
  unwrapBaileysContent,
  type BaileysMediaFailureReason,
  type BaileysMediaInfo,
  type BaileysMediaPlaceholder,
} from '../src/lib/whatsapp/baileys-media'
import { isIgnoredInboundChatJid } from '../src/lib/whatsapp/jid'
import type { BaileysMediaResolution } from '../src/lib/whatsapp/baileys-events'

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

function defaultDownload(
  message: WAMessage,
  context?: DownloadMediaMessageContext
): Promise<Buffer> {
  return downloadMediaMessage(message, 'buffer', {}, context)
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

  let downloaded: Uint8Array | Buffer
  try {
    const download =
      args.download ??
      ((msg: WAMessage) => defaultDownload(msg, args.downloadContext))
    downloaded = await download(message)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    logger?.warn(`[worker/media] download failed for ${message?.key?.id ?? 'message'}:`, detail)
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

/** Media metadata for a message without downloading (used by normalizer/tests). */
export function inspectBaileysMedia(
  message: Pick<WAMessage, 'message'>
): BaileysMediaInfo | null {
  return mediaInfoFromContent(unwrapBaileysContent(message?.message))
}
