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
 *      address, legacy `/api/whatsapp/media/<id>` rows for the
 *      compat-window / media-backfill script, an inventory of
 *      historical rows (messages/contacts/broadcasts/pending statuses)
 *      and warnings when archived templates are still referenced by
 *      automations or in-flight broadcasts.
 *
 * Safe by default: without `--apply` the script only reads and prints
 * the plan. With `--apply` every write runs in one transaction with
 * before/after row-count verification; nothing is deleted or dropped.
 * Re-running is a no-op (idempotent).
 *
 * Pre-Step-5 only: the script needs the Meta-only columns dropped by
 * `091_whatsapp_cloud_api_schema_drop.sql`. If that schema drop has
 * already been applied it exits with a clear "already past Step 5"
 * error instead of failing on missing columns.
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

/**
 * Refuse to run once the Step 5 schema drop (091) has removed the
 * Meta-only columns this pre-091 migration reads. Keeps post-Step-5
 * operator runs from failing with raw "column does not exist" SQL.
 */
export async function assertPreSchemaDropSchema(client) {
  const { rows } = await client.query(`
    SELECT COUNT(*)::int AS n
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'whatsapp_config'
       AND column_name IN ('access_token', 'mirror_inbound_media')
  `)
  if (!rows?.[0] || Number(rows[0].n) < 2) {
    throw new Error(
      'Step 5 schema drop (091_whatsapp_cloud_api_schema_drop.sql) has already been applied — migrate:cloud-api-data is a pre-Step-5 script; nothing to migrate.',
    )
  }
}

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

export function hasLegacyMediaHeaderUrl(row) {
  return (
    typeof row.header_media_url === 'string' &&
    row.header_media_url.startsWith(LEGACY_MEDIA_PREFIX)
  )
}

export function planTemplates(rows) {
  const convert = []
  const archive = []
  const mediaHeaderMissingUrl = []
  const legacyMediaHeaderUrl = []
  for (const row of rows) {
    const action = classifyTemplateRow(row)
    if (action === 'convert') {
      convert.push(row)
      if (isMediaHeaderMissingUrl(row)) mediaHeaderMissingUrl.push(row)
      if (hasLegacyMediaHeaderUrl(row)) legacyMediaHeaderUrl.push(row)
    } else if (action === 'archive') {
      archive.push(row)
    }
  }
  return { convert, archive, mediaHeaderMissingUrl, legacyMediaHeaderUrl }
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
      (report.applied ? ` (${report.templates.archivedCount} archived)` : ''),
  )
  lines.push(
    `  flow_run_events provider_message_id backfill: ${report.flowEvents.planned} row(s)` +
      (report.applied ? ` (${report.flowEvents.updated} updated)` : ''),
  )
  const mediaHeaderMissing = report.templates.mediaHeaderMissingUrl ?? []
  const legacyMediaHeaders = report.templates.legacyMediaHeaderUrl ?? []
  const archivedTemplates = report.templates.archived ?? []
  if (mediaHeaderMissing.length > 0) {
    lines.push('')
    lines.push(
      `Warnings — APPROVED media-header templates converted without header_media_url (${mediaHeaderMissing.length}):`,
    )
    for (const row of mediaHeaderMissing) {
      lines.push(
        `  - ${row.id} (${row.account_id}) ${row.name} [${row.header_type}] — set header_media_url before sending`,
      )
    }
  }
  if (legacyMediaHeaders.length > 0) {
    lines.push('')
    lines.push(
      `Warnings — converted templates whose header_media_url is a legacy Meta media pointer (${legacyMediaHeaders.length}):`,
    )
    for (const row of legacyMediaHeaders) {
      lines.push(
        `  - ${row.id} (${row.account_id}) ${row.name} — run npm run migrate:legacy-media to backfill the header media`,
      )
    }
  }
  if (archivedTemplates.length > 0) {
    lines.push('')
    lines.push(
      `Archived non-APPROVED legacy templates (${archivedTemplates.length}):`,
    )
    for (const row of archivedTemplates) {
      lines.push(`  - ${row.id} (${row.account_id}) ${row.name} [${row.language}] was ${row.status}`)
    }
  }
  const refs = report.archivedTemplateRefs
  if (refs && (refs.automationSteps.length > 0 || refs.broadcasts.length > 0)) {
    lines.push('')
    lines.push(
      `Warnings — archived templates still referenced by automations (${refs.automationSteps.length} step(s)) or in-flight broadcasts (${refs.broadcasts.length}):`,
    )
    for (const step of refs.automationSteps) {
      lines.push(
        `  - automation step ${step.step_id} (automation ${step.automation_id}) uses archived template ${step.template_name}`,
      )
    }
    for (const bc of refs.broadcasts) {
      lines.push(
        `  - broadcast ${bc.broadcast_id} (${bc.account_id}, ${bc.status}) uses archived template ${bc.template_name}`,
      )
    }
  }
  if (report.inventory) {
    lines.push('')
    lines.push('Historical data inventory (read-only):')
    lines.push(
      `  messages: ${report.inventory.messages.total} total (${report.inventory.messages.cloud_api} cloud_api, ${report.inventory.messages.baileys} baileys, ${report.inventory.messages.legacy_media} legacy media rows)`,
    )
    lines.push(
      `  contacts: ${report.inventory.contacts.total} total (${report.inventory.contacts.with_phone} with phone, ${report.inventory.contacts.with_wa_jid} with wa_jid, ${report.inventory.contacts.with_wa_lid} with wa_lid, ${report.inventory.contacts.with_bsuid} with BSUID, ${report.inventory.contacts.bsuid_only} BSUID-only)`,
    )
    const identities = report.inventory.contact_identities
    if (identities) {
      lines.push(
        `  contact_identities: ${identities.total} alias(es) (${identities.phone} phone, ${identities.jid} jid, ${identities.lid} lid, ${identities.bsuid} bsuid), ${report.inventory.contact_lid_mappings ?? 0} LID↔PN mapping(s)`,
      )
    }
    lines.push(
      `  broadcasts: ${report.inventory.broadcasts.total} total (${report.inventory.broadcasts.sending} sending), ${report.inventory.broadcasts.pending_recipients} pending recipient(s)`,
    )
    lines.push(
      `  pending_message_statuses: ${report.inventory.pending_statuses.total} row(s) (${report.inventory.pending_statuses.with_wamid} with a provider id)`,
    )
    if (report.inventory.mirror_inbound_media_accounts) {
      lines.push(
        `  note: ${report.inventory.mirror_inbound_media_accounts} account(s) still have mirror_inbound_media enabled (no-op under Baileys; column dropped in Step 5)`,
      )
    }
  }
  lines.push('')
  lines.push('Reports (no mutation):')
  lines.push(
    `  BSUID-only contacts: ${report.bsuidContacts.total} (${report.bsuidContacts.withCandidateMatch} account-scoped candidate match(es), ${report.bsuidContacts.withAddressAlias ?? 0} with a phone/jid/lid identity alias)`,
  )
  for (const row of report.bsuidContacts.rows) {
    const aliases = Array.isArray(row.address_aliases) ? row.address_aliases : []
    lines.push(
      `  - ${row.id} (${row.account_id}) ${row.name ?? '(no name)'} wa_user_id=${row.wa_user_id}` +
        (aliases.length > 0 ? ` aliases=${aliases.join(',')}` : '') +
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
           COALESCE((
             SELECT array_agg(DISTINCT ci.kind ORDER BY ci.kind)
               FROM public.contact_identities ci
              WHERE ci.account_id = b.account_id
                AND ci.contact_id = b.id
                AND ci.kind IN ('phone', 'jid', 'lid')
           ), '{}') AS address_aliases,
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
  return rows.map((row) => ({
    ...row,
    address_aliases: Array.isArray(row.address_aliases) ? row.address_aliases : [],
  }))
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

async function loadInventory(client) {
  const { rows: msgRows } = await client.query(`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE provider = 'cloud_api')::int AS cloud_api,
           COUNT(*) FILTER (WHERE provider = 'baileys')::int AS baileys,
           COUNT(*) FILTER (WHERE media_url LIKE $1)::int AS legacy_media
      FROM public.messages
  `, [`${LEGACY_MEDIA_PREFIX}%`])
  const { rows: contactRows } = await client.query(`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE COALESCE(wa_user_id, '') <> '')::int AS with_bsuid,
           COUNT(*) FILTER (WHERE COALESCE(phone, '') = '' AND wa_jid IS NULL AND wa_lid IS NULL AND COALESCE(wa_user_id, '') <> '')::int AS bsuid_only,
           COUNT(*) FILTER (WHERE wa_jid IS NOT NULL)::int AS with_wa_jid,
           COUNT(*) FILTER (WHERE wa_lid IS NOT NULL)::int AS with_wa_lid,
           COUNT(*) FILTER (WHERE COALESCE(phone, '') <> '')::int AS with_phone
      FROM public.contacts
  `)
  const { rows: bcRows } = await client.query(`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'sending')::int AS sending
      FROM public.broadcasts
  `)
  const { rows: pendingRecipients } = await client.query(`
    SELECT COUNT(*)::int AS n FROM public.broadcast_recipients WHERE status = 'pending'
  `)
  const { rows: pendingStatusRows } = await client.query(`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE COALESCE(wamid, '') <> '')::int AS with_wamid
      FROM public.pending_message_statuses
  `)
  const { rows: mirrorRows } = await client.query(`
    SELECT COUNT(*)::int AS n FROM public.whatsapp_config WHERE mirror_inbound_media IS TRUE
  `)
  const { rows: identityRows } = await client.query(`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE kind = 'phone')::int AS phone,
           COUNT(*) FILTER (WHERE kind = 'jid')::int AS jid,
           COUNT(*) FILTER (WHERE kind = 'lid')::int AS lid,
           COUNT(*) FILTER (WHERE kind = 'bsuid')::int AS bsuid
      FROM public.contact_identities
  `)
  const { rows: lidMappingRows } = await client.query(`
    SELECT COUNT(*)::int AS total FROM public.contact_lid_mappings
  `)
  return {
    messages: msgRows[0],
    contacts: contactRows[0],
    contact_identities: identityRows[0],
    contact_lid_mappings: lidMappingRows[0].total,
    broadcasts: { ...bcRows[0], pending_recipients: pendingRecipients[0].n },
    pending_statuses: pendingStatusRows[0],
    mirror_inbound_media_accounts: mirrorRows[0].n,
  }
}

async function loadArchivedTemplateRefs(client, archivedRows) {
  const names = [...new Set(archivedRows.map((r) => r.name))]
  if (names.length === 0) return { automationSteps: [], broadcasts: [] }
  const { rows: automationSteps } = await client.query(`
    SELECT s.id AS step_id, s.automation_id, s.step_config->>'template_name' AS template_name
      FROM public.automation_steps s
     WHERE s.step_config->>'template_name' = ANY($1::text[])
     ORDER BY s.automation_id, s.id
  `, [names])
  const { rows: broadcasts } = await client.query(`
    SELECT b.id AS broadcast_id, b.account_id, b.name, b.status, b.template_name
      FROM public.broadcasts b
     WHERE b.template_name = ANY($1::text[])
       AND b.status NOT IN ('sent', 'failed')
     ORDER BY b.created_at, b.id
  `, [names])
  return { automationSteps, broadcasts }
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
  await assertPreSchemaDropSchema(client)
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
    const inventory = await loadInventory(client)
    const archivedTemplateRefs = await loadArchivedTemplateRefs(
      client,
      templatePlan.archive,
    )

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
      if (templatePlan.convert.length > 0) {
        const { rows: leftoverMeta } = await client.query(
          `SELECT COUNT(*)::int AS n FROM public.message_templates
            WHERE id = ANY($1::uuid[])
              AND (meta_template_id IS NOT NULL OR quality_score IS NOT NULL
                OR rejection_reason IS NOT NULL OR submission_error IS NOT NULL
                OR last_submitted_at IS NOT NULL OR header_handle IS NOT NULL
                OR sample_values IS NOT NULL)`,
          [templatePlan.convert.map((t) => t.id)],
        )
        verification.push({
          name: 'converted templates have Meta lifecycle columns cleared',
          ok: leftoverMeta[0].n === 0,
          detail: `${leftoverMeta[0].n} row(s) still carrying Meta metadata`,
        })
      }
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
        archivedCount: archivedTemplates,
        mediaHeaderMissingUrl: templatePlan.mediaHeaderMissingUrl.map((row) => ({
          id: row.id,
          account_id: row.account_id,
          name: row.name,
          header_type: row.header_type,
        })),
        legacyMediaHeaderUrl: templatePlan.legacyMediaHeaderUrl.map((row) => ({
          id: row.id,
          account_id: row.account_id,
          name: row.name,
          header_media_url: row.header_media_url,
        })),
        archived: templatePlan.archive.map((row) => ({
          id: row.id,
          account_id: row.account_id,
          name: row.name,
          language: row.language,
          status: row.status,
        })),
      },
      flowEvents: { planned: flowEvents.length, updated: updatedFlowEvents },
      bsuidContacts: {
        total: bsuidRows.length,
        withCandidateMatch: bsuidRows.filter((r) => r.candidate_contact_id).length,
        withAddressAlias: bsuidRows.filter((r) => r.address_aliases.length > 0).length,
        rows: bsuidRows,
      },
      legacyMedia,
      archivedTemplateRefs,
      inventory,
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
