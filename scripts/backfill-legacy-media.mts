#!/usr/bin/env node
/**
 * Legacy Meta media backfill (Step 1 companion to migrate-cloud-api-data).
 *
 * Historical Cloud API messages store `messages.media_url =
 * /api/whatsapp/media/<mediaId>`. Meta deletes received media about 30
 * days after receipt, and the removal build keeps a read-only compat
 * proxy only while the account still holds a Meta access token.
 *
 * This script downloads every still-reachable legacy media file through
 * the Graph API (using the account's stored, encrypted access token),
 * uploads the bytes into the private `chat-media` bucket under a stable
 * account-scoped path, and rewrites both `messages.media_url` and
 * `message_templates.header_media_url` to the `/api/media/chat-media/...`
 * proxy URL. Media referenced by both a message and a template (or by
 * several templates) is downloaded and uploaded once per run.
 *
 * Safe by default: without `--apply` it only reports what would be
 * backfilled (counts per account, fresh vs likely expired, token
 * presence) and makes no network or storage calls.
 *
 * Pre-Step-5 only: the script needs `whatsapp_config.access_token`,
 * which `095_whatsapp_cloud_api_schema_drop.sql` drops. If that schema
 * drop has already been applied it exits with a clear "already past
 * Step 5" error instead of failing on missing columns.
 *
 * Idempotent: rewritten rows no longer match the legacy prefix, and
 * uploads use a stable path with upsert so a retried run overwrites
 * instead of duplicating. Files over the 16 MB bucket limit are skipped
 * and reported.
 *
 * Usage:
 *   node --experimental-strip-types scripts/backfill-legacy-media.mts
 *        [--apply] [--json] [--db-url=<url>] [--rollback-file=<path>]
 *
 * Requires for --apply:
 *   SUPABASE_DB_URL (or DATABASE_URL / --db-url)
 *   NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *   ENCRYPTION_KEY (or ENCRYPTION_KEYS)
 */

import pg from 'pg'
import { createClient } from '@supabase/supabase-js'
import { decrypt } from '../src/lib/whatsapp/encryption.ts'
import { mediaProxyUrl } from '../src/lib/storage/media-ref.ts'

/**
 * Refuse to run once the Step 5 schema drop (095) has removed the Meta
 * access token column this pre-095 backfill needs. Keeps post-Step-5
 * operator runs from failing with raw "column does not exist" SQL.
 */
export async function assertPreSchemaDropSchema(db: {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>
}): Promise<void> {
  const { rows } = await db.query(`
    SELECT COUNT(*)::int AS n
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'whatsapp_config'
       AND column_name = 'access_token'
  `)
  if (!rows?.[0] || Number(rows[0].n) === 0) {
    throw new Error(
      'Step 5 schema drop (095_whatsapp_cloud_api_schema_drop.sql) has already been applied — migrate:legacy-media is a pre-Step-5 script; nothing to backfill.',
    )
  }
}

// Legacy Meta Graph API media helpers. They lived in
// src/lib/whatsapp/legacy-meta-media.ts (deleted with the compat proxy
// route in the Step 5 schema drop) and are kept here because this
// pre-095 backfill script is the only remaining caller.
const GRAPH_BASE = 'https://graph.facebook.com/v21.0'
const META_MEDIA_ID = /^\d{1,32}$/
const META_MEDIA_HOST_SUFFIXES = ['.fbsbx.com', '.fbcdn.net', '.whatsapp.net']
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const LEGACY_META_MEDIA_MAX_BYTES = 100 * 1024 * 1024
const HEADERS_TIMEOUT_MS = 60_000
const STREAM_TIMEOUT_MS = 10 * 60_000
const MAX_REDIRECTS = 3

function isMetaMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return META_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function parseMetaMediaUrl(raw: string, base?: string): URL {
  let url: URL
  try {
    url = new URL(raw, base)
  } catch {
    throw new Error('Media URL is not a valid URL')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Media URL must be plain https')
  }
  if (!isMetaMediaHost(url.hostname)) {
    throw new Error(`Media URL host is not a Meta media host: ${url.hostname}`)
  }
  return url
}

async function getLegacyMetaMediaUrl(args: {
  mediaId: string
  accessToken: string
}): Promise<{ url: string; mimeType: string; fileSize: number | null }> {
  const { mediaId, accessToken } = args
  if (!META_MEDIA_ID.test(mediaId)) throw new Error('Invalid Meta media id')
  const response = await fetch(`${GRAPH_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Media fetch failed: ${response.status}`)
  }
  const data = (await response.json()) as {
    url?: string
    mime_type?: string
    file_size?: unknown
  }
  if (!data.url) throw new Error('Media URL not found in Meta response')
  const size = Number(data.file_size)
  return {
    url: data.url,
    mimeType: data.mime_type || 'application/octet-stream',
    fileSize: Number.isFinite(size) && size >= 0 ? size : null,
  }
}

function declaredContentLength(response: Response): number | null {
  const header = response.headers.get('content-length')
  if (header === null || header.trim() === '') return null
  const length = Number(header)
  return Number.isSafeInteger(length) && length >= 0 ? length : null
}

function capStreamBytes(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > maxBytes) {
        controller.error(new Error(`Media exceeds ${maxBytes} bytes`))
        return
      }
      controller.enqueue(chunk)
    },
  })
}

async function fetchLegacyMedia(
  downloadUrl: string,
  accessToken: string,
  signal: AbortSignal,
): Promise<Response> {
  let url = parseMetaMediaUrl(downloadUrl)
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'manual',
      signal,
    })
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location || redirects >= MAX_REDIRECTS) {
        throw new Error('Media download redirect could not be followed')
      }
      url = parseMetaMediaUrl(location, url.toString())
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Media download failed: ${response.status}`)
    }
    return response
  }
}

async function openLegacyMetaMediaStream(args: {
  downloadUrl: string
  accessToken: string
  maxBytes?: number
}): Promise<{
  stream: ReadableStream<Uint8Array>
  contentType: string
  contentLength: number | null
}> {
  const { accessToken, maxBytes = LEGACY_META_MEDIA_MAX_BYTES } = args
  const headersDeadline = new AbortController()
  const signal = AbortSignal.any([
    AbortSignal.timeout(STREAM_TIMEOUT_MS),
    headersDeadline.signal,
  ])
  const headersTimer = setTimeout(
    () => headersDeadline.abort(new DOMException('Media download timed out', 'TimeoutError')),
    HEADERS_TIMEOUT_MS,
  )

  let response: Response
  try {
    response = await fetchLegacyMedia(args.downloadUrl, accessToken, signal)
  } finally {
    clearTimeout(headersTimer)
  }

  const declared = declaredContentLength(response)
  if (declared !== null && declared > maxBytes) {
    await response.body?.cancel()
    throw new Error(`Media exceeds ${maxBytes} bytes`)
  }

  const body =
    response.body ??
    new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })

  return {
    stream: body.pipeThrough(capStreamBytes(maxBytes)),
    contentType: response.headers.get('content-type') || 'application/octet-stream',
    contentLength: response.headers.has('content-encoding') ? null : declared,
  }
}

const LEGACY_MEDIA_PREFIX = '/api/whatsapp/media/'
const MEDIA_RETENTION_DAYS = 30
export const CHAT_MEDIA_MAX_BYTES = 16 * 1024 * 1024

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/csv': 'csv',
}

export function parseArgs(argv: string[]) {
  const options = {
    apply: false,
    json: false,
    help: false,
    dbUrl: null as string | null,
    rollbackFile: null as string | null,
  }
  for (const arg of argv) {
    if (arg === '--apply') options.apply = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg.startsWith('--db-url=')) options.dbUrl = arg.slice('--db-url='.length)
    else if (arg.startsWith('--rollback-file=')) {
      options.rollbackFile = arg.slice('--rollback-file='.length)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return options
}

export function extractLegacyMediaId(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || !url.startsWith(LEGACY_MEDIA_PREFIX)) return null
  const id = url.slice(LEGACY_MEDIA_PREFIX.length).split(/[?#]/)[0]
  return /^\d{1,32}$/.test(id) ? id : null
}

export function mimeToExtension(mimeType: string | null | undefined): string {
  const normalized = String(mimeType ?? '').split(';')[0].trim().toLowerCase()
  return MIME_EXTENSIONS[normalized] ?? 'bin'
}

export function buildLegacyMediaPath(
  accountId: string,
  mediaId: string,
  mimeType: string | null | undefined,
): string {
  return `account-${accountId}/legacy-meta-${mediaId}.${mimeToExtension(mimeType)}`
}

export interface LegacyMediaCandidate {
  message_id: string
  media_url: string
  created_at: string | null
  account_id: string
  access_token: string | null
}

export interface LegacyTemplateMediaCandidate {
  template_id: string
  account_id: string
  name: string | null
  header_media_url: string
  created_at: string | null
  access_token: string | null
}

export interface CandidateMediaRow {
  media_url: string | null | undefined
  created_at: string | null
  access_token: string | null
  message_id?: string
  template_id?: string
  account_id?: string
}

export type CandidateClassification =
  | { action: 'skip'; reason: 'malformed_url' | 'no_meta_token' }
  | { action: 'attempt'; mediaId: string; reason: 'within_retention' | 'likely_expired' }

export function classifyCandidate(
  row: CandidateMediaRow,
  nowMs = Date.now(),
): CandidateClassification {
  const mediaId = extractLegacyMediaId(row.media_url)
  if (!mediaId) return { action: 'skip', reason: 'malformed_url' }
  if (!row.access_token) return { action: 'skip', reason: 'no_meta_token' }
  const created = row.created_at ? new Date(row.created_at).getTime() : NaN
  const ageDays = Number.isFinite(created)
    ? (nowMs - created) / (24 * 60 * 60 * 1000)
    : Infinity
  return {
    action: 'attempt',
    mediaId,
    reason: ageDays > MEDIA_RETENTION_DAYS ? 'likely_expired' : 'within_retention',
  }
}

export interface MediaDownload {
  mimeType: string
  bytes: Uint8Array
}

export interface BackfillDeps {
  db: {
    query: (
      text: string,
      values?: unknown[],
    ) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>
  }
  storage: {
    upload: (
      path: string,
      bytes: Uint8Array,
      opts: { contentType: string; upsert: boolean },
    ) => Promise<{ error: { message: string } | null }>
  }
  decryptToken: (ciphertext: string) => string
  fetchMedia: (args: {
    mediaId: string
    accessToken: string
    maxBytes: number
  }) => Promise<MediaDownload>
  apply: boolean
  nowMs?: number
}

export interface BackfillReport {
  applied: boolean
  generatedAt: string
  totalLegacyRows: number
  attempted: number
  backfilled: number
  skipped: {
    malformedUrl: number
    noMetaToken: number
    decryptFailed: number
  }
  failed: number
  tooLarge: number
  uploadFailed: number
  remainingLegacyRows: number
  totalLegacyTemplateRows: number
  templateAttempted: number
  templatesBackfilled: number
  remainingLegacyTemplateRows: number
  accounts: {
    account_id: string
    total: number
    within_retention: number
    older_than_retention: number
    has_token: boolean
  }[]
  errors: {
    message_id: string | null
    template_id?: string | null
    media_id: string | null
    reason: string
  }[]
  updates: { message_id: string; old_url: string; new_url: string }[]
  templateUpdates: { template_id: string; old_url: string; new_url: string }[]
}

async function collectStreamBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: 'too_large' }> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      return { ok: false, reason: 'too_large' }
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, bytes: out }
}

export async function defaultFetchMedia(args: {
  mediaId: string
  accessToken: string
  maxBytes: number
}): Promise<MediaDownload> {
  const info = await getLegacyMetaMediaUrl({
    mediaId: args.mediaId,
    accessToken: args.accessToken,
  })
  if (info.fileSize !== null && info.fileSize > args.maxBytes) {
    const err = new Error(`Media exceeds ${args.maxBytes} bytes`)
    ;(err as Error & { code?: string }).code = 'too_large'
    throw err
  }
  const { stream, contentType } = await openLegacyMetaMediaStream({
    downloadUrl: info.url,
    accessToken: args.accessToken,
    maxBytes: args.maxBytes,
  })
  const collected = await collectStreamBytes(stream, args.maxBytes)
  if (!collected.ok) {
    const err = new Error(`Media exceeds ${args.maxBytes} bytes`)
    ;(err as Error & { code?: string }).code = 'too_large'
    throw err
  }
  return {
    mimeType: contentType || info.mimeType || 'application/octet-stream',
    bytes: collected.bytes,
  }
}

function errorCode(err: unknown): string | null {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

type ResolvedMedia =
  | { ok: true; path: string; newUrl: string }
  | {
      ok: false
      kind: 'decrypt_failed' | 'too_large' | 'failed' | 'upload_failed'
      reason: string
    }

export async function backfillLegacyMedia(deps: BackfillDeps): Promise<BackfillReport> {
  const nowMs = deps.nowMs ?? Date.now()
  const { rows } = await deps.db.query(
    `SELECT m.id AS message_id, m.media_url, m.created_at, c.account_id, cfg.access_token
       FROM public.messages m
       JOIN public.conversations c ON c.id = m.conversation_id
       LEFT JOIN public.whatsapp_config cfg ON cfg.account_id = c.account_id
      WHERE m.media_url LIKE $1
      ORDER BY m.created_at NULLS FIRST, m.id`,
    [`${LEGACY_MEDIA_PREFIX}%`],
  )
  const { rows: templateRows } = await deps.db.query(
    `SELECT t.id AS template_id, t.account_id, t.name, t.header_media_url, t.created_at, cfg.access_token
       FROM public.message_templates t
       LEFT JOIN public.whatsapp_config cfg ON cfg.account_id = t.account_id
      WHERE t.header_media_url LIKE $1
      ORDER BY t.account_id, t.id`,
    [`${LEGACY_MEDIA_PREFIX}%`],
  )

  const report: BackfillReport = {
    applied: deps.apply,
    generatedAt: new Date(nowMs).toISOString(),
    totalLegacyRows: rows.length,
    attempted: 0,
    backfilled: 0,
    skipped: { malformedUrl: 0, noMetaToken: 0, decryptFailed: 0 },
    failed: 0,
    tooLarge: 0,
    uploadFailed: 0,
    remainingLegacyRows: rows.length,
    totalLegacyTemplateRows: templateRows.length,
    templateAttempted: 0,
    templatesBackfilled: 0,
    remainingLegacyTemplateRows: templateRows.length,
    accounts: [],
    errors: [],
    updates: [],
    templateUpdates: [],
  }

  const accountMap = new Map<
    string,
    { account_id: string; total: number; within_retention: number; older_than_retention: number; has_token: boolean }
  >()

  const mediaCache = new Map<string, ResolvedMedia>()

  const resolveMedia = async (
    accountId: string,
    mediaId: string,
    encryptedToken: string,
  ): Promise<ResolvedMedia> => {
    const cacheKey = `${accountId}:${mediaId}`
    const cached = mediaCache.get(cacheKey)
    if (cached) return cached

    let accessToken: string
    try {
      accessToken = deps.decryptToken(encryptedToken)
    } catch (err) {
      const resolved: ResolvedMedia = {
        ok: false,
        kind: 'decrypt_failed',
        reason: `decrypt_failed: ${err instanceof Error ? err.message : String(err)}`,
      }
      mediaCache.set(cacheKey, resolved)
      return resolved
    }

    let download: MediaDownload
    try {
      download = await deps.fetchMedia({
        mediaId,
        accessToken,
        maxBytes: CHAT_MEDIA_MAX_BYTES,
      })
    } catch (err) {
      const resolved: ResolvedMedia =
        errorCode(err) === 'too_large'
          ? { ok: false, kind: 'too_large', reason: 'too_large' }
          : {
              ok: false,
              kind: 'failed',
              reason: err instanceof Error ? err.message : String(err),
            }
      mediaCache.set(cacheKey, resolved)
      return resolved
    }

    const path = buildLegacyMediaPath(accountId, mediaId, download.mimeType)
    const uploaded = await deps.storage.upload(path, download.bytes, {
      contentType: download.mimeType,
      upsert: true,
    })
    if (uploaded.error) {
      const resolved: ResolvedMedia = {
        ok: false,
        kind: 'upload_failed',
        reason: `upload_failed: ${uploaded.error.message}`,
      }
      mediaCache.set(cacheKey, resolved)
      return resolved
    }

    const resolved: ResolvedMedia = {
      ok: true,
      path,
      newUrl: mediaProxyUrl('chat-media', path),
    }
    mediaCache.set(cacheKey, resolved)
    return resolved
  }

  const recordFailure = (
    resolved: Extract<ResolvedMedia, { ok: false }>,
    target: { message_id?: string; template_id?: string },
    mediaId: string | null,
  ) => {
    if (resolved.kind === 'decrypt_failed') report.skipped.decryptFailed += 1
    else if (resolved.kind === 'too_large') report.tooLarge += 1
    else if (resolved.kind === 'upload_failed') report.uploadFailed += 1
    else report.failed += 1
    report.errors.push({
      message_id: target.message_id ?? null,
      template_id: target.template_id ?? null,
      media_id: mediaId,
      reason: resolved.reason,
    })
  }

  for (const row of rows as unknown as LegacyMediaCandidate[]) {
    const bucket = accountMap.get(row.account_id) ?? {
      account_id: row.account_id,
      total: 0,
      within_retention: 0,
      older_than_retention: 0,
      has_token: Boolean(row.access_token),
    }
    bucket.total += 1
    if (bucket.has_token !== Boolean(row.access_token)) bucket.has_token = true
    const classification = classifyCandidate(row, nowMs)
    if (classification.action === 'attempt') {
      if (classification.reason === 'within_retention') bucket.within_retention += 1
      else bucket.older_than_retention += 1
    }
    accountMap.set(row.account_id, bucket)

    if (classification.action === 'skip') {
      if (classification.reason === 'malformed_url') report.skipped.malformedUrl += 1
      else report.skipped.noMetaToken += 1
      continue
    }

    report.attempted += 1
    if (!deps.apply) continue

    const resolved = await resolveMedia(row.account_id, classification.mediaId, row.access_token!)
    if (!resolved.ok) {
      recordFailure(resolved, { message_id: row.message_id }, classification.mediaId)
      continue
    }
    report.updates.push({
      message_id: row.message_id,
      old_url: row.media_url,
      new_url: resolved.newUrl,
    })
  }

  for (const row of templateRows as unknown as LegacyTemplateMediaCandidate[]) {
    const classification = classifyCandidate(
      {
        media_url: row.header_media_url,
        created_at: row.created_at,
        access_token: row.access_token,
      },
      nowMs,
    )
    if (classification.action === 'skip') {
      if (classification.reason === 'malformed_url') report.skipped.malformedUrl += 1
      else report.skipped.noMetaToken += 1
      continue
    }

    report.templateAttempted += 1
    if (!deps.apply) continue

    const resolved = await resolveMedia(row.account_id, classification.mediaId, row.access_token!)
    if (!resolved.ok) {
      recordFailure(resolved, { template_id: row.template_id }, classification.mediaId)
      continue
    }
    report.templateUpdates.push({
      template_id: row.template_id,
      old_url: row.header_media_url,
      new_url: resolved.newUrl,
    })
  }

  report.accounts = [...accountMap.values()].sort((a, b) =>
    a.account_id.localeCompare(b.account_id),
  )

  if (deps.apply && (report.updates.length > 0 || report.templateUpdates.length > 0)) {
    await deps.db.query('BEGIN')
    try {
      let updated = 0
      for (const update of report.updates) {
        const res = await deps.db.query(
          `UPDATE public.messages SET media_url = $1 WHERE id = $2 AND media_url = $3`,
          [update.new_url, update.message_id, update.old_url],
        )
        updated += res.rowCount ?? 0
      }
      for (const update of report.templateUpdates) {
        const res = await deps.db.query(
          `UPDATE public.message_templates SET header_media_url = $1 WHERE id = $2 AND header_media_url = $3`,
          [update.new_url, update.template_id, update.old_url],
        )
        updated += res.rowCount ?? 0
      }
      const expected = report.updates.length + report.templateUpdates.length
      if (updated !== expected) {
        throw new Error(`Expected to update ${expected} row(s), updated ${updated}`)
      }
      await deps.db.query('COMMIT')
      report.backfilled = report.updates.length
      report.templatesBackfilled = report.templateUpdates.length
    } catch (err) {
      await deps.db.query('ROLLBACK').catch(() => {})
      throw err
    }
  }

  if (deps.apply) {
    const { rows: remaining } = await deps.db.query(
      `SELECT COUNT(*)::int AS n FROM public.messages WHERE media_url LIKE $1`,
      [`${LEGACY_MEDIA_PREFIX}%`],
    )
    report.remainingLegacyRows = Number(remaining[0]?.n ?? 0)
    const { rows: remainingTemplates } = await deps.db.query(
      `SELECT COUNT(*)::int AS n FROM public.message_templates WHERE header_media_url LIKE $1`,
      [`${LEGACY_MEDIA_PREFIX}%`],
    )
    report.remainingLegacyTemplateRows = Number(remainingTemplates[0]?.n ?? 0)
  }

  return report
}

export function buildMediaRollbackSql(
  updates: { message_id: string; old_url: string; new_url: string }[],
  generatedAt: string,
  templateUpdates: { template_id: string; old_url: string; new_url: string }[] = [],
): string {
  const lit = (value: string) => `'${value.replace(/'/g, "''")}'`
  const lines = [
    '-- Rollback for scripts/backfill-legacy-media.mts --apply',
    `-- Generated at ${generatedAt}`,
    'BEGIN;',
    ...updates.map(
      (u) =>
        `UPDATE public.messages SET media_url = ${lit(u.old_url)} WHERE id = ${lit(u.message_id)} AND media_url = ${lit(u.new_url)};`,
    ),
    ...templateUpdates.map(
      (u) =>
        `UPDATE public.message_templates SET header_media_url = ${lit(u.old_url)} WHERE id = ${lit(u.template_id)} AND header_media_url = ${lit(u.new_url)};`,
    ),
    'COMMIT;',
    '',
  ]
  return lines.join('\n')
}

export function summarizeBackfill(report: BackfillReport): string {
  const lines: string[] = []
  lines.push(`Legacy Meta media backfill — ${report.applied ? 'APPLIED' : 'DRY RUN (no writes)'}`)
  lines.push(`Legacy media rows: ${report.totalLegacyRows}`)
  lines.push(`Attempted: ${report.attempted}`)
  lines.push(`Backfilled: ${report.backfilled}`)
  lines.push(`Skipped: malformed=${report.skipped.malformedUrl}, no_token=${report.skipped.noMetaToken}, decrypt_failed=${report.skipped.decryptFailed}`)
  lines.push(`Failed: ${report.failed}, too_large=${report.tooLarge}, upload_failed=${report.uploadFailed}`)
  lines.push(`Remaining legacy rows: ${report.remainingLegacyRows}`)
  const totalTemplates = report.totalLegacyTemplateRows ?? 0
  const templateAttempted = report.templateAttempted ?? 0
  const templatesBackfilled = report.templatesBackfilled ?? 0
  const remainingTemplates = report.remainingLegacyTemplateRows ?? 0
  lines.push(
    `Legacy template media rows: ${totalTemplates} (attempted=${templateAttempted}, backfilled=${templatesBackfilled}, remaining=${remainingTemplates})`,
  )
  lines.push('')
  lines.push('Per account:')
  for (const acct of report.accounts) {
    lines.push(
      `  - ${acct.account_id}: total=${acct.total} fresh=${acct.within_retention} expired=${acct.older_than_retention} has_token=${acct.has_token}`,
    )
  }
  if (report.errors.length > 0) {
    lines.push('')
    lines.push('Errors / skips:')
    for (const e of report.errors) {
      const target = e.template_id
        ? `template ${e.template_id}`
        : `message ${e.message_id ?? '?'}`
      lines.push(`  - ${target} media ${e.media_id ?? '?'}: ${e.reason}`)
    }
  }
  if (!report.applied) {
    lines.push('')
    lines.push('Dry run: nothing was downloaded, uploaded or written. Re-run with --apply to backfill.')
  }
  return lines.join('\n')
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} must be set`)
  return value
}

async function main(): Promise<number> {
  let options: ReturnType<typeof parseArgs>
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    console.error(
      'Usage: node --experimental-strip-types scripts/backfill-legacy-media.mts [--apply] [--json] [--db-url=<url>] [--rollback-file=<path>]',
    )
    return 2
  }
  if (options.help) {
    console.log(
      'Usage: node --experimental-strip-types scripts/backfill-legacy-media.mts [--apply] [--json] [--db-url=<url>] [--rollback-file=<path>]',
    )
    return 0
  }
  const dbUrl =
    options.dbUrl ||
    process.env.SUPABASE_DB_URL?.trim() ||
    process.env.DATABASE_URL?.trim()
  if (!dbUrl) {
    console.error('SUPABASE_DB_URL (or DATABASE_URL / --db-url) must be set')
    return 2
  }
  if (options.rollbackFile && !options.apply) {
    console.error('--rollback-file requires --apply')
    return 2
  }

  const client = new pg.Client({ connectionString: dbUrl })
  await client.connect()
  try {
    await assertPreSchemaDropSchema({
      query: (text, values) => client.query(text, values),
    })
    const storage = options.apply
      ? createClient(
          requiredEnv('NEXT_PUBLIC_SUPABASE_URL'),
          requiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
          { auth: { persistSession: false, autoRefreshToken: false } },
        ).storage.from('chat-media')
      : {
          upload: async () => ({ error: null }),
        }

    const report = await backfillLegacyMedia({
      db: {
        query: (text, values) => client.query(text, values),
      },
      storage: {
        upload: (path, bytes, opts) =>
          storage.upload(path, Buffer.from(bytes), {
            contentType: opts.contentType,
            upsert: opts.upsert,
          }) as unknown as Promise<{ error: { message: string } | null }>,
      },
      decryptToken: (ciphertext) => decrypt(ciphertext),
      fetchMedia: defaultFetchMedia,
      apply: options.apply,
    })

    if (options.apply && options.rollbackFile) {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(
        options.rollbackFile,
        buildMediaRollbackSql(report.updates, report.generatedAt, report.templateUpdates),
        'utf8',
      )
      if (!options.json) console.log(`Rollback SQL written to ${options.rollbackFile}`)
    }

    if (options.json) console.log(JSON.stringify(report, null, 2))
    else console.log(summarizeBackfill(report))
    return 0
  } finally {
    await client.end()
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href

if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    (err) => {
      console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err))
      process.exitCode = 1
    },
  )
}
