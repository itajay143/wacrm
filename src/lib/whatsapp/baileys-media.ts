/**
 * Shared WhatsApp Web (Baileys) media helpers.
 *
 * Baileys media is encrypted inside the message and can only be
 * downloaded with that message's keys, so the worker downloads the
 * bytes at ingest and stores them in the private `chat-media` bucket
 * (the same bucket the Meta mirror writes to). These helpers are the
 * provider-neutral rules for that path, shared by the worker
 * (`worker/media.ts`) and the app-side normalizer (`baileys-events.ts`):
 *
 *   - content unwrapping + MIME/size/caption extraction,
 *   - the `chat-media` MIME allow-list (mirrors migration 039/023),
 *   - the 16 MB bucket cap,
 *   - deterministic object naming/paths and durable `/api/media/...` refs,
 *   - placeholder text + error columns when media cannot be persisted.
 *
 * Pure and dependency-free (only `extensionForMime` + `mediaProxyUrl`),
 * so it runs in tests, the worker and the Next server alike.
 */

import { extensionForMime } from '../media/filename'
import { mediaProxyUrl } from '../storage/media-ref'

/** 16 MB — matches the `chat-media` bucket `file_size_limit` (migrations 023/039). */
export const BAILEYS_MEDIA_MAX_BYTES = 16 * 1024 * 1024

export const BAILEYS_MEDIA_BUCKET = 'chat-media' as const
export const BAILEYS_MEDIA_FOLDER = 'inbound' as const

/**
 * The `chat-media` bucket's `allowed_mime_types` after migration 039
 * (which widened migration 023's list with the inbound-only types
 * WhatsApp can hand us). Storage enforces this list for the service
 * role too, so media outside it must become a placeholder instead of a
 * doomed upload.
 */
export const CHAT_MEDIA_ALLOWED_MIME_TYPES: readonly string[] = [
  // Images
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  // Videos
  'video/mp4',
  'video/3gpp',
  'video/3gp',
  'video/quicktime',
  // Documents
  'application/pdf',
  'application/vnd.ms-powerpoint',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  // Audio (voice notes and shared audio)
  'audio/ogg',
  'audio/mpeg',
  'audio/aac',
  'audio/mp4',
  'audio/amr',
  'audio/opus',
]

const ALLOWED_MIME_SET = new Set(CHAT_MEDIA_ALLOWED_MIME_TYPES)

/** Common client spellings folded onto the bucket's canonical MIME types. */
const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
}

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  '3gp': 'video/3gpp',
  '3gpp': 'video/3gpp',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  amr: 'audio/amr',
}

/** Message-wrapper fields Baileys' `normalizeMessageContent` unwraps. */
const WRAPPER_FIELDS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'documentWithCaptionMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'editedMessage',
  'groupMentionedMessage',
  'botInvokeMessage',
  'lottieStickerMessage',
  'associatedChildMessage',
  'pollCreationOptionImageMessage',
  'pollCreationMessageV4',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'limitSharingMessage',
  'questionMessage',
  'botForwardedMessage',
  'questionReplyMessage',
  'newsletterAdminProfileMessage',
  'spoilerMessage',
  'newsletterAdminProfileStatusMessage',
  'newsletterScheduledMessage',
  'acp2SettingMessage',
  'audioStickerMessage',
  'botGroupParticipantMessage',
  'audioStickerPackMessage',
  'forwardedInteractiveA2UiMessage',
] as const

type MessageRecord = Record<string, unknown>

function asRecord(value: unknown): MessageRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as MessageRecord)
    : null
}

/**
 * Strip Baileys' future-proof wrappers (disappearing, view-once,
 * document-with-caption, device-sent, …), up to five levels — the same
 * unwrapping `normalizeMessageContent` does, without importing Baileys
 * into app bundles.
 */
export function unwrapBaileysContent(
  content: unknown
): MessageRecord | null {
  let current = asRecord(content)
  for (let i = 0; i < 5 && current; i++) {
    let wrapper: MessageRecord | null = null
    for (const field of WRAPPER_FIELDS) {
      const candidate = asRecord(current[field])
      if (candidate && candidate.message !== undefined) {
        wrapper = candidate
        break
      }
    }
    if (!wrapper) {
      const deviceSent = asRecord(current.deviceSentMessage)
      if (deviceSent && deviceSent.message !== undefined) wrapper = deviceSent
    }
    if (!wrapper) break
    current = asRecord(wrapper.message)
  }
  return current
}

/**
 * The message-content field that is set, e.g. `imageMessage` or
 * `extendedTextMessage` — mirrors Baileys' `getContentType`.
 */
export function getBaileysContentKey(
  content: MessageRecord | null | undefined
): string | null {
  if (!content) return null
  for (const key of Object.keys(content)) {
    if (
      (key === 'conversation' || key.includes('Message')) &&
      key !== 'senderKeyDistributionMessage' &&
      key !== 'fastRatchetKeySenderKeyDistributionMessage' &&
      content[key] !== null &&
      content[key] !== undefined
    ) {
      return key
    }
  }
  return null
}

/** Coerce a proto `Long | number | string` to a finite number, or null. */
export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (value && typeof value === 'object') {
    const maybe = value as { toNumber?: () => number; low?: number; high?: number }
    if (typeof maybe.toNumber === 'function') {
      const parsed = maybe.toNumber()
      return Number.isFinite(parsed) ? parsed : null
    }
  }
  return null
}

/**
 * Lower-case a MIME type and drop its parameters, so
 * `audio/ogg; codecs=opus` matches the bucket's allow-list as plain
 * `audio/ogg`. Returns null for anything unusable.
 */
export function normalizeMimeType(value?: string | null): string | null {
  if (!value) return null
  const base = value.split(';')[0].trim().toLowerCase()
  if (!base.includes('/')) return null
  return MIME_ALIASES[base] ?? base
}

export type BaileysMediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker'
export type BaileysMediaContentType = 'image' | 'video' | 'audio' | 'document'

export interface BaileysMediaInfo {
  /** Baileys content kind (sticker kept distinct). */
  kind: BaileysMediaKind
  /** The `messages.content_type` value stored on the row (stickers → image). */
  contentType: BaileysMediaContentType
  /** Conversation-preview label: image, video, audio, document or sticker. */
  rawType: string
  /** MIME as declared by the message (normalized base), or null. */
  declaredMimeType: string | null
  /** The MIME the stored object will carry (declared → filename → kind default). */
  mimeType: string | null
  fileName: string | null
  caption: string | null
  fileSize: number | null
  /** True for a push-to-talk voice note (`audioMessage.ptt`). */
  isVoiceNote: boolean
  seconds: number | null
  pageCount: number | null
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function mimeFromFileName(fileName: string | null): string | null {
  if (!fileName) return null
  const base = fileName.split(/[\\/]/).pop() ?? ''
  const match = /\.([a-zA-Z0-9]+)$/.exec(base)
  if (!match) return null
  return MIME_BY_EXTENSION[match[1].toLowerCase()] ?? null
}

/**
 * Guess the MIME type of a stored media file from its filename extension
 * (or null when unknown). Used by the worker's outbound media loader when
 * storage does not report a content type.
 */
export function mimeTypeForFileName(fileName: string | null | undefined): string | null {
  const mime = mimeFromFileName(textOrNull(fileName))
  return mime ? normalizeMimeType(mime) : null
}

function defaultMimeForKind(kind: BaileysMediaKind): string | null {
  switch (kind) {
    case 'image':
      return 'image/jpeg'
    case 'sticker':
      return 'image/webp'
    case 'video':
      return 'video/mp4'
    case 'audio':
      return 'audio/ogg'
    case 'document':
      return null
  }
}

/**
 * Extract media metadata from an already-unwrapped message content.
 * Returns null when the content is not a media message.
 */
export function mediaInfoFromContent(
  content: MessageRecord | null | undefined
): BaileysMediaInfo | null {
  const unwrapped = unwrapBaileysContent(content)
  if (!unwrapped) return null
  const key = getBaileysContentKey(unwrapped)
  if (!key) return null

  const spec: Record<
    string,
    { kind: BaileysMediaKind; contentType: BaileysMediaContentType; rawType: string }
  > = {
    imageMessage: { kind: 'image', contentType: 'image', rawType: 'image' },
    videoMessage: { kind: 'video', contentType: 'video', rawType: 'video' },
    audioMessage: { kind: 'audio', contentType: 'audio', rawType: 'audio' },
    documentMessage: { kind: 'document', contentType: 'document', rawType: 'document' },
    stickerMessage: { kind: 'sticker', contentType: 'image', rawType: 'sticker' },
  }
  const entry = spec[key]
  if (!entry) return null
  const payload = asRecord(unwrapped[key]) ?? {}

  const declaredMimeType = normalizeMimeType(
    typeof payload.mimetype === 'string' ? payload.mimetype : null
  )
  const fileName =
    entry.kind === 'document'
      ? textOrNull(payload.fileName) ?? textOrNull(payload.title)
      : null
  // A generic `application/octet-stream` declaration carries no type
  // information; a known filename extension is a better guess.
  const meaningfulDeclared =
    declaredMimeType && declaredMimeType !== 'application/octet-stream'
      ? declaredMimeType
      : null
  const mimeType =
    meaningfulDeclared ?? mimeFromFileName(fileName) ?? defaultMimeForKind(entry.kind)
  const caption =
    entry.kind === 'document'
      ? textOrNull(payload.caption)
      : entry.kind === 'sticker' || entry.kind === 'audio'
        ? null
        : textOrNull(payload.caption)

  return {
    kind: entry.kind,
    contentType: entry.contentType,
    rawType: entry.rawType,
    declaredMimeType,
    mimeType,
    fileName,
    caption,
    fileSize: toFiniteNumber(payload.fileLength),
    isVoiceNote: entry.kind === 'audio' && payload.ptt === true,
    seconds: toFiniteNumber(payload.seconds),
    pageCount: toFiniteNumber(payload.pageCount),
  }
}

/** Caption stored as `content_text`: a document falls back to its filename (mirrors the Meta path). */
export function defaultMediaCaption(info: BaileysMediaInfo): string | null {
  if (info.kind === 'document') return info.caption ?? info.fileName ?? null
  return info.caption ?? null
}

/** True when the MIME is on the `chat-media` bucket's allow-list. */
export function isAllowedChatMediaMime(
  mimeType: string | null | undefined
): boolean {
  const normalized = normalizeMimeType(mimeType)
  return normalized !== null && ALLOWED_MIME_SET.has(normalized)
}

export interface MediaSizeCheck {
  ok: boolean
  reason?: 'too_large' | 'invalid'
}

/** Check a byte count (declared or measured) against the 16 MB bucket cap. */
export function checkBaileysMediaSize(
  bytes: number | null | undefined
): MediaSizeCheck {
  if (bytes === null || bytes === undefined) return { ok: true }
  if (!Number.isFinite(bytes) || bytes < 0) return { ok: false, reason: 'invalid' }
  if (bytes > BAILEYS_MEDIA_MAX_BYTES) return { ok: false, reason: 'too_large' }
  return { ok: true }
}

/**
 * Deterministic object name inside `chat-media/account-<id>/inbound/`.
 * Prefixed with the message key id so a redelivery rewrites the same
 * object instead of orphaning a copy. Rules match `buildMediaPath`
 * (safe `[A-Za-z0-9_-]`, basename capped at 40 chars, lower-case
 * extension) so paths look identical to Meta-mirrored media.
 */
export function buildBaileysMediaObjectName(args: {
  messageId: string
  kind: string
  mimeType: string | null
  fileName?: string | null
  timestamp?: number | string | null
}): string {
  const { messageId, kind, mimeType, fileName, timestamp } = args
  const ext = extensionForMime(mimeType).toLowerCase()
  const safeId =
    messageId.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) ||
    'media'
  const rawStem = (fileName ?? '')
    .split(/[\\/]/)
    .pop()!
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const stamp = String(timestamp ?? '').replace(/\D/g, '')
  const fallbackStem = stamp ? `${kind}-${stamp}` : kind
  const stemBudget = Math.max(1, 39 - safeId.length - 1)
  const stem = (rawStem || fallbackStem).slice(0, stemBudget)
  const base = `${safeId}-${stem}`.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'file'
  return `${base}.${ext}`
}

/** Account-scoped object path, mirroring `buildMediaPath(accountId, name, null, 'inbound')`. */
export function buildBaileysMediaObjectPath(args: {
  accountId: string
  objectName: string
}): string {
  return `account-${args.accountId}/${BAILEYS_MEDIA_FOLDER}/${args.objectName}`
}

/** Durable browser URL for a stored inbound object (`/api/media/chat-media/...`). */
export function buildBaileysMediaRef(path: string): string {
  return mediaProxyUrl(BAILEYS_MEDIA_BUCKET, path)
}

export type BaileysMediaFailureReason =
  | 'too_large'
  | 'unsupported_mime'
  | 'download_failed'
  | 'upload_failed'
  | 'missing_media'

export interface BaileysMediaPlaceholder {
  /** Visible placeholder stored as `messages.content_text`. */
  contentText: string
  /** Persisted to `messages.error_code` (migration 042 columns). */
  errorCode: number
  errorTitle: string
  errorDetails: string
}

const PLACEHOLDER_SPEC: Record<
  BaileysMediaFailureReason,
  { short: string; code: number; title: string; details: string }
> = {
  too_large: {
    short: 'file exceeds the 16 MB limit',
    code: 413,
    title: 'Media too large',
    details: 'The file is larger than the 16 MB chat-media limit and was not saved.',
  },
  unsupported_mime: {
    short: 'unsupported file type',
    code: 415,
    title: 'Unsupported media type',
    details: 'The file type is not on the chat-media allow-list and was not saved.',
  },
  download_failed: {
    short: 'could not be downloaded',
    code: 502,
    title: 'Media download failed',
    details:
      'WhatsApp media could not be downloaded or decrypted; the original may have expired.',
  },
  upload_failed: {
    short: 'could not be saved',
    code: 502,
    title: 'Media storage failed',
    details: 'The downloaded media could not be stored in chat-media.',
  },
  missing_media: {
    short: 'media missing',
    code: 400,
    title: 'Media missing',
    details: 'The message carried no downloadable media payload.',
  },
}

/**
 * Readable placeholder + error columns for media that could not be
 * persisted (oversize, unsupported MIME, download/upload failure).
 * Mirrors the existing `[Unsupported message type: …]` fallback so the
 * inbox never shows an empty bubble for a media message.
 */
export function mediaPlaceholder(
  kind: string,
  reason: BaileysMediaFailureReason,
  detail?: string | null
): BaileysMediaPlaceholder {
  const spec = PLACEHOLDER_SPEC[reason]
  const suffix = detail?.trim() ? ` (${detail.trim()})` : ''
  return {
    contentText: `[${kind} — ${spec.short}${suffix}]`,
    errorCode: spec.code,
    errorTitle: spec.title,
    errorDetails: detail?.trim()
      ? `${spec.details} (${detail.trim()})`
      : spec.details,
  }
}

/** Keep a caption when the media itself became a placeholder. */
export function combineCaptionAndPlaceholder(
  caption: string | null | undefined,
  placeholderText: string
): string {
  const trimmed = caption?.trim()
  return trimmed ? `${trimmed}\n${placeholderText}` : placeholderText
}
