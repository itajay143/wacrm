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
 * account-scoped path, and rewrites `messages.media_url` to the
 * `/api/media/chat-media/...` proxy URL.
 *
 * Safe by default: without `--apply` it only reports what would be
 * backfilled (counts per account, fresh vs likely expired, token
 * decryptability) and makes no network or storage calls.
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
import {
  getLegacyMetaMediaUrl,
  openLegacyMetaMediaStream,
} from '../src/lib/whatsapp/legacy-meta-media.ts'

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

export type CandidateClassification =
  | { action: 'skip'; reason: 'malformed_url' | 'no_meta_token' }
  | { action: 'attempt'; mediaId: string; reason: 'within_retention' | 'likely_expired' }

export function classifyCandidate(
  row: LegacyMediaCandidate,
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
  accounts: {
    account_id: string
    total: number
    within_retention: number
    older_than_retention: number
    has_token: boolean
  }[]
  errors: { message_id: string; media_id: string | null; reason: string }[]
  updates: { message_id: string; old_url: string; new_url: string }[]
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
    accounts: [],
    errors: [],
    updates: [],
  }

  const accountMap = new Map<
    string,
    { account_id: string; total: number; within_retention: number; older_than_retention: number; has_token: boolean }
  >()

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

    let accessToken: string
    try {
      accessToken = deps.decryptToken(row.access_token!)
    } catch (err) {
      report.skipped.decryptFailed += 1
      report.errors.push({
        message_id: row.message_id,
        media_id: classification.mediaId,
        reason: `decrypt_failed: ${err instanceof Error ? err.message : String(err)}`,
      })
      continue
    }

    let download: MediaDownload
    try {
      download = await deps.fetchMedia({
        mediaId: classification.mediaId,
        accessToken,
        maxBytes: CHAT_MEDIA_MAX_BYTES,
      })
    } catch (err) {
      if (errorCode(err) === 'too_large') {
        report.tooLarge += 1
        report.errors.push({
          message_id: row.message_id,
          media_id: classification.mediaId,
          reason: 'too_large',
        })
      } else {
        report.failed += 1
        report.errors.push({
          message_id: row.message_id,
          media_id: classification.mediaId,
          reason: err instanceof Error ? err.message : String(err),
        })
      }
      continue
    }

    const path = buildLegacyMediaPath(row.account_id, classification.mediaId, download.mimeType)
    const uploaded = await deps.storage.upload(path, download.bytes, {
      contentType: download.mimeType,
      upsert: true,
    })
    if (uploaded.error) {
      report.uploadFailed += 1
      report.errors.push({
        message_id: row.message_id,
        media_id: classification.mediaId,
        reason: `upload_failed: ${uploaded.error.message}`,
      })
      continue
    }

    report.updates.push({
      message_id: row.message_id,
      old_url: row.media_url,
      new_url: mediaProxyUrl('chat-media', path),
    })
  }

  report.accounts = [...accountMap.values()].sort((a, b) =>
    a.account_id.localeCompare(b.account_id),
  )

  if (deps.apply && report.updates.length > 0) {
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
      if (updated !== report.updates.length) {
        throw new Error(
          `Expected to update ${report.updates.length} message row(s), updated ${updated}`,
        )
      }
      await deps.db.query('COMMIT')
      report.backfilled = updated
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
  }

  return report
}

export function buildMediaRollbackSql(
  updates: { message_id: string; old_url: string; new_url: string }[],
  generatedAt: string,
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
      lines.push(`  - message ${e.message_id} media ${e.media_id ?? '?'}: ${e.reason}`)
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
        buildMediaRollbackSql(report.updates, report.generatedAt),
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
