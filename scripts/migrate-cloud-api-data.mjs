#!/usr/bin/env node
/**
 * Cloud API → WhatsApp Web data-preservation migration (Step 1).
 *
 * Converts the database rows that only made sense under Meta Cloud API
 * so the removal build (Baileys-only) can run against existing data:
 *
 *   1. message_templates: APPROVED source='meta' rows → local template
 *      contract (source='local', Meta lifecycle columns cleared).
 *      Non-APPROVED legacy rows are archived as status='DISABLED'
 *      (source stays 'meta' so the history remains visible).
 *   2. whatsapp_config: provider rows still on 'cloud_api' flip to
 *      'baileys'. Every other column — including `status` — is kept.
 *   3. flow_run_events: payload.meta_message_id is dual-written to
 *      payload.provider_message_id (legacy key kept for dual-read).
 *   4. Reports (no mutation): BSUID-only contacts that Baileys cannot
 *      address, and legacy `/api/whatsapp/media/<id>` rows for the
 *      compat-window / media-backfill script.
 *
 * Safe by default: without `--apply` the script only reads and prints
 * the plan. With `--apply` every write runs in one transaction with
 * before/after row-count verification; nothing is deleted or dropped.
 * Re-running is a no-op (idempotent).
 *
 * Usage:
 *   node scripts/migrate-cloud-api-data.mjs [--apply] [--json]
 *        [--db-url=<postgres url>] [--rollback-file=<path>]
 *
 * Connection string: --db-url, else SUPABASE_DB_URL, else DATABASE_URL.
 * Take a pg_dump backup before --apply:
 *   pg_dump "$SUPABASE_DB_URL" --format=custom --file=wacrm-pre-cloud-api-removal.dump
 */

import pg from 'pg'

const LEGACY_MEDIA_PREFIX = '/api/whatsapp/media/'
const MEDIA_RETENTION_DAYS = 30

export function parseArgs(argv) {
  const options = {
    apply: false,
    json: false,
    help: false,
    dbUrl: null,
    rollbackFile: null,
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

/**
 * Classify a `message_templates` row that still carries source='meta'.
 * Returns:
 *   'convert'  — APPROVED row becomes a local template
 *   'archive'  — any other active status becomes DISABLED
 *   'skip'     — already local, already DISABLED, or non-meta source
 */
export function classifyTemplateRow(row) {
  if (row.source !== 'meta') return 'skip'
  if (row.status === 'APPROVED') return 'convert'
  if (row.status === 'DISABLED') return 'skip'
  return 'archive'
}

export function isMediaHeaderMissingUrl(row) {
  return (
    (row.header_type === 'image' ||
      row.header_type === 'video' ||
      row.header_type === 'document') &&
    !String(row.header_media_url ?? '').trim()
  )
}

export function planTemplates(rows) {
  const convert = []
  const archive = []
  const mediaHeaderMissingUrl = []
  for (const row of rows) {
    const action = classifyTemplateRow(row)
    if (action === 'convert') {
      convert.push(row)
      if (isMediaHeaderMissingUrl(row)) mediaHeaderMissingUrl.push(row)
    } else if (action === 'archive') {
      archive.push(row)
    }
  }
  return { convert, archive, mediaHeaderMissingUrl }
}

export function isLegacyMediaUrl(url) {
  return typeof url === 'string' && url.startsWith(LEGACY_MEDIA_PREFIX)
}

export function extractLegacyMediaId(url) {
  if (!isLegacyMediaUrl(url)) return null
  const id = url.slice(LEGACY_MEDIA_PREFIX.length).split(/[?#]/)[0]
  return /^\d{1,32}$/.test(id) ? id : null
}

export function classifyLegacyMediaRow(row, nowMs = Date.now()) {
  const mediaId = extractLegacyMediaId(row.media_url)
  if (!mediaId) return { action: 'skip', reason: 'malformed_url' }
  if (!row.has_meta_token) return { action: 'skip', reason: 'no_meta_token' }
  const created = row.created_at ? new Date(row.created_at).getTime() : NaN
  const ageDays = Number.isFinite(created)
    ? (nowMs - created) / (24 * 60 * 60 * 1000)
    : Infinity
  if (ageDays > MEDIA_RETENTION_DAYS) {
    return { action: 'attempt', reason: 'likely_expired', mediaId }
  }
  return { action: 'attempt', reason: 'within_retention', mediaId }
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL'
  if (value instanceof Date) {
    return `'${value.toISOString().replace(/'/g, "''")}'`
  }
  return `'${String(value).replace(/'/g, "''")}'`
}

function sqlJsonb(value) {
  if (value === null || value === undefined) return 'NULL'
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return `${sqlLiteral(text)}::jsonb`
}

export function buildRollbackSql(snapshot) {
  const lines = []
  lines.push('-- Rollback for scripts/migrate-cloud-api-data.mjs --apply')
  lines.push(`-- Generated at ${snapshot.generatedAt}`)
  lines.push('-- Restores the exact pre-migration values captured in the run.')
  lines.push('BEGIN;')
  for (const cfg of snapshot.configs) {
    lines.push(
      `UPDATE public.whatsapp_config SET provider = ${sqlLiteral(cfg.provider)} WHERE account_id = ${sqlLiteral(cfg.account_id)};`,
    )
  }
  for (const tpl of snapshot.convertedTemplates) {
    lines.push(
      `UPDATE public.message_templates SET source = 'meta', status = 'APPROVED', ` +
        `meta_template_id = ${sqlLiteral(tpl.meta_template_id)}, ` +
        `quality_score = ${sqlLiteral(tpl.quality_score)}, ` +
        `rejection_reason = ${sqlLiteral(tpl.rejection_reason)}, ` +
        `submission_error = ${sqlLiteral(tpl.submission_error)}, ` +
        `last_submitted_at = ${sqlLiteral(tpl.last_submitted_at)}, ` +
        `header_handle = ${sqlLiteral(tpl.header_handle)}, ` +
        `sample_values = ${sqlJsonb(tpl.sample_values)} ` +
        `WHERE id = ${sqlLiteral(tpl.id)};`,
    )
  }
  for (const tpl of snapshot.archivedTemplates) {
    lines.push(
      `UPDATE public.message_templates SET status = ${sqlLiteral(tpl.status)} WHERE id = ${sqlLiteral(tpl.id)};`,
    )
  }
  if (snapshot.flowEventIds.length > 0) {
    const ids = snapshot.flowEventIds.map(sqlLiteral).join(', ')
    lines.push(
      `UPDATE public.flow_run_events SET payload = payload - 'provider_message_id' WHERE id IN (${ids});`,
    )
  }
  lines.push('COMMIT;')
  lines.push('')
  return lines.join('\n')
}

export function summarizeReport(report) {
  const lines = []
  const mode = report.applied ? 'APPLIED' : 'DRY RUN (no writes)'
  lines.push(`Cloud API data migration — ${mode}`)
  lines.push(`Database: ${report.database}`)
  lines.push('')
  lines.push('Planned/landed changes:')
  lines.push(
    `  whatsapp_config.provider → baileys: ${report.configs.planned} row(s)` +
      (report.applied ? ` (${report.configs.updated} updated)` : ''),
  )
  lines.push(
    `  message_templates meta → local (APPROVED): ${report.templates.convert} row(s)` +
      (report.applied ? ` (${report.templates.converted} converted)` : ''),
  )
  lines.push(
    `  message_templates meta → DISABLED (other statuses): ${report.templates.archive} row(s)` +
      (report.applied ? ` (${report.templates.archived} archived)` : ''),
  )
  lines.push(
    `  flow_run_events provider_message_id backfill: ${report.flowEvents.planned} row(s)` +
      (report.applied ? ` (${report.flowEvents.updated} updated)` : ''),
  )
  if (report.templates.mediaHeaderMissingUrl.length > 0) {
    lines.push('')
    lines.push(
      `Warnings — APPROVED media-header templates converted without header_media_url (${report.templates.mediaHeaderMissingUrl.length}):`,
    )
    for (const row of report.templates.mediaHeaderMissingUrl) {
      lines.push(
        `  - ${row.id} (${row.account_id}) ${row.name} [${row.header_type}] — set header_media_url before sending`,
      )
    }
  }
  lines.push('')
  lines.push('Reports (no mutation):')
  lines.push(
    `  BSUID-only contacts: ${report.bsuidContacts.total} (${report.bsuidContacts.withCandidateMatch} account-scoped candidate match(es))`,
  )
  for (const row of report.bsuidContacts.rows) {
    lines.push(
      `  - ${row.id} (${row.account_id}) ${row.name ?? '(no name)'} wa_user_id=${row.wa_user_id}` +
        (row.candidate_contact_id ? ` candidate=${row.candidate_contact_id}` : ''),
    )
  }
  lines.push(
    `  Legacy media rows (/api/whatsapp/media/*): ${report.legacyMedia.total} ` +
      `(${report.legacyMedia.withinRetention} within ~30-day retention, ` +
      `${report.legacyMedia.olderThanRetention} older, ` +
      `${report.legacyMedia.withoutToken} without a Meta token)`,
  )
  for (const acct of report.legacyMedia.accounts) {
    lines.push(
      `  - account ${acct.account_id}: ${acct.total} row(s), ${acct.within_retention} fresh, ` +
        `${acct.older_than_retention} expired, has_meta_token=${acct.has_meta_token}`,
    )
  }
  lines.push('')
  lines.push('Row counts (before → after):')
  for (const [table, counts] of Object.entries(report.rowCounts)) {
    lines.push(`  ${table}: ${counts.before} → ${counts.after}`)
  }
  if (report.verification) {
    lines.push('')
    lines.push('Verification:')
    for (const check of report.verification) {
      lines.push(`  [${check.ok ? 'OK' : 'FAIL'}] ${check.name}: ${check.detail}`)
    }
  }
  if (!report.applied) {
    lines.push('')
    lines.push('Dry run: nothing was written. Re-run with --apply to migrate.')
  }
  return lines.join('\n')
}

async function tableCounts(client) {
  const tables = [
    'whatsapp_config',
    'message_templates',
    'messages',
    'contacts',
    'flow_run_events',
  ]
  const out = {}
  for (const table of tables) {
    const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM public.${table}`)
    out[table] = rows[0].n
  }
  return out
}

async function loadBsuidContacts(client) {
  const { rows } = await client.query(`
    SELECT b.id, b.account_id, b.name, b.wa_user_id, b.wa_username,
           (SELECT c.id
              FROM public.contacts c
             WHERE c.account_id = b.account_id
               AND c.id <> b.id
               AND b.wa_username IS NOT NULL
               AND lower(c.wa_username) = lower(b.wa_username)
               AND (COALESCE(c.phone, '') <> '' OR c.wa_jid IS NOT NULL OR c.wa_lid IS NOT NULL)
             ORDER BY c.id
             LIMIT 1) AS candidate_contact_id
      FROM public.contacts b
     WHERE COALESCE(b.phone, '') = ''
       AND b.wa_jid IS NULL
       AND b.wa_lid IS NULL
       AND b.wa_user_id IS NOT NULL
       AND b.wa_user_id <> ''
     ORDER BY b.account_id, b.id
  `)
  return rows
}

async function loadLegacyMediaReport(client) {
  const { rows: accounts } = await client.query(`
    SELECT c.account_id,
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE m.created_at >= now() - ($1 || ' days')::interval)::int AS within_retention,
           COUNT(*) FILTER (WHERE m.created_at < now() - ($1 || ' days')::interval)::int AS older_than_retention,
           bool_or(cfg.access_token IS NOT NULL) AS has_meta_token
      FROM public.messages m
      JOIN public.conversations c ON c.id = m.conversation_id
      LEFT JOIN public.whatsapp_config cfg ON cfg.account_id = c.account_id
     WHERE m.media_url LIKE $2
     GROUP BY c.account_id
     ORDER BY c.account_id
  `, [String(MEDIA_RETENTION_DAYS), `${LEGACY_MEDIA_PREFIX}%`])
  const total = accounts.reduce((sum, a) => sum + a.total, 0)
  const withinRetention = accounts.reduce((sum, a) => sum + a.within_retention, 0)
  const olderThanRetention = accounts.reduce((sum, a) => sum + a.older_than_retention, 0)
  const withoutToken = accounts
    .filter((a) => !a.has_meta_token)
    .reduce((sum, a) => sum + a.total, 0)
  return { total, withinRetention, olderThanRetention, withoutToken, accounts }
}

function redactDbUrl(url) {
  try {
    const parsed = new URL(url)
    if (parsed.password) parsed.password = '***'
    return parsed.toString()
  } catch {
    return '(configured)'
  }
}

export async function runMigration({ client, apply, nowMs = Date.now() }) {
  await client.query('BEGIN')
  try {
    const beforeCounts = await tableCounts(client)

    const configQuery = apply
      ? `SELECT account_id, provider FROM public.whatsapp_config WHERE provider <> 'baileys' FOR UPDATE`
      : `SELECT account_id, provider FROM public.whatsapp_config WHERE provider <> 'baileys'`
    const { rows: configs } = await client.query(configQuery)

    const templateQuery = apply
      ? `SELECT id, account_id, name, language, status, source, header_type, header_media_url,
                meta_template_id, quality_score, rejection_reason, submission_error,
                last_submitted_at, header_handle, sample_values
           FROM public.message_templates
          WHERE source = 'meta'
          FOR UPDATE`
      : `SELECT id, account_id, name, language, status, source, header_type, header_media_url,
                meta_template_id, quality_score, rejection_reason, submission_error,
                last_submitted_at, header_handle, sample_values
           FROM public.message_templates
          WHERE source = 'meta'`
    const { rows: templateRows } = await client.query(templateQuery)
    const templatePlan = planTemplates(templateRows)

    const eventQuery = apply
      ? `SELECT id FROM public.flow_run_events
          WHERE payload ? 'meta_message_id'
            AND COALESCE(payload->>'meta_message_id', '') <> ''
            AND (NOT (payload ? 'provider_message_id') OR payload->'provider_message_id' = 'null'::jsonb)
          FOR UPDATE`
      : `SELECT id FROM public.flow_run_events
          WHERE payload ? 'meta_message_id'
            AND COALESCE(payload->>'meta_message_id', '') <> ''
            AND (NOT (payload ? 'provider_message_id') OR payload->'provider_message_id' = 'null'::jsonb)`
    const { rows: flowEvents } = await client.query(eventQuery)

    let updatedConfigs = 0
    let convertedTemplates = 0
    let archivedTemplates = 0
    let updatedFlowEvents = 0

    if (apply) {
      if (configs.length > 0) {
        const result = await client.query(
          `UPDATE public.whatsapp_config SET provider = 'baileys'
            WHERE account_id = ANY($1::uuid[]) AND provider <> 'baileys'`,
          [configs.map((c) => c.account_id)],
        )
        updatedConfigs = result.rowCount ?? 0
      }
      if (templatePlan.convert.length > 0) {
        const result = await client.query(
          `UPDATE public.message_templates
              SET source = 'local',
                  status = 'APPROVED',
                  meta_template_id = NULL,
                  quality_score = NULL,
                  rejection_reason = NULL,
                  submission_error = NULL,
                  last_submitted_at = NULL,
                  header_handle = NULL,
                  sample_values = NULL
            WHERE id = ANY($1::uuid[]) AND source = 'meta' AND status = 'APPROVED'`,
          [templatePlan.convert.map((t) => t.id)],
        )
        convertedTemplates = result.rowCount ?? 0
      }
      if (templatePlan.archive.length > 0) {
        const result = await client.query(
          `UPDATE public.message_templates
              SET status = 'DISABLED'
            WHERE id = ANY($1::uuid[]) AND source = 'meta'
              AND status <> 'APPROVED' AND status <> 'DISABLED'`,
          [templatePlan.archive.map((t) => t.id)],
        )
        archivedTemplates = result.rowCount ?? 0
      }
      if (flowEvents.length > 0) {
        const result = await client.query(
          `UPDATE public.flow_run_events
              SET payload = payload || jsonb_build_object('provider_message_id', payload->>'meta_message_id')
            WHERE id = ANY($1::uuid[])
              AND payload ? 'meta_message_id'
              AND (NOT (payload ? 'provider_message_id') OR payload->'provider_message_id' = 'null'::jsonb)`,
          [flowEvents.map((e) => e.id)],
        )
        updatedFlowEvents = result.rowCount ?? 0
      }
    }

    const bsuidRows = await loadBsuidContacts(client)
    const legacyMedia = await loadLegacyMediaReport(client)

    const afterCounts = await tableCounts(client)

    const verification = []
    if (apply) {
      const { rows: remainingConfigs } = await client.query(
        `SELECT COUNT(*)::int AS n FROM public.whatsapp_config WHERE provider <> 'baileys'`,
      )
      verification.push({
        name: 'no whatsapp_config rows left on cloud_api',
        ok: remainingConfigs[0].n === 0,
        detail: `${remainingConfigs[0].n} remaining`,
      })
      const { rows: remainingMetaApproved } = await client.query(
        `SELECT COUNT(*)::int AS n FROM public.message_templates WHERE source = 'meta' AND status = 'APPROVED'`,
      )
      verification.push({
        name: 'no APPROVED source=meta templates left',
        ok: remainingMetaApproved[0].n === 0,
        detail: `${remainingMetaApproved[0].n} remaining`,
      })
      const { rows: remainingMetaActive } = await client.query(
        `SELECT COUNT(*)::int AS n FROM public.message_templates WHERE source = 'meta' AND status NOT IN ('DISABLED')`,
      )
      verification.push({
        name: 'all remaining source=meta templates are DISABLED',
        ok: remainingMetaActive[0].n === 0,
        detail: `${remainingMetaActive[0].n} active legacy rows`,
      })
      const { rows: remainingEvents } = await client.query(
        `SELECT COUNT(*)::int AS n FROM public.flow_run_events
          WHERE payload ? 'meta_message_id'
            AND COALESCE(payload->>'meta_message_id', '') <> ''
            AND (NOT (payload ? 'provider_message_id') OR payload->'provider_message_id' = 'null'::jsonb)`,
      )
      verification.push({
        name: 'flow_run_events backfill complete',
        ok: remainingEvents[0].n === 0,
        detail: `${remainingEvents[0].n} remaining`,
      })
      const countsPreserved = Object.keys(beforeCounts).every(
        (table) => beforeCounts[table] === afterCounts[table],
      )
      verification.push({
        name: 'no rows inserted or deleted',
        ok: countsPreserved,
        detail: countsPreserved ? 'row counts unchanged' : 'row count drift detected',
      })
    }

    const rowCounts = {}
    for (const table of Object.keys(beforeCounts)) {
      rowCounts[table] = { before: beforeCounts[table], after: afterCounts[table] }
    }

    const snapshot = {
      generatedAt: new Date(nowMs).toISOString(),
      configs: configs.map((c) => ({ account_id: c.account_id, provider: c.provider })),
      convertedTemplates: templatePlan.convert.map((t) => ({
        id: t.id,
        meta_template_id: t.meta_template_id,
        quality_score: t.quality_score,
        rejection_reason: t.rejection_reason,
        submission_error: t.submission_error,
        last_submitted_at: t.last_submitted_at,
        header_handle: t.header_handle,
        sample_values: t.sample_values,
      })),
      archivedTemplates: templatePlan.archive.map((t) => ({ id: t.id, status: t.status })),
      flowEventIds: flowEvents.map((e) => e.id),
    }

    const report = {
      applied: apply,
      generatedAt: new Date(nowMs).toISOString(),
      configs: {
        planned: configs.length,
        updated: updatedConfigs,
        accounts: configs.map((c) => ({ account_id: c.account_id, provider: c.provider })),
      },
      templates: {
        convert: templatePlan.convert.length,
        converted: convertedTemplates,
        archive: templatePlan.archive.length,
        archived: archivedTemplates,
        mediaHeaderMissingUrl: templatePlan.mediaHeaderMissingUrl.map((row) => ({
          id: row.id,
          account_id: row.account_id,
          name: row.name,
          header_type: row.header_type,
        })),
      },
      flowEvents: { planned: flowEvents.length, updated: updatedFlowEvents },
      bsuidContacts: {
        total: bsuidRows.length,
        withCandidateMatch: bsuidRows.filter((r) => r.candidate_contact_id).length,
        rows: bsuidRows,
      },
      legacyMedia,
      rowCounts,
      verification,
    }

    if (apply) {
      const failed = verification.filter((v) => !v.ok)
      if (failed.length > 0) {
        throw new Error(`Verification failed: ${failed.map((v) => v.name).join(', ')}`)
      }
      await client.query('COMMIT')
    } else {
      await client.query('ROLLBACK')
    }
    return { report, snapshot }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    console.error(
      'Usage: node scripts/migrate-cloud-api-data.mjs [--apply] [--json] [--db-url=<url>] [--rollback-file=<path>]',
    )
    return 2
  }
  if (options.help) {
    console.log(
      'Usage: node scripts/migrate-cloud-api-data.mjs [--apply] [--json] [--db-url=<url>] [--rollback-file=<path>]',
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
    const { report, snapshot } = await runMigration({ client, apply: options.apply })
    report.database = redactDbUrl(dbUrl)

    if (options.apply && options.rollbackFile) {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(options.rollbackFile, buildRollbackSql(snapshot), 'utf8')
      if (!options.json) {
        console.log(`Rollback SQL written to ${options.rollbackFile}`)
      }
    }

    if (options.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(summarizeReport(report))
    }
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
