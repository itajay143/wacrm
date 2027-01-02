#!/usr/bin/env node
// ============================================================
// Live verification harness for the WhatsApp Web (Baileys) rollout.
//
// Runs against a deployed wacrm instance and checks, in order:
//   1. App   GET {app}/api/health
//   2. Worker GET {worker}/health (sessions + queue snapshot)
//   3. Endpoint guards: unauthenticated GETs are rejected (session,
//      health, config/guardrail, internal events, API v1)
//   4. Database schema facts for the WhatsApp Web migrations (guardrail
//      + message-key columns, final 094 removal of Meta/provider/source
//      columns, 097 removal of BSUID columns, session/command/queue
//      tables, auth-state store, feature schema/RPCs/constraints/indexes
//      through migration 098, migration history, recovery state) when
//      a direct Postgres/REST connection exists
//   5. Per-account session status
//   6. Optional, guarded API v1 smoke test: send ONE clearly tagged
//      text message to an explicitly configured test phone
//      (WACRM_SMOKE_TO), confirm it persisted, optionally wait for a
//      delivery receipt and an inbound reply, and confirm the stored
//      outbound and inbound rows carry the Baileys message key.
//
// Read-only by default. Nothing is ever deleted, no contacts or
// conversations are modified beyond the single smoke message to the
// configured test number, and no secret value is printed.
//
// Usage: npm run verify:whatsapp-web -- [options]
//        (loads .env.local when present; existing env wins)
// Docs:  docs/whatsapp-web-baileys-verification.md
// ============================================================

import { pathToFileURL } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export const APP_HEALTH_PATH = '/api/health';
export const WORKER_HEALTH_PATH = '/health';
// Shared-secret header for Next <-> worker internal calls (sent as
// `Authorization: Bearer <WHATSAPP_WORKER_SECRET>`, matching
// worker/internal-server.ts). The worker also accepts an
// `x-worker-secret` header.
export const WORKER_SECRET_HEADER = 'authorization';

export const REQUIRED_TABLES = [
  'whatsapp_sessions',
  'whatsapp_session_commands',
  'whatsapp_outbound_queue',
];

export const OPTIONAL_AUTH_TABLES = [
  'whatsapp_auth_creds',
  'whatsapp_auth_keys',
];

// WhatsApp Web migrations. `required` checks fail when the version is
// not recorded; `expected` checks warn. Every migration the deployed
// code depends on is required — the schema probes are authoritative and
// report the same objects independently of the history format.
export const MIGRATION_EXPECTATIONS = [
  {
    version: '075',
    file: '075_whatsapp_provider.sql',
    requirement: 'required',
    description: 'whatsapp_config provider column (removed by 094)',
  },
  {
    version: '076',
    file: '076_whatsapp_sessions.sql',
    requirement: 'required',
    description: 'whatsapp_sessions',
  },
  {
    version: '077',
    file: '077_whatsapp_auth_state.sql',
    requirement: 'required',
    description: 'auth-state schema + encrypted fallback tables',
  },
  {
    version: '078',
    file: '078_whatsapp_commands_queue.sql',
    requirement: 'required',
    description: 'session commands + outbound queue',
  },
  {
    version: '079',
    file: '079_whatsapp_templates_local.sql',
    requirement: 'required',
    description: 'local templates + 24h guardrail column',
  },
  {
    version: '080',
    file: '080_messages_provider_key.sql',
    requirement: 'required',
    description: 'messages.whatsapp_message_key (provider column removed by 094)',
  },
  {
    version: '081',
    file: '081_contacts_jid_lid.sql',
    requirement: 'required',
    description: 'contacts JID/LID identity',
  },
  {
    version: '082',
    file: '082_hide_api_key_hashes.sql',
    requirement: 'required',
    description: 'hide api_keys.key_hash from PostgREST',
  },
  {
    version: '083',
    file: '083_phase8_contact_and_reply_fixes.sql',
    requirement: 'required',
    description: 'contact search, reply timestamps, reply-wait uniqueness',
  },
  {
    version: '084',
    file: '084_whatsapp_worker_reliability.sql',
    requirement: 'required',
    description: 'command leases, queue lease renewal/defer, atomic finalize',
  },
  {
    version: '085',
    file: '085_broadcast_cancellation.sql',
    requirement: 'required',
    description: 'broadcast cancellation RPC + cancelled statuses',
  },
  {
    version: '086',
    file: '086_contact_identity_map.sql',
    requirement: 'required',
    description: 'contact identity aliases, LID mappings, merge RPC',
  },
  {
    version: '087',
    file: '087_whatsapp_outbound_queue_links_kinds.sql',
    requirement: 'required',
    description: 'outbound queue kinds and same-account links',
  },
  {
    version: '088',
    file: '088_whatsapp_inbound_reliability.sql',
    requirement: 'required',
    description: 'durable inbound events, message cache, pending reactions',
  },
  {
    version: '089',
    file: '089_whatsapp_message_parts.sql',
    requirement: 'required',
    description: 'all-part template keys and ids',
  },
  {
    version: '092',
    file: '092_dashboard_overview_cancelled_and_setup.sql',
    requirement: 'required',
    description: 'dashboard cancelled KPIs + setup connectivity',
  },
  {
    version: '093',
    file: '093_message_template_header_text.sql',
    requirement: 'required',
    description: 'resolved template text header on messages',
  },
  {
    version: '094',
    file: '094_whatsapp_cloud_api_removal.sql',
    requirement: 'required',
    description: 'final Baileys-only schema (Meta/provider/source columns removed)',
  },
  {
    version: '095',
    file: '095_broadcast_inbox_messages.sql',
    requirement: 'required',
    description: 'broadcast inbox message rows + record_broadcast_message RPC',
  },
  {
    version: '096',
    file: '096_message_cache_retention.sql',
    requirement: 'required',
    description: 'protocol-cache key metadata + write-time retention RPC',
  },
  {
    version: '097',
    file: '097_remove_legacy_bsuid.sql',
    requirement: 'required',
    description: 'obsolete Meta BSUID columns/alias kind removed',
  },
  {
    version: '098',
    file: '098_performance_indexes.sql',
    requirement: 'required',
    description: 'ordered-pagination composite indexes',
  },
  {
    version: '099',
    file: '099_outbound_queue_legacy_kinds_cleanup.sql',
    requirement: 'required',
    description: 'legacy queue kinds removed; kind CHECK validated',
  },
];

// Schema objects the deployed app/worker code relies on beyond the
// columns/tables checked by `db.schema_columns` and `db.worker_tables`.
// Direct Postgres probes all kinds; Supabase REST can only probe columns
// and tables (RPC/constraint probes are reported as skipped notes).
export const FEATURE_SCHEMA_PROBES = [
  {
    key: 'config.enforce_24h_window',
    kind: 'column',
    table: 'whatsapp_config',
    column: 'enforce_24h_window',
    migration: '079_whatsapp_templates_local.sql',
    description: 'per-account 24h guardrail toggle',
  },
  {
    key: 'commands.lease_until',
    kind: 'column',
    table: 'whatsapp_session_commands',
    column: 'lease_until',
    migration: '084_whatsapp_worker_reliability.sql',
    description: 'session-command processing lease',
  },
  {
    key: 'commands.attempts',
    kind: 'column',
    table: 'whatsapp_session_commands',
    column: 'attempts',
    migration: '084_whatsapp_worker_reliability.sql',
    description: 'session-command attempt counter',
  },
  {
    key: 'rpc.defer_whatsapp_outbound_queue',
    kind: 'rpc',
    name: 'defer_whatsapp_outbound_queue',
    migration: '084_whatsapp_worker_reliability.sql',
    description: 'requeue a not_connected send without burning attempts',
  },
  {
    key: 'rpc.renew_whatsapp_outbound_queue_lease',
    kind: 'rpc',
    name: 'renew_whatsapp_outbound_queue_lease',
    migration: '084_whatsapp_worker_reliability.sql',
    description: 'outbound-queue lease renewal during slow sends',
  },
  {
    key: 'rpc.cancel_broadcast',
    kind: 'rpc',
    name: 'cancel_broadcast',
    migration: '085_broadcast_cancellation.sql',
    description: 'atomic broadcast cancellation',
  },
  {
    key: 'constraint.broadcasts_status_cancelled',
    kind: 'constraint',
    name: 'broadcasts_status_check',
    contains: 'cancelled',
    migration: '085_broadcast_cancellation.sql',
    description: 'broadcasts status allows cancelled',
  },
  {
    key: 'constraint.broadcast_recipients_status_cancelled',
    kind: 'constraint',
    name: 'broadcast_recipients_status_check',
    contains: 'cancelled',
    migration: '085_broadcast_cancellation.sql',
    description: 'broadcast_recipients status allows cancelled',
  },
  {
    key: 'table.contact_identities',
    kind: 'table',
    table: 'contact_identities',
    migration: '086_contact_identity_map.sql',
    description: 'account-scoped contact identity aliases',
  },
  {
    key: 'table.contact_lid_mappings',
    kind: 'table',
    table: 'contact_lid_mappings',
    migration: '086_contact_identity_map.sql',
    description: 'persisted LID ↔ PN mappings',
  },
  {
    key: 'rpc.canonical_contact_identity',
    kind: 'rpc',
    name: 'canonical_contact_identity',
    migration: '086_contact_identity_map.sql',
    description: 'canonical phone/JID/LID identity form (BSUID removed by migration 097)',
  },
  {
    key: 'rpc.merge_contacts',
    kind: 'rpc',
    name: 'merge_contacts',
    migration: '086_contact_identity_map.sql',
    description: 'transactional no-data-loss contact merge',
  },
  {
    key: 'rpc.record_contact_lid_mapping',
    kind: 'rpc',
    name: 'record_contact_lid_mapping',
    migration: '086_contact_identity_map.sql',
    description: 'persist learned LID ↔ PN mappings',
  },
  {
    key: 'table.whatsapp_inbound_events',
    kind: 'table',
    table: 'whatsapp_inbound_events',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'durable inbound event outbox + processed receipts',
  },
  {
    key: 'table.whatsapp_message_cache',
    kind: 'table',
    table: 'whatsapp_message_cache',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'encrypted persistent message protocol cache',
  },
  {
    key: 'table.whatsapp_pending_reactions',
    kind: 'table',
    table: 'whatsapp_pending_reactions',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'reactions waiting for their target message',
  },
  {
    key: 'rpc.claim_whatsapp_inbound_events',
    kind: 'rpc',
    name: 'claim_whatsapp_inbound_events',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'lease ordered inbound event batches',
  },
  {
    key: 'rpc.complete_whatsapp_inbound_event',
    kind: 'rpc',
    name: 'complete_whatsapp_inbound_event',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'ack / retry / dead-letter an inbound event',
  },
  {
    key: 'rpc.release_whatsapp_inbound_event',
    kind: 'rpc',
    name: 'release_whatsapp_inbound_event',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'release an inbound event without burning attempts',
  },
  {
    key: 'rpc.cleanup_whatsapp_inbound_events',
    kind: 'rpc',
    name: 'cleanup_whatsapp_inbound_events',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'prune processed and dead-lettered inbound events',
  },
  {
    key: 'rpc.cleanup_whatsapp_message_cache',
    kind: 'rpc',
    name: 'cleanup_whatsapp_message_cache',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'prune expired/oversized message cache rows',
  },
  {
    key: 'constraint.whatsapp_inbound_events_event_type',
    kind: 'constraint',
    name: 'whatsapp_inbound_events_event_type_check',
    contains: 'reaction',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'inbound event types include reaction',
  },
  {
    key: 'constraint.whatsapp_inbound_events_status',
    kind: 'constraint',
    name: 'whatsapp_inbound_events_status_check',
    contains: 'dead_letter',
    migration: '088_whatsapp_inbound_reliability.sql',
    description: 'inbound event status includes dead_letter',
  },
  {
    key: 'column.messages.whatsapp_message_parts',
    kind: 'column',
    table: 'messages',
    column: 'whatsapp_message_parts',
    migration: '089_whatsapp_message_parts.sql',
    description: 'all template part keys/ids on message rows',
  },
  {
    key: 'column.broadcast_recipients.whatsapp_message_ids',
    kind: 'column',
    table: 'broadcast_recipients',
    column: 'whatsapp_message_ids',
    migration: '089_whatsapp_message_parts.sql',
    description: 'all template part ids on broadcast recipients',
  },
  {
    key: 'constraint.whatsapp_outbound_queue_kinds',
    kind: 'constraint',
    name: 'whatsapp_outbound_queue_kind_check',
    contains: 'reaction',
    excludes: 'media',
    migration: '087_whatsapp_outbound_queue_links_kinds.sql',
    description: 'outbound queue kinds narrowed to text/template/reaction',
  },
  {
    key: 'constraint.whatsapp_outbound_queue_broadcast_account_fk',
    kind: 'constraint',
    name: 'whatsapp_outbound_queue_broadcast_id_fkey',
    contains: 'account_id',
    migration: '087_whatsapp_outbound_queue_links_kinds.sql',
    description: 'account-scoped broadcast link on queue rows',
  },
  {
    key: 'function.enforce_whatsapp_outbound_queue_links',
    kind: 'rpc',
    name: 'enforce_whatsapp_outbound_queue_links',
    migration: '087_whatsapp_outbound_queue_links_kinds.sql',
    description: 'trigger enforcing same-account queue links',
  },
  {
    key: 'column.messages.template_header_text',
    kind: 'column',
    table: 'messages',
    column: 'template_header_text',
    migration: '093_message_template_header_text.sql',
    description: 'resolved template text header on message rows',
  },
  {
    key: 'column.messages.broadcast_id',
    kind: 'column',
    table: 'messages',
    column: 'broadcast_id',
    migration: '095_broadcast_inbox_messages.sql',
    description: 'broadcast message rows linked to their broadcast',
  },
  {
    key: 'column.messages.broadcast_recipient_id',
    kind: 'column',
    table: 'messages',
    column: 'broadcast_recipient_id',
    migration: '095_broadcast_inbox_messages.sql',
    description: 'broadcast message rows linked to their recipient',
  },
  {
    key: 'rpc.record_broadcast_message',
    kind: 'rpc',
    name: 'record_broadcast_message',
    migration: '095_broadcast_inbox_messages.sql',
    description: 'idempotent broadcast message row recorder',
  },
  {
    key: 'column.whatsapp_message_cache.from_me',
    kind: 'column',
    table: 'whatsapp_message_cache',
    column: 'from_me',
    migration: '096_message_cache_retention.sql',
    description: 'stored protocol-cache key metadata (from_me)',
  },
  {
    key: 'column.whatsapp_message_cache.participant',
    kind: 'column',
    table: 'whatsapp_message_cache',
    column: 'participant',
    migration: '096_message_cache_retention.sql',
    description: 'stored protocol-cache key metadata (participant)',
  },
  {
    key: 'rpc.put_whatsapp_message_cache',
    kind: 'rpc',
    name: 'put_whatsapp_message_cache',
    migration: '096_message_cache_retention.sql',
    description: 'upsert one cache row and prune expired/oversized rows',
  },
  {
    key: 'index.idx_messages_conversation_created_id',
    kind: 'index',
    name: 'idx_messages_conversation_created_id',
    migration: '098_performance_indexes.sql',
    description: 'ordered message pagination index',
  },
  {
    key: 'index.idx_conversations_account_created_id',
    kind: 'index',
    name: 'idx_conversations_account_created_id',
    migration: '098_performance_indexes.sql',
    description: 'ordered conversation pagination index',
  },
  {
    key: 'index.idx_contacts_account_created_id',
    kind: 'index',
    name: 'idx_contacts_account_created_id',
    migration: '098_performance_indexes.sql',
    description: 'ordered contact pagination index',
  },
  {
    key: 'index.idx_broadcasts_account_created_id',
    kind: 'index',
    name: 'idx_broadcasts_account_created_id',
    migration: '098_performance_indexes.sql',
    description: 'ordered broadcast pagination index',
  },
];

// Unauthenticated/invalid GET probes that must be rejected by the app.
// Read-only: each probe is a plain GET with no credentials.
export const GUARD_PROBES = [
  {
    path: '/api/whatsapp/session/status',
    accepted: [401],
    description: 'session status requires an admin session',
  },
  {
    path: '/api/whatsapp/health',
    accepted: [401],
    description: 'WhatsApp health requires auth',
  },
  {
    path: '/api/whatsapp/config',
    accepted: [401],
    description: 'WhatsApp config/guardrail endpoint requires auth',
  },
  {
    path: '/api/internal/whatsapp/events',
    accepted: [405],
    description: 'internal events route exists and accepts POST only',
  },
  {
    path: '/api/v1/me',
    accepted: [401],
    description: 'public API v1 requires an API key',
  },
];

export function migrationRangeLabel(
  expectations = MIGRATION_EXPECTATIONS
) {
  if (!expectations.length) return 'migrations';
  const first = expectations[0].version;
  const last = expectations[expectations.length - 1].version;
  return `${first}–${last}`;
}

export const ATTENTION_SESSION_STATUSES = new Set([
  'logged_out',
  'banned',
  'conflict',
  'error',
]);

export const DEFAULT_OPTIONS = {
  appUrl: null,
  workerUrl: null,
  timeoutMs: 10000,
  json: false,
  smoke: false,
  waitReplySec: 0,
  waitReceiptSec: 0,
  noDb: false,
  help: false,
};

export const SMOKE_REQUIRED_SCOPES = [
  'messages:send',
  'messages:read',
  'conversations:read',
];

const POLL_INTERVAL_MS = 2000;

export const USAGE = `wacrm WhatsApp Web live verification

Usage: npm run verify:whatsapp-web -- [options]

Options:
  --app-url <url>        App base URL (default: WACRM_APP_URL, NEXT_PUBLIC_SITE_URL,
                         then http://localhost:3000)
  --worker-url <url>     Worker base URL (default: WHATSAPP_WORKER_URL)
  --smoke                Enable the API v1 send/receive smoke test. Requires
                         WACRM_API_KEY and WACRM_SMOKE_TO (E.164 test phone).
  --wait-receipt <sec>   After sending, wait up to N seconds for the message to
                         reach delivered/read (default 0 = do not wait)
  --wait-reply <sec>     After sending, wait up to N seconds for an inbound reply
                         from WACRM_SMOKE_TO (default 0 = do not wait)
  --timeout <ms>         Per-request timeout in milliseconds (default 10000)
  --no-db                Skip database checks
  --json                 Print one machine-readable JSON object
  --help, -h             Show this help

Environment (names only — never commit values):
  WACRM_APP_URL, WHATSAPP_WORKER_URL, WHATSAPP_WORKER_SECRET,
  SUPABASE_DB_URL (direct Postgres checks) or
  NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (REST checks),
  WACRM_API_KEY, WACRM_SMOKE_TO, WACRM_SMOKE_TEXT

Exit codes: 0 = no failed checks, 1 = at least one check failed, 2 = usage error.
Read-only unless --smoke is passed; --smoke sends exactly one tagged text
message to WACRM_SMOKE_TO (the 24-hour window must be open for that
contact, or the guardrail disabled for the test account) and never
deletes anything.`;

// ------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ------------------------------------------------------------

export function stripTrailingSlash(value) {
  return String(value ?? '').replace(/\/+$/, '');
}

export function errorMessage(err) {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function redactUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(String(value));
    if (url.username || url.password) {
      url.username = '***';
      url.password = '';
    }
    return url.toString();
  } catch {
    return '[invalid url]';
  }
}

export function isE164(value) {
  return typeof value === 'string' && /^\+[1-9]\d{7,14}$/.test(value.trim());
}

/**
 * @param {number} [nowMs]
 * @param {Uint8Array | null} [randomBytes]
 * @returns {string}
 */
export function makeRunId(nowMs = Date.now(), randomBytes = null) {
  const stamp = new Date(nowMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const bytes =
    randomBytes ?? globalThis.crypto.getRandomValues(new Uint8Array(3));
  const suffix = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${stamp}-${suffix}`;
}

export function isReplyAfterOutbound(inboundCreatedAt, outboundCreatedAt) {
  if (!outboundCreatedAt || !inboundCreatedAt) return true;
  const inbound = Date.parse(inboundCreatedAt);
  const outbound = Date.parse(outboundCreatedAt);
  if (!Number.isFinite(inbound) || !Number.isFinite(outbound)) return true;
  return inbound >= outbound;
}

export function buildSmokeText(runId, baseText) {
  const base =
    typeof baseText === 'string' && baseText.trim()
      ? baseText.trim()
      : 'wacrm WhatsApp Web verification — please reply to confirm receive.';
  return `[wacrm-verify ${runId}] ${base}`;
}

export function summarizeChecks(checks) {
  const summary = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const check of checks ?? []) {
    if (check.status in summary) summary[check.status] += 1;
  }
  return { ...summary, ok: summary.fail === 0 };
}

export function selectExitCode(checks) {
  return summarizeChecks(checks).fail > 0 ? EXIT_FAILED : EXIT_OK;
}

export function normalizeMigrationVersion(value) {
  const text = String(value ?? '').trim();
  const match = /^0*(\d+)/.exec(text);
  if (!match) return text;
  return match[1];
}

export function findMissingMigrations(
  versions,
  expectations = MIGRATION_EXPECTATIONS
) {
  const present = new Set((versions ?? []).map(normalizeMigrationVersion));
  return expectations.filter(
    (expectation) =>
      !present.has(normalizeMigrationVersion(expectation.version))
  );
}

export function parseApiErrorPayload(body) {
  const err = body && typeof body === 'object' ? body.error : null;
  if (!err || typeof err !== 'object') return null;
  const code = typeof err.code === 'string' ? err.code : null;
  const message = typeof err.message === 'string' ? err.message : '';
  if (!code && !message) return null;
  return { code: code ?? 'unknown', message };
}

export function classifyRestProbe(status, body) {
  if (status === 200 || status === 206) return 'present';
  const code = body && typeof body === 'object' ? body.code : null;
  if (status === 404) return 'missing';
  if (
    status === 400 &&
    (code === 'PGRST205' ||
      code === 'PGRST204' ||
      code === '42P01' ||
      code === '42703')
  ) {
    return 'missing';
  }
  return 'error';
}

export function normalizeSessionRow(row) {
  if (!row || typeof row !== 'object') return null;
  const accountId = row.account_id ?? row.accountId ?? null;
  if (!accountId) return null;
  return {
    accountId: String(accountId),
    status: typeof row.status === 'string' ? row.status : null,
    phone: row.phone_e164 ?? row.phone ?? row.phone_number ?? null,
    pushName: row.push_name ?? row.pushName ?? null,
    lastDisconnectCode:
      row.last_disconnect_code ?? row.lastDisconnectCode ?? null,
    lastError: row.last_error ?? row.lastError ?? null,
  };
}

export function normalizeWorkerSessions(body) {
  const raw =
    body && typeof body === 'object' && Array.isArray(body.sessionSummaries)
      ? body.sessionSummaries
      : null;
  if (!raw) return [];
  return raw
    .filter((session) => session && typeof session === 'object')
    .map((session) => ({
      accountId: String(session.accountId ?? ''),
      status: typeof session.status === 'string' ? session.status : null,
      phone: session.phoneE164 ?? null,
      pushName: session.pushName ?? null,
      lastDisconnectCode:
        typeof session.lastDisconnectCode === 'number'
          ? session.lastDisconnectCode
          : null,
      lastError: typeof session.lastError === 'string' ? session.lastError : null,
    }))
    .filter((session) => session.accountId.length > 0);
}

export function workerSessionCount(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.sessions === 'number' && Number.isFinite(body.sessions)) {
    return body.sessions;
  }
  if (Array.isArray(body.sessionSummaries)) {
    return normalizeWorkerSessions(body).length;
  }
  return null;
}

export function normalizeWorkerQueue(body) {
  if (!body || typeof body !== 'object') return null;
  const queue = body.queue;
  if (!queue || typeof queue !== 'object') return null;
  const pick = (key) => {
    const value = queue[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const normalized = {
    queued: pick('queued'),
    processing: pick('processing'),
    failed: pick('failed'),
    oldestAgeMs: pick('oldestQueuedAgeMs'),
  };
  return Object.values(normalized).some((value) => value !== null)
    ? normalized
    : null;
}

export function evaluateGuardResult(probe, status) {
  return probe.accepted.includes(status) ? 'pass' : 'fail';
}

export function describeGuardExpectation(probe) {
  return `HTTP ${probe.accepted.join('/')}`;
}

/**
 * Turn the recovery snapshot from the database probe into a check
 * result. Backlogs and dead-lettered rows are warnings (they need an
 * operator look, not a failed verification); probe errors fail.
 */
export function summarizeRecovery(snapshot) {
  if (!snapshot || snapshot.ok === false) {
    return {
      status: 'fail',
      detail: `could not inspect recovery state: ${
        snapshot?.error ?? 'no data'
      }`,
    };
  }
  const warnings = [];
  const parts = [];
  const staleLeases = snapshot.staleLeases ?? 0;
  if (staleLeases > 0) {
    warnings.push(`${staleLeases} stale session lease(s)`);
  }
  parts.push(`stale session leases: ${staleLeases}`);

  const pendingCommands = snapshot.pendingCommands ?? 0;
  const staleCommands = snapshot.staleCommands ?? 0;
  if (staleCommands > 0) {
    warnings.push(`${staleCommands} stale session command(s)`);
  }
  parts.push(
    `session commands: ${pendingCommands} pending, ${staleCommands} stale`
  );

  const queue = snapshot.queue ?? null;
  if (queue) {
    const queued = queue.queued ?? 0;
    const processing = queue.processing ?? 0;
    const failed = queue.failed ?? 0;
    const cancelled = queue.cancelled ?? 0;
    const staleProcessing = queue.staleProcessing ?? 0;
    const oldestQueuedSeconds = queue.oldestQueuedSeconds ?? null;
    if (failed > 0) warnings.push(`${failed} failed queue row(s)`);
    if (staleProcessing > 0)
      warnings.push(`${staleProcessing} stale processing queue row(s)`);
    if (queued > 50) warnings.push(`${queued} queued outbound row(s)`);
    if (oldestQueuedSeconds !== null && oldestQueuedSeconds > 300) {
      warnings.push(`oldest queued row is ${oldestQueuedSeconds}s old`);
    }
    parts.push(
      `outbound queue: ${queued} queued, ${processing} processing, ${failed} failed, ${cancelled} cancelled${
        oldestQueuedSeconds !== null
          ? ` (oldest queued ${oldestQueuedSeconds}s)`
          : ''
      }`
    );
  }

  const events = snapshot.inboundEvents ?? null;
  if (events) {
    const pending = events.pending ?? 0;
    const processing = events.processing ?? 0;
    const dead = events.dead ?? 0;
    const staleProcessing = events.staleProcessing ?? 0;
    const oldestPendingSeconds = events.oldestPendingSeconds ?? null;
    if (dead > 0) warnings.push(`${dead} dead-lettered inbound event(s)`);
    if (staleProcessing > 0)
      warnings.push(`${staleProcessing} stale processing inbound event(s)`);
    if (pending > 1000) warnings.push(`${pending} pending inbound events`);
    if (oldestPendingSeconds !== null && oldestPendingSeconds > 300) {
      warnings.push(
        `oldest pending inbound event is ${oldestPendingSeconds}s old`
      );
    }
    parts.push(
      `inbound events: ${pending} pending, ${processing} processing, ${dead} dead-lettered${
        oldestPendingSeconds !== null
          ? ` (oldest pending ${oldestPendingSeconds}s)`
          : ''
      }`
    );
  }

  const reactions = snapshot.pendingReactions;
  if (typeof reactions === 'number') {
    parts.push(`pending reactions: ${reactions}`);
  } else if (reactions && typeof reactions === 'object') {
    const active = reactions.active ?? 0;
    const expired = reactions.expired ?? 0;
    if (expired > 0) {
      warnings.push(`${expired} expired pending reaction(s) not swept`);
    }
    if (active > 100) {
      warnings.push(`${active} unresolved pending reactions`);
    }
    parts.push(
      `pending reactions: ${active} unresolved${
        expired > 0 ? `, ${expired} expired` : ''
      }`
    );
  }

  const cache = snapshot.messageCache;
  if (cache && typeof cache === 'object') {
    const rows = cache.rows ?? 0;
    const expired = cache.expired ?? 0;
    const bytes = cache.bytes ?? 0;
    if (expired > 0) {
      warnings.push(`${expired} expired message cache row(s) not cleaned`);
    }
    parts.push(
      `message cache: ${rows} row(s)${
        expired > 0 ? ` (${expired} expired)` : ''
      }${bytes > 0 ? `, ${bytes} bytes` : ''}`
    );
  }

  return {
    status: warnings.length > 0 ? 'warn' : 'pass',
    detail: parts.join('; '),
    hint:
      warnings.length > 0
        ? `Recovery backlog detected (${warnings.join(
            '; '
          )}). Inspect the queries in docs/whatsapp-web-baileys-rollout.md §7.2; the worker reconciles stale leases every 15 s after they expire.`
        : undefined,
  };
}

export function summarizeAccounts(configRows, sessionRows) {
  const sessionsByAccount = new Map();
  for (const row of sessionRows ?? []) {
    const session = normalizeSessionRow(row);
    if (session) sessionsByAccount.set(session.accountId, session);
  }
  const accounts = (configRows ?? []).map((config) => {
    const accountId = String(config.account_id ?? config.accountId ?? '');
    return {
      accountId,
      session: sessionsByAccount.get(accountId) ?? null,
    };
  });
  const summary = {
    total: accounts.length,
    connected: [],
    unpaired: [],
    attention: [],
    missingSession: [],
    accounts,
  };
  for (const account of accounts) {
    if (!account.session) {
      summary.missingSession.push(account);
    } else if (ATTENTION_SESSION_STATUSES.has(account.session.status)) {
      summary.attention.push(account);
    } else if (account.session.status === 'connected') {
      summary.connected.push(account);
    } else {
      summary.unpaired.push(account);
    }
  }
  return summary;
}

export function describeAccount(account) {
  const session = account.session;
  if (!session) return `${account.accountId} (no session row)`;
  const code = session.lastDisconnectCode
    ? `, code ${session.lastDisconnectCode}`
    : '';
  return `${account.accountId} (${session.status ?? 'unknown'}${code})`;
}

/**
 * @param {string[]} [argv]
 * @returns {{ ok: true, options: { appUrl: string | null, workerUrl: string | null, timeoutMs: number, json: boolean, smoke: boolean, waitReplySec: number, waitReceiptSec: number, noDb: boolean, help: boolean } } | { ok: false, error: string }}
 */
export function parseArgs(argv) {
  const options = { ...DEFAULT_OPTIONS };
  const args = [...(argv ?? [])];
  const parseNumber = (flag, raw, { integer, min }) => {
    const value = Number(raw);
    if (
      !Number.isFinite(value) ||
      value < min ||
      (integer && !Number.isInteger(value))
    ) {
      return {
        ok: false,
        error: `${flag} must be ${integer ? 'an integer' : 'a number'} >= ${min}`,
      };
    }
    return { ok: true, value };
  };
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--smoke') {
      options.smoke = true;
      continue;
    }
    if (arg === '--no-db') {
      options.noDb = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      return { ok: false, error: `Unexpected argument: ${arg}` };
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    let inline = eq === -1 ? null : arg.slice(eq + 1);
    const takeValue = () => {
      if (inline !== null) {
        const value = inline;
        inline = null;
        return value;
      }
      if (args.length === 0 || args[0].startsWith('--')) return null;
      return args.shift();
    };
    switch (name) {
      case '--app-url': {
        const value = takeValue();
        if (!value) return { ok: false, error: '--app-url requires a value' };
        options.appUrl = value;
        break;
      }
      case '--worker-url': {
        const value = takeValue();
        if (!value)
          return { ok: false, error: '--worker-url requires a value' };
        options.workerUrl = value;
        break;
      }
      case '--timeout': {
        const raw = takeValue();
        if (raw === null)
          return { ok: false, error: '--timeout requires a value' };
        const parsed = parseNumber('--timeout', raw, { integer: true, min: 1 });
        if (!parsed.ok) return parsed;
        options.timeoutMs = parsed.value;
        break;
      }
      case '--wait-reply': {
        const raw = takeValue();
        if (raw === null)
          return { ok: false, error: '--wait-reply requires a value' };
        const parsed = parseNumber('--wait-reply', raw, {
          integer: false,
          min: 0,
        });
        if (!parsed.ok) return parsed;
        options.waitReplySec = parsed.value;
        break;
      }
      case '--wait-receipt': {
        const raw = takeValue();
        if (raw === null)
          return { ok: false, error: '--wait-receipt requires a value' };
        const parsed = parseNumber('--wait-receipt', raw, {
          integer: false,
          min: 0,
        });
        if (!parsed.ok) return parsed;
        options.waitReceiptSec = parsed.value;
        break;
      }
      default:
        return { ok: false, error: `Unknown option: ${arg}` };
    }
  }
  return { ok: true, options };
}

export function resolveTargets(options, env) {
  const appUrl = stripTrailingSlash(
    options.appUrl ||
      env.WACRM_APP_URL ||
      env.NEXT_PUBLIC_SITE_URL ||
      'http://localhost:3000'
  );
  const rawWorkerUrl = options.workerUrl || env.WHATSAPP_WORKER_URL || null;
  return {
    appUrl,
    workerUrl: rawWorkerUrl ? stripTrailingSlash(rawWorkerUrl) : null,
    workerSecret: env.WHATSAPP_WORKER_SECRET?.trim() || null,
    apiKey: env.WACRM_API_KEY?.trim() || null,
    smokeTo: env.WACRM_SMOKE_TO?.trim() || null,
    smokeText: env.WACRM_SMOKE_TEXT?.trim() || null,
  };
}

export function hintForSendError(code) {
  switch (code) {
    case 'unauthorized':
      return 'Check WACRM_API_KEY — it must be a valid, unrevoked wacrm_live_… key.';
    case 'forbidden':
      return 'Grant the API key the messages:send, messages:read and conversations:read scopes.';
    case 'rate_limited':
      return 'Wait for Retry-After and run the harness again.';
    case 'whatsapp_not_configured':
      return 'Configure the account under Settings → WhatsApp and confirm a whatsapp_config row exists.';
    case 'whatsapp_provider_unavailable':
      return 'The WhatsApp Web worker/transport is unreachable — check WHATSAPP_WORKER_URL, WHATSAPP_WORKER_SECRET and worker /health.';
    case 'whatsapp_not_connected':
      return 'The Baileys session is not connected — pair the number in Settings → WhatsApp (or wait for the worker to reconnect) and re-run.';
    case 'window_expired':
      return 'The 24-hour customer-service window is closed: have the test phone message the business first, or disable the guardrail for this test account (enforce_24h_window=false) / set WHATSAPP_ENFORCE_24H_WINDOW=false.';
    default:
      return undefined;
  }
}

export function formatHumanReport(result) {
  const lines = [];
  lines.push('wacrm WhatsApp Web live verification');
  lines.push(
    `run: ${result.runId} · app: ${result.context.appUrl} · worker: ${
      result.context.workerUrl ?? 'not configured'
    } · db: ${result.context.db} · mode: ${
      result.context.smoke ? 'send smoke enabled' : 'read-only'
    }`
  );
  lines.push('');
  for (const check of result.checks) {
    lines.push(`[${check.status.toUpperCase()}] ${check.id} — ${check.detail}`);
    if (check.hint) lines.push(`       hint: ${check.hint}`);
  }
  lines.push('');
  const s = result.summary;
  lines.push(
    `Summary: ${s.pass} passed, ${s.fail} failed, ${s.warn} warning(s), ${s.skip} skipped`
  );
  return lines.join('\n');
}

export function formatJsonReport(result) {
  return JSON.stringify(result, null, 2);
}

// ------------------------------------------------------------
// Database probes
// ------------------------------------------------------------

async function fetchJson(fetchImpl, url, init, timeoutMs) {
  const res = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: res.status, ok: res.ok, body, text };
}

function mapPgColumn(row) {
  if (!row) return { exists: false };
  return {
    exists: true,
    nullable: row.is_nullable === 'YES',
    defaultValue: row.column_default ?? null,
    type: row.data_type ?? null,
  };
}

async function createPgProbe(connectionString, timeoutMs) {
  let client = null;
  let initError = null;
  try {
    const mod = await import('pg');
    const Client = mod.Client ?? mod.default?.Client;
    if (!Client) throw new Error('pg module did not export a Client');
    client = new Client({
      connectionString,
      connectionTimeoutMillis: timeoutMs,
      statement_timeout: timeoutMs,
      application_name: 'wacrm-verify-whatsapp-web',
    });
    await client.connect();
  } catch (err) {
    initError = errorMessage(err);
    client = null;
  }
  const query = async (sql, params) => {
    if (!client) throw new Error(`Postgres connection failed: ${initError}`);
    return client.query(sql, params);
  };
  return {
    mode: 'pg',
    label: 'direct Postgres (SUPABASE_DB_URL)',
    async columns() {
      try {
        const { rows } = await query(
          `SELECT table_name, column_name, is_nullable, column_default, data_type
             FROM information_schema.columns
            WHERE table_schema = 'public'
              AND (
                (table_name = 'whatsapp_config' AND column_name IN ('provider', 'enforce_24h_window'))
                OR (table_name = 'messages' AND column_name IN ('provider', 'whatsapp_message_key'))
                OR (table_name = 'whatsapp_sessions' AND column_name = 'provider')
                OR (table_name = 'message_templates' AND column_name IN ('source', 'status'))
                OR (table_name = 'contacts' AND column_name IN ('wa_user_id', 'wa_parent_user_id'))
              )`
        );
        const find = (table, column) =>
          rows.find((r) => r.table_name === table && r.column_name === column);
        return {
          ok: true,
          columns: {
            configProvider: mapPgColumn(find('whatsapp_config', 'provider')),
            enforce24hWindow: mapPgColumn(
              find('whatsapp_config', 'enforce_24h_window')
            ),
            messagesProvider: mapPgColumn(find('messages', 'provider')),
            messagesKey: mapPgColumn(find('messages', 'whatsapp_message_key')),
            sessionProvider: mapPgColumn(find('whatsapp_sessions', 'provider')),
            templateSource: mapPgColumn(find('message_templates', 'source')),
            templateStatus: mapPgColumn(find('message_templates', 'status')),
            contactWaUserId: mapPgColumn(find('contacts', 'wa_user_id')),
            contactWaParentUserId: mapPgColumn(find('contacts', 'wa_parent_user_id')),
          },
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
    async featureSchema(probes) {
      try {
        const results = {};
        const columnProbes = probes.filter((p) => p.kind === 'column');
        const tableProbes = probes.filter((p) => p.kind === 'table');
        const rpcProbes = probes.filter((p) => p.kind === 'rpc');
        const constraintProbes = probes.filter((p) => p.kind === 'constraint');
        const indexProbes = probes.filter((p) => p.kind === 'index');
        if (columnProbes.length > 0) {
          const { rows } = await query(
            `SELECT table_name, column_name
               FROM information_schema.columns
              WHERE table_schema = 'public'
                AND (table_name || '.' || column_name) = ANY($1)`,
            [columnProbes.map((p) => `${p.table}.${p.column}`)]
          );
          const found = new Set(
            rows.map((r) => `${r.table_name}.${r.column_name}`)
          );
          for (const probe of columnProbes) {
            results[probe.key] = found.has(`${probe.table}.${probe.column}`);
          }
        }
        for (const probe of tableProbes) {
          const { rows } = await query(
            `SELECT to_regclass($1) IS NOT NULL AS present`,
            [`public.${probe.table}`]
          );
          results[probe.key] = Boolean(rows[0]?.present);
        }
        if (rpcProbes.length > 0) {
          const { rows } = await query(
            `SELECT proname FROM pg_proc
              WHERE pronamespace = 'public'::regnamespace
                AND proname = ANY($1)`,
            [rpcProbes.map((p) => p.name)]
          );
          const found = new Set(rows.map((r) => r.proname));
          for (const probe of rpcProbes) {
            results[probe.key] = found.has(probe.name);
          }
        }
        if (constraintProbes.length > 0) {
          const { rows } = await query(
            `SELECT conname, pg_get_constraintdef(oid) AS def
               FROM pg_constraint
              WHERE conname = ANY($1)`,
            [constraintProbes.map((p) => p.name)]
          );
          for (const probe of constraintProbes) {
            const row = rows.find((r) => r.conname === probe.name);
            let present = Boolean(row);
            if (present && probe.contains) {
              present = Boolean(row?.def?.includes(probe.contains));
            }
            if (present && probe.excludes) {
              present = !row?.def?.includes(probe.excludes);
            }
            results[probe.key] = present;
          }
        }
        if (indexProbes.length > 0) {
          const { rows } = await query(
            `SELECT indexname FROM pg_indexes
              WHERE schemaname = 'public'
                AND indexname = ANY($1)`,
            [indexProbes.map((p) => p.name)]
          );
          const found = new Set(rows.map((r) => r.indexname));
          for (const probe of indexProbes) {
            results[probe.key] = found.has(probe.name);
          }
        }
        return {
          ok: true,
          probed: {
            columns: true,
            tables: true,
            rpcs: true,
            constraints: true,
            indexes: true,
          },
          results,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
    async recovery() {
      try {
        const leases = await query(
          `SELECT count(*)::int AS stale_leases
             FROM whatsapp_sessions
            WHERE lock_owner IS NOT NULL
              AND locked_until IS NOT NULL
              AND locked_until < now()`
        );
        const commands = await query(
          `SELECT count(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS pending,
                  count(*) FILTER (
                    WHERE (status = 'processing' AND (lease_until IS NULL OR lease_until < now()))
                       OR (status = 'pending' AND created_at < now() - interval '10 minutes')
                  )::int AS stale
             FROM whatsapp_session_commands`
        );
        const queue = await query(
          `SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued,
                  count(*) FILTER (WHERE status = 'processing')::int AS processing,
                  count(*) FILTER (WHERE status = 'failed')::int AS failed,
                  count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
                  count(*) FILTER (
                    WHERE status = 'processing'
                      AND lease_until IS NOT NULL
                      AND lease_until < now()
                  )::int AS stale_processing,
                  extract(epoch FROM now() - min(created_at) FILTER (WHERE status = 'queued'))::int AS oldest_queued_seconds
             FROM whatsapp_outbound_queue`
        );
        const queueRow = queue.rows[0] ?? {};
        let inboundEvents = null;
        try {
          const events = await query(
            `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
                    count(*) FILTER (WHERE status = 'processing')::int AS processing,
                    count(*) FILTER (WHERE status = 'dead_letter')::int AS dead,
                    count(*) FILTER (
                      WHERE status = 'processing'
                        AND lease_until IS NOT NULL
                        AND lease_until < now()
                    )::int AS stale_processing,
                    extract(epoch FROM now() - min(created_at) FILTER (WHERE status = 'pending'))::int AS oldest_pending_seconds
               FROM whatsapp_inbound_events`
          );
          const row = events.rows[0] ?? {};
          inboundEvents = {
            pending: row.pending ?? 0,
            processing: row.processing ?? 0,
            dead: row.dead ?? 0,
            staleProcessing: row.stale_processing ?? 0,
            oldestPendingSeconds: row.oldest_pending_seconds ?? null,
          };
        } catch {
          inboundEvents = null;
        }
        let messageCache = null;
        try {
          const cache = await query(
            `SELECT count(*)::int AS rows,
                    count(*) FILTER (WHERE expires_at < now())::int AS expired,
                    coalesce(sum(payload_bytes), 0)::bigint AS bytes
               FROM whatsapp_message_cache`
          );
          const row = cache.rows[0] ?? {};
          messageCache = {
            rows: row.rows ?? 0,
            expired: row.expired ?? 0,
            bytes: Number(row.bytes ?? 0),
          };
        } catch {
          messageCache = null;
        }
        let pendingReactions = null;
        try {
          const reactions = await query(
            `SELECT count(*) FILTER (WHERE expires_at >= now())::int AS active,
                    count(*) FILTER (WHERE expires_at < now())::int AS expired
               FROM whatsapp_pending_reactions`
          );
          const row = reactions.rows[0] ?? {};
          pendingReactions = {
            active: row.active ?? 0,
            expired: row.expired ?? 0,
          };
        } catch {
          pendingReactions = null;
        }
        return {
          ok: true,
          staleLeases: leases.rows[0]?.stale_leases ?? 0,
          pendingCommands: commands.rows[0]?.pending ?? 0,
          staleCommands: commands.rows[0]?.stale ?? 0,
          queue: {
            queued: queueRow.queued ?? 0,
            processing: queueRow.processing ?? 0,
            failed: queueRow.failed ?? 0,
            cancelled: queueRow.cancelled ?? 0,
            staleProcessing: queueRow.stale_processing ?? 0,
            oldestQueuedSeconds: queueRow.oldest_queued_seconds ?? null,
          },
          inboundEvents,
          messageCache,
          pendingReactions,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
    async tables() {
      try {
        const { rows } = await query(
          `SELECT
             to_regclass('public.whatsapp_sessions') IS NOT NULL AS whatsapp_sessions,
             to_regclass('public.whatsapp_session_commands') IS NOT NULL AS whatsapp_session_commands,
             to_regclass('public.whatsapp_outbound_queue') IS NOT NULL AS whatsapp_outbound_queue,
             to_regclass('public.whatsapp_auth_creds') IS NOT NULL AS whatsapp_auth_creds,
             to_regclass('public.whatsapp_auth_keys') IS NOT NULL AS whatsapp_auth_keys,
             EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'whatsapp_auth') AS whatsapp_auth_schema`
        );
        const row = rows[0] ?? {};
        const names = [
          ...REQUIRED_TABLES,
          ...OPTIONAL_AUTH_TABLES,
          'whatsapp_auth_schema',
        ];
        const tables = {};
        for (const name of names) tables[name] = Boolean(row[name]);
        return { ok: true, tables };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
    async migrations() {
      try {
        const { rows } = await query(
          `SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS present`
        );
        if (!rows[0]?.present) return { available: false };
        const history = await query(
          `SELECT version FROM supabase_migrations.schema_migrations ORDER BY version`
        );
        return {
          available: true,
          versions: history.rows.map((r) => String(r.version)),
        };
      } catch (err) {
        return { available: false, error: errorMessage(err) };
      }
    },
    async accounts() {
      try {
        const configs = await query(
          `SELECT account_id FROM whatsapp_config ORDER BY account_id`
        );
        let sessions = [];
        try {
          const result = await query(`SELECT * FROM whatsapp_sessions`);
          sessions = result.rows;
        } catch {
          sessions = [];
        }
        return { ok: true, configs: configs.rows, sessions };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
    async message(id) {
      try {
        const { rows } = await query(
          `SELECT whatsapp_message_key, message_id, status
             FROM messages WHERE id = $1 LIMIT 1`,
          [id]
        );
        return rows[0] ?? null;
      } catch {
        return null;
      }
    },
    async close() {
      try {
        await client?.end();
      } catch {
        // ignore close errors
      }
    },
  };
}

function createRestProbe(supabaseUrl, serviceKey, fetchImpl, timeoutMs) {
  const base = stripTrailingSlash(supabaseUrl);
  const headers = {
    apikey: serviceKey,
    authorization: `Bearer ${serviceKey}`,
    accept: 'application/json',
  };
  const get = (path) =>
    fetchJson(fetchImpl, `${base}/rest/v1/${path}`, { headers }, timeoutMs);

  async function probeTable(table) {
    try {
      const res = await get(`${table}?select=*&limit=1`);
      const kind = classifyRestProbe(res.status, res.body);
      if (kind === 'present') return { state: 'present' };
      if (kind === 'missing') return { state: 'missing' };
      return {
        state: 'error',
        detail: `HTTP ${res.status}${res.body?.code ? ` ${res.body.code}` : ''}`,
      };
    } catch (err) {
      return { state: 'error', detail: errorMessage(err) };
    }
  }

  async function probeColumn(table, column) {
    try {
      const res = await get(
        `${table}?select=${encodeURIComponent(column)}&limit=1`
      );
      const kind = classifyRestProbe(res.status, res.body);
      if (kind === 'present') return { state: 'present' };
      if (kind === 'missing') return { state: 'missing' };
      return {
        state: 'error',
        detail: `HTTP ${res.status}${res.body?.code ? ` ${res.body.code}` : ''}`,
      };
    } catch (err) {
      return { state: 'error', detail: errorMessage(err) };
    }
  }

  return {
    mode: 'rest',
    label: 'Supabase REST (service role)',
    async columns() {
      const [
        configProvider,
        enforce24hWindow,
        messagesProvider,
        messagesKey,
        sessionProvider,
        templateSource,
        templateStatus,
        contactWaUserId,
        contactWaParentUserId,
      ] = await Promise.all([
        probeColumn('whatsapp_config', 'provider'),
        probeColumn('whatsapp_config', 'enforce_24h_window'),
        probeColumn('messages', 'provider'),
        probeColumn('messages', 'whatsapp_message_key'),
        probeColumn('whatsapp_sessions', 'provider'),
        probeColumn('message_templates', 'source'),
        probeColumn('message_templates', 'status'),
        probeColumn('contacts', 'wa_user_id'),
        probeColumn('contacts', 'wa_parent_user_id'),
      ]);
      const probes = {
        configProvider,
        enforce24hWindow,
        messagesProvider,
        messagesKey,
        sessionProvider,
        templateSource,
        templateStatus,
        contactWaUserId,
        contactWaParentUserId,
      };
      const errored = Object.entries(probes).filter(
        ([, probe]) => probe.state === 'error'
      );
      if (errored.length > 0) {
        return {
          ok: false,
          error: errored
            .map(([name, probe]) => `${name}: ${probe.detail}`)
            .join('; '),
        };
      }
      return {
        ok: true,
        columns: {
          configProvider: { exists: configProvider.state === 'present' },
          enforce24hWindow: { exists: enforce24hWindow.state === 'present' },
          messagesProvider: { exists: messagesProvider.state === 'present' },
          messagesKey: { exists: messagesKey.state === 'present' },
          sessionProvider: { exists: sessionProvider.state === 'present' },
          templateSource: { exists: templateSource.state === 'present' },
          templateStatus: { exists: templateStatus.state === 'present' },
          contactWaUserId: { exists: contactWaUserId.state === 'present' },
          contactWaParentUserId: { exists: contactWaParentUserId.state === 'present' },
        },
      };
    },
    async featureSchema(probes) {
      try {
        const results = {};
        let skipped = 0;
        for (const probe of probes) {
          if (probe.kind === 'column') {
            const result = await probeColumn(probe.table, probe.column);
            if (result.state === 'error') {
              return { ok: false, error: `${probe.key}: ${result.detail}` };
            }
            results[probe.key] = result.state === 'present';
          } else if (probe.kind === 'table') {
            const result = await probeTable(probe.table);
            if (result.state === 'error') {
              return { ok: false, error: `${probe.key}: ${result.detail}` };
            }
            results[probe.key] = result.state === 'present';
          } else {
            skipped += 1;
          }
        }
        return {
          ok: true,
          probed: {
            columns: true,
            tables: true,
            rpcs: false,
            constraints: false,
            indexes: false,
          },
          skipped,
          results,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
    async recovery() {
      return {
        ok: false,
        unavailable: true,
        error:
          'recovery state requires a direct Postgres connection (SUPABASE_DB_URL)',
      };
    },
    async tables() {
      const names = [...REQUIRED_TABLES, ...OPTIONAL_AUTH_TABLES];
      const probes = await Promise.all(
        names.map(async (name) => [name, await probeTable(name)])
      );
      const errored = probes.filter(([, probe]) => probe.state === 'error');
      if (errored.length > 0) {
        return {
          ok: false,
          error: errored
            .map(([name, probe]) => `${name}: ${probe.detail}`)
            .join('; '),
        };
      }
      const tables = { whatsapp_auth_schema: false };
      for (const [name, probe] of probes) {
        tables[name] = probe.state === 'present';
      }
      return { ok: true, tables };
    },
    async migrations() {
      return { available: false };
    },
    async accounts() {
      try {
        const cfgRes = await get(
          'whatsapp_config?select=account_id&order=account_id.asc'
        );
        if (cfgRes.status !== 200 || !Array.isArray(cfgRes.body)) {
          return {
            ok: false,
            error: `whatsapp_config query returned HTTP ${cfgRes.status}`,
          };
        }
        let sessions = [];
        try {
          const sesRes = await get('whatsapp_sessions?select=*');
          if (sesRes.status === 200 && Array.isArray(sesRes.body)) {
            sessions = sesRes.body;
          }
        } catch {
          sessions = [];
        }
        return { ok: true, configs: cfgRes.body, sessions };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
    async message(id) {
      try {
        const res = await get(
          `messages?id=eq.${encodeURIComponent(
            id
          )}&select=whatsapp_message_key,message_id,status&limit=1`
        );
        if (res.status === 200 && Array.isArray(res.body) && res.body[0]) {
          return res.body[0];
        }
        return null;
      } catch {
        return null;
      }
    },
    async close() {},
  };
}

export async function createDbProbe({ env, options, fetchImpl, timeoutMs }) {
  if (options.noDb) return null;
  const dbUrl = env.SUPABASE_DB_URL?.trim();
  if (dbUrl) return createPgProbe(dbUrl, timeoutMs);
  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (supabaseUrl && serviceKey) {
    return createRestProbe(supabaseUrl, serviceKey, fetchImpl, timeoutMs);
  }
  return null;
}

// ------------------------------------------------------------
// Verification run
// ------------------------------------------------------------

export async function runVerification(input = {}) {
  const env = input.env ?? process.env;
  const options = { ...DEFAULT_OPTIONS, ...(input.options ?? {}) };
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const now = input.now ?? (() => Date.now());
  const sleep =
    input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log =
    input.log ??
    (options.json
      ? (line) => console.error(line)
      : (line) => console.log(line));

  const startedAtMs = now();
  const runId = input.runId ?? makeRunId(startedAtMs);
  const targets = resolveTargets(options, env);
  const checks = [];
  const push = (id, title, status, detail, hint) => {
    checks.push({
      id,
      title,
      status,
      detail,
      ...(hint ? { hint } : {}),
    });
  };

  let dbProbe = null;
  let dbProbeError = null;
  if (input.dbProbe !== undefined) {
    dbProbe = input.dbProbe;
  } else {
    try {
      dbProbe = await createDbProbe({
        env,
        options,
        fetchImpl,
        timeoutMs: options.timeoutMs,
      });
    } catch (err) {
      dbProbeError = errorMessage(err);
    }
  }

  let workerSessions = [];
  let workerAuthStore = null;
  let accountsData = null;
  let accountsSummary = null;

  try {
    // ---- 1. App health ----
    try {
      const res = await fetchJson(
        fetchImpl,
        `${targets.appUrl}${APP_HEALTH_PATH}`,
        { headers: { accept: 'application/json' } },
        options.timeoutMs
      );
      const body = res.body;
      if (res.status === 200 && body?.status === 'ok') {
        push(
          'app.health',
          'App health endpoint',
          'pass',
          `200 ok, version ${body.version ?? 'unknown'}, database ${
            body.checks?.database ?? 'unknown'
          }`
        );
      } else {
        const detail = [
          `HTTP ${res.status}`,
          body?.status ? `status ${body.status}` : null,
          body?.checks?.database ? `database ${body.checks.database}` : null,
        ]
          .filter(Boolean)
          .join(', ');
        push(
          'app.health',
          'App health endpoint',
          'fail',
          detail,
          'Check the app container logs and Supabase connectivity; /api/health returns 503 when the database is unreachable.'
        );
      }
    } catch (err) {
      push(
        'app.health',
        'App health endpoint',
        'fail',
        `request failed: ${errorMessage(err)}`,
        `Verify the app is reachable at ${targets.appUrl}.`
      );
    }

    // ---- 2. Worker health ----
    if (!targets.workerUrl) {
      push(
        'worker.health',
        'Worker health endpoint',
        'skip',
        'WHATSAPP_WORKER_URL is not set',
        'Set WHATSAPP_WORKER_URL (for example http://worker:3100 inside Docker Compose) or pass --worker-url.'
      );
    } else {
      const headers = { accept: 'application/json' };
      if (targets.workerSecret) {
        headers[WORKER_SECRET_HEADER] = `Bearer ${targets.workerSecret}`;
      }
      try {
        const res = await fetchJson(
          fetchImpl,
          `${targets.workerUrl}${WORKER_HEALTH_PATH}`,
          { headers },
          options.timeoutMs
        );
        if (res.status === 401 || res.status === 403) {
          push(
            'worker.health',
            'Worker health endpoint',
            'fail',
            `HTTP ${res.status} — worker rejected the shared secret`,
            'Make sure WHATSAPP_WORKER_SECRET is identical on the app and worker services.'
          );
        } else if (res.status !== 200) {
          push(
            'worker.health',
            'Worker health endpoint',
            'fail',
            `HTTP ${res.status}`,
            'Check `docker compose logs worker` and that the worker service is running.'
          );
        } else {
          const body = res.body;
          workerSessions = normalizeWorkerSessions(body);
          if (typeof body?.authStore === 'string') {
            workerAuthStore = body.authStore;
          }
          const sessionCount = workerSessionCount(body);
          const queue = normalizeWorkerQueue(body);
          const healthy = body?.ok === true;
          const parts = [`200 ${healthy ? 'ok' : 'not ok'}`];
          if (typeof body?.workerId === 'string' && body.workerId) {
            parts.push(`worker ${body.workerId}`);
          }
          if (typeof body?.authStore === 'string') {
            parts.push(`auth store: ${body.authStore}`);
          }
          if (sessionCount !== null) {
            parts.push(`${sessionCount} active session(s)`);
          }
          if (workerSessions.length > 0) {
            const attention = workerSessions.filter((session) =>
              ATTENTION_SESSION_STATUSES.has(session.status)
            );
            const listed = workerSessions
              .slice(0, 5)
              .map(
                (session) =>
                  `${session.accountId}=${session.status ?? 'unknown'}`
              )
              .join(', ');
            parts.push(
              `sessions: ${listed}${
                workerSessions.length > 5 ? ', …' : ''
              }${
                attention.length > 0
                  ? ` (attention: ${attention.length})`
                  : ''
              }`
            );
          }
          if (body?.embedded === true) parts.push('embedded mode');
          if (queue) {
            const queueParts = [];
            if (queue.queued !== null)
              queueParts.push(`${queue.queued} queued`);
            if (queue.processing !== null)
              queueParts.push(`${queue.processing} processing`);
            if (queue.failed !== null)
              queueParts.push(`${queue.failed} failed`);
            if (queue.oldestAgeMs !== null) {
              queueParts.push(
                `oldest queued ${Math.round(queue.oldestAgeMs / 1000)}s`
              );
            }
            parts.push(`queue: ${queueParts.join(', ')}`);
          } else if (body && body.queue === null) {
            parts.push('queue: unavailable');
          }
          push(
            'worker.health',
            'Worker health endpoint',
            healthy ? 'pass' : 'warn',
            parts.join('; '),
            healthy
              ? undefined
              : 'Worker reports not ok — inspect `docker compose logs worker` and the session summaries.'
          );
        }
      } catch (err) {
        push(
          'worker.health',
          'Worker health endpoint',
          'fail',
          `request failed: ${errorMessage(err)}`,
          `Verify the worker is reachable at ${targets.workerUrl} (inside Compose: docker compose exec app node scripts/verify-whatsapp-web.mjs).`
        );
      }
    }

    // ---- 2b. Endpoint guards (unauthenticated GETs must be rejected) ----
    {
      const results = [];
      for (const probe of GUARD_PROBES) {
        try {
          const res = await fetchJson(
            fetchImpl,
            `${targets.appUrl}${probe.path}`,
            { headers: { accept: 'application/json' } },
            options.timeoutMs
          );
          results.push({ probe, status: res.status, error: null });
        } catch (err) {
          results.push({ probe, status: null, error: errorMessage(err) });
        }
      }
      const failed = results.filter(
        ({ probe, status }) =>
          status === null || evaluateGuardResult(probe, status) !== 'pass'
      );
      if (failed.length > 0) {
        push(
          'app.guards',
          'Endpoint guards (unauthenticated GETs rejected)',
          'fail',
          failed
            .map(({ probe, status, error }) =>
              status === null
                ? `GET ${probe.path} failed: ${error}`
                : `GET ${probe.path} returned HTTP ${status} (expected ${describeGuardExpectation(probe)})`
            )
            .join('; '),
          'An endpoint that should require auth/signature answered differently — check the route guards and whether the app is behind an auth proxy.'
        );
      } else {
        push(
          'app.guards',
          'Endpoint guards (unauthenticated GETs rejected)',
          'pass',
          `${results.length}/${results.length} guarded endpoints rejected unauthenticated/invalid GETs (${results
            .map(({ probe, status }) => `${probe.path} → ${status}`)
            .join(', ')})`
        );
      }
    }

    // ---- 3. Database checks ----
    const migrationTitle = `Migration history ${migrationRangeLabel()}`;
    if (!dbProbe) {
      const detail = options.noDb
        ? 'skipped by --no-db'
        : dbProbeError
          ? `database probe failed to start: ${dbProbeError}`
          : 'no database access configured';
      const status = dbProbeError && !options.noDb ? 'fail' : 'skip';
      const hint = options.noDb
        ? undefined
        : 'Set SUPABASE_DB_URL (direct Postgres) or NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY for schema checks.';
      push(
        'db.schema_columns',
        'WhatsApp schema columns (migrations 079/080/094/097)',
        status,
        detail,
        hint
      );
      push(
        'db.worker_tables',
        'Worker tables (migrations 076/078)',
        status,
        detail,
        hint
      );
      push('db.migrations', migrationTitle, status, detail, hint);
      push(
        'db.feature_schema',
        'Feature schema (guardrails, identity, reliability, broadcast inbox, cache, indexes)',
        status,
        detail,
        hint
      );
      push(
        'db.recovery',
        'Recovery state (leases, commands, queue, events, cache, reactions)',
        status,
        detail,
        hint
      );
    } else {
      // 3a. Final Baileys-only schema columns
      try {
        const result = await dbProbe.columns();
        if (!result.ok) {
          push(
            'db.schema_columns',
            'WhatsApp schema columns (migrations 079/080/094/097)',
            'fail',
            `could not inspect columns: ${result.error}`,
            'Check the database credentials / connection.'
          );
        } else {
          const {
            configProvider,
            enforce24hWindow,
            messagesProvider,
            messagesKey,
            sessionProvider,
            templateSource,
            templateStatus,
            contactWaUserId,
            contactWaParentUserId,
          } = result.columns;
          const cleanDefault = (value) =>
            String(value)
              .replace(/::[a-z ]+$/, '')
              .replace(/'/g, '');
          const missing = [];
          if (!enforce24hWindow?.exists)
            missing.push('whatsapp_config.enforce_24h_window');
          if (!messagesKey?.exists)
            missing.push('messages.whatsapp_message_key');
          const stale = [];
          if (configProvider?.exists) stale.push('whatsapp_config.provider');
          if (messagesProvider?.exists) stale.push('messages.provider');
          if (sessionProvider?.exists) stale.push('whatsapp_sessions.provider');
          if (templateSource?.exists) stale.push('message_templates.source');
          const staleRemoval = [];
          if (
            configProvider?.exists ||
            messagesProvider?.exists ||
            sessionProvider?.exists ||
            templateSource?.exists
          ) {
            staleRemoval.push(
              '094_whatsapp_cloud_api_removal.sql (drops Meta/provider/source columns)'
            );
          }
          if (contactWaUserId?.exists) stale.push('contacts.wa_user_id');
          if (contactWaParentUserId?.exists) stale.push('contacts.wa_parent_user_id');
          if (contactWaUserId?.exists || contactWaParentUserId?.exists) {
            staleRemoval.push(
              '097_remove_legacy_bsuid.sql (drops contacts.wa_user_id/wa_parent_user_id)'
            );
          }
          if (missing.length > 0) {
            push(
              'db.schema_columns',
              'WhatsApp schema columns (migrations 079/080/094/097)',
              'fail',
              `missing column(s): ${missing.join(', ')}`,
              'Apply migrations 079_whatsapp_templates_local.sql and 080_messages_provider_key.sql.'
            );
          } else if (stale.length > 0) {
            push(
              'db.schema_columns',
              'WhatsApp schema columns (migrations 079/080/094/097)',
              'fail',
              `stale column(s) still present: ${stale.join(', ')}`,
              `Apply ${staleRemoval.join(' and ')}.`
            );
          } else {
            const guardrailDefault = enforce24hWindow?.defaultValue
              ? ` (default ${cleanDefault(enforce24hWindow.defaultValue)})`
              : '';
            const statusDefault = templateStatus?.defaultValue
              ? cleanDefault(templateStatus.defaultValue)
              : '';
            const statusBad = statusDefault && statusDefault !== 'APPROVED';
            push(
              'db.schema_columns',
              'WhatsApp schema columns (migrations 079/080/094/097)',
              statusBad ? 'fail' : 'pass',
              `whatsapp_config.enforce_24h_window${guardrailDefault}, messages.whatsapp_message_key present; Meta/provider/source/BSUID columns absent${
                statusBad
                  ? `; message_templates.status default ${statusDefault} (expected APPROVED)`
                  : ''
              }`,
              statusBad
                ? 'Apply 094_whatsapp_cloud_api_removal.sql (message_templates.status DEFAULT APPROVED).'
                : undefined
            );
          }
        }
      } catch (err) {
        push(
          'db.schema_columns',
          'WhatsApp schema columns (migrations 079/080/094/097)',
          'fail',
          `could not inspect columns: ${errorMessage(err)}`
        );
      }

      // 3b. Worker tables + auth store
      try {
        const result = await dbProbe.tables();
        if (!result.ok) {
          push(
            'db.worker_tables',
            'Worker tables (migrations 076/078)',
            'fail',
            `could not inspect tables: ${result.error}`,
            'Check the database credentials / connection.'
          );
        } else {
          const tables = result.tables;
          const missing = REQUIRED_TABLES.filter((name) => !tables[name]);
          const hasAuthSchema = Boolean(tables.whatsapp_auth_schema);
          const hasAuthCreds = Boolean(tables.whatsapp_auth_creds);
          const hasAuthKeys = Boolean(tables.whatsapp_auth_keys);
          const authParts = [];
          if (hasAuthSchema) authParts.push('schema whatsapp_auth');
          if (hasAuthCreds && hasAuthKeys)
            authParts.push('tables whatsapp_auth_creds + whatsapp_auth_keys');
          else if (hasAuthCreds || hasAuthKeys)
            authParts.push('partial encrypted auth tables');
          let authMode =
            authParts.length > 0 ? authParts.join(' + ') : 'not detected';
          if (workerAuthStore) {
            authMode += ` (worker reports authStore=${workerAuthStore})`;
          }
          if (missing.length > 0) {
            push(
              'db.worker_tables',
              'Worker tables (migrations 076/078)',
              'fail',
              `missing table(s): ${missing.join(', ')}`,
              'Apply migrations 076_whatsapp_sessions.sql and 078_whatsapp_commands_queue.sql.'
            );
          } else if (!hasAuthSchema && !hasAuthCreds && !hasAuthKeys) {
            push(
              'db.worker_tables',
              'Worker tables (migrations 076/078)',
              'warn',
              `whatsapp_sessions, whatsapp_session_commands, whatsapp_outbound_queue present; auth store not detected`,
              'Expected either the whatsapp_auth Postgres schema or the whatsapp_auth_creds/whatsapp_auth_keys tables (migration 077). Pairing will fail without an auth store.'
            );
          } else if (!hasAuthSchema && hasAuthCreds !== hasAuthKeys) {
            push(
              'db.worker_tables',
              'Worker tables (migrations 076/078)',
              'warn',
              `whatsapp_sessions, whatsapp_session_commands, whatsapp_outbound_queue present; ${authMode}`,
              'Both whatsapp_auth_creds and whatsapp_auth_keys are needed for the encrypted auth store.'
            );
          } else {
            push(
              'db.worker_tables',
              'Worker tables (migrations 076/078)',
              'pass',
              `whatsapp_sessions, whatsapp_session_commands, whatsapp_outbound_queue present; auth store: ${authMode}`
            );
          }
        }
      } catch (err) {
        push(
          'db.worker_tables',
          'Worker tables (migrations 076/078)',
          'fail',
          `could not inspect tables: ${errorMessage(err)}`
        );
      }

      // 3c. Migration history
      if (dbProbe.mode !== 'pg') {
        push(
          'db.migrations',
          migrationTitle,
          'skip',
          'migration history requires a direct Postgres connection (SUPABASE_DB_URL); schema probes above are authoritative',
          'Set SUPABASE_DB_URL to verify the supabase_migrations.schema_migrations history.'
        );
      } else {
        try {
          const result = await dbProbe.migrations();
          if (!result.available) {
            push(
              'db.migrations',
              migrationTitle,
              'skip',
              result.error
                ? `migration history unavailable: ${result.error}`
                : 'supabase_migrations.schema_migrations not found; schema probes above are authoritative'
            );
          } else {
            const missing = findMissingMigrations(result.versions);
            const missingRequired = missing.filter(
              (m) => m.requirement === 'required'
            );
            const missingExpected = missing.filter(
              (m) => m.requirement === 'expected'
            );
            const missingConditional = missing.filter(
              (m) => m.requirement === 'conditional'
            );
            const requiredCount = MIGRATION_EXPECTATIONS.filter(
              (m) => m.requirement === 'required'
            ).length;
            const range = migrationRangeLabel();
            if (
              result.versions.length > 0 &&
              missingRequired.length === requiredCount
            ) {
              push(
                'db.migrations',
                migrationTitle,
                'warn',
                `migration history format not recognized (found ${result.versions.length} row(s), none matching ${range})`,
                'Schema probes above remain authoritative; check supabase_migrations.schema_migrations.version values.'
              );
            } else if (missingRequired.length > 0) {
              push(
                'db.migrations',
                migrationTitle,
                'fail',
                `missing required migration(s): ${missingRequired
                  .map((m) => `${m.version} (${m.file})`)
                  .join(', ')}`,
                'Apply the pending migrations before verifying.'
              );
            } else if (missingExpected.length > 0) {
              push(
                'db.migrations',
                migrationTitle,
                'warn',
                `required migrations present; missing: ${missingExpected
                  .map((m) => `${m.version} (${m.description})`)
                  .join(', ')}`,
                'Apply the pending migrations before the full rollout.'
              );
            } else {
              const notes = [];
              if (missingConditional.length > 0) {
                notes.push(
                  `${missingConditional
                    .map((m) => m.version)
                    .join(
                      ', '
                    )} not recorded (expected only with the encrypted auth store)`
                );
              }
              push(
                'db.migrations',
                migrationTitle,
                'pass',
                `${range} applied${notes.length ? `; ${notes.join('; ')}` : ''}`
              );
            }
          }
        } catch (err) {
          push(
            'db.migrations',
            migrationTitle,
            'fail',
            `could not read migration history: ${errorMessage(err)}`
          );
        }
      }

      // 3d. Feature schema (columns/tables/RPCs/constraints the code relies on)
      try {
        const result = await dbProbe.featureSchema(FEATURE_SCHEMA_PROBES);
        if (!result.ok) {
          push(
            'db.feature_schema',
            'Feature schema (guardrails, identity, reliability, broadcast inbox, cache, indexes)',
            'fail',
            `could not inspect feature schema: ${result.error}`,
            'Check the database credentials / connection.'
          );
        } else {
          const missing = FEATURE_SCHEMA_PROBES.filter(
            (probe) =>
              result.results[probe.key] === false
          );
          const notes = [];
          if (!result.probed.rpcs) {
            const skippedRpcs = FEATURE_SCHEMA_PROBES.filter(
              (p) => p.kind === 'rpc' && !(p.key in result.results)
            ).length;
            if (skippedRpcs > 0) notes.push(`${skippedRpcs} RPC probe(s) need direct Postgres`);
          }
          if (!result.probed.constraints) {
            const skippedConstraints = FEATURE_SCHEMA_PROBES.filter(
              (p) => p.kind === 'constraint' && !(p.key in result.results)
            ).length;
            if (skippedConstraints > 0)
              notes.push(`${skippedConstraints} constraint probe(s) need direct Postgres`);
          }
          if (!result.probed.indexes) {
            const skippedIndexes = FEATURE_SCHEMA_PROBES.filter(
              (p) => p.kind === 'index' && !(p.key in result.results)
            ).length;
            if (skippedIndexes > 0)
              notes.push(`${skippedIndexes} index probe(s) need direct Postgres`);
          }
          if (missing.length > 0) {
            push(
              'db.feature_schema',
              'Feature schema (guardrails, identity, reliability, broadcast inbox, cache, indexes)',
              'fail',
              `missing: ${missing
                .map(
                  (probe) =>
                    `${probe.key} (${probe.description}; ${probe.migration})`
                )
                .join('; ')}`,
              'Apply the pending migrations listed above before verifying.'
            );
          } else {
            const checked = Object.keys(result.results).length;
            push(
              'db.feature_schema',
              'Feature schema (guardrails, identity, reliability, broadcast inbox, cache, indexes)',
              'pass',
              `${checked}/${FEATURE_SCHEMA_PROBES.length} feature schema probe(s) present${
                notes.length ? `; ${notes.join('; ')}` : ''
              }`
            );
          }
        }
      } catch (err) {
        push(
          'db.feature_schema',
          'Feature schema (guardrails, identity, reliability, broadcast inbox, cache, indexes)',
          'fail',
          `could not inspect feature schema: ${errorMessage(err)}`
        );
      }

      // 3e. Recovery state (stale leases, pending commands, queue/event backlog)
      if (dbProbe.mode !== 'pg') {
        push(
          'db.recovery',
          'Recovery state (leases, commands, queue, events, cache, reactions)',
          'skip',
          'recovery state requires a direct Postgres connection (SUPABASE_DB_URL)',
          'Set SUPABASE_DB_URL to inspect stale leases and queue/event backlog.'
        );
      } else {
        try {
          const snapshot = await dbProbe.recovery();
          if (snapshot?.unavailable) {
            push(
              'db.recovery',
              'Recovery state (leases, commands, queue, events, cache, reactions)',
              'skip',
              snapshot.error ?? 'recovery state unavailable',
              'Set SUPABASE_DB_URL to inspect stale leases and queue/event backlog.'
            );
          } else {
            const summary = summarizeRecovery(snapshot);
            push(
              'db.recovery',
              'Recovery state (leases, commands, queue, events, cache, reactions)',
              summary.status,
              summary.detail,
              summary.hint
            );
          }
        } catch (err) {
          push(
            'db.recovery',
            'Recovery state (leases, commands, queue, events, cache, reactions)',
            'fail',
            `could not inspect recovery state: ${errorMessage(err)}`
          );
        }
      }
    }

    // ---- 4. Accounts: session status ----
    let accountsError = null;
    if (dbProbe) {
      try {
        accountsData = await dbProbe.accounts();
        if (!accountsData.ok) {
          accountsError = accountsData.error;
          accountsData = null;
        }
      } catch (err) {
        accountsError = errorMessage(err);
        accountsData = null;
      }
    }
    if (accountsData) {
      accountsSummary = summarizeAccounts(
        accountsData.configs,
        accountsData.sessions
      );
      if (accountsSummary.total === 0) {
        push(
          'accounts.sessions',
          'Account session status',
          'warn',
          'no whatsapp_config rows found',
          'Connect a WhatsApp account in Settings → WhatsApp first.'
        );
      } else if (accountsSummary.attention.length > 0) {
        const listed = accountsSummary.attention
          .slice(0, 5)
          .map(describeAccount)
          .join(', ');
        push(
          'accounts.sessions',
          'Account session status',
          'fail',
          `${accountsSummary.total} account(s); attention: ${listed}${
            accountsSummary.attention.length > 5 ? ', …' : ''
          }`,
          'A Baileys session is in a terminal/attention state. Open Settings → WhatsApp for the account (or check worker logs) — banned/logged_out/conflict need action, not a restart loop.'
        );
      } else if (
        accountsSummary.missingSession.length > 0 ||
        accountsSummary.unpaired.length > 0
      ) {
        const pending = [
          ...accountsSummary.missingSession,
          ...accountsSummary.unpaired,
        ]
          .slice(0, 5)
          .map(describeAccount)
          .join(', ');
        push(
          'accounts.sessions',
          'Account session status',
          'warn',
          `${accountsSummary.total} account(s); not connected: ${pending}${
            accountsSummary.missingSession.length +
              accountsSummary.unpaired.length >
            5
              ? ', …'
              : ''
          }`,
          'Start the worker and pair the account via Settings → WhatsApp (session connect → scan QR).'
        );
      } else {
        push(
          'accounts.sessions',
          'Account session status',
          'pass',
          `${accountsSummary.total} account(s), all connected`
        );
      }
    } else if (workerSessions.length > 0) {
      const attention = workerSessions.filter((s) =>
        ATTENTION_SESSION_STATUSES.has(s.status)
      );
      const connected = workerSessions.filter((s) => s.status === 'connected');
      const detail = `from worker /health: ${connected.length}/${workerSessions.length} connected${
        attention.length > 0
          ? `; attention: ${attention
              .map((s) => `${s.accountId} (${s.status})`)
              .join(', ')}`
          : ''
      }`;
      push(
        'accounts.sessions',
        'Account session status',
        attention.length > 0
          ? 'fail'
          : connected.length === workerSessions.length
            ? 'pass'
            : 'warn',
        detail,
        'Database access was unavailable — per-account attention-state detail requires SUPABASE_DB_URL or Supabase REST env.'
      );
    } else if (accountsError) {
      push(
        'accounts.sessions',
        'Account session status',
        'fail',
        `could not read accounts: ${accountsError}`,
        'Check database access (SUPABASE_DB_URL or Supabase REST env).'
      );
    } else {
      push(
        'accounts.sessions',
        'Account session status',
        'skip',
        'no database access and no worker session list available',
        'Configure SUPABASE_DB_URL or Supabase REST env, and set WHATSAPP_WORKER_URL.'
      );
    }

    // ---- 5. API v1 smoke test (guarded) ----
    let smokeResult = null;
    let smokeInbound = null;
    const authHeaders = targets.apiKey
      ? {
          authorization: `Bearer ${targets.apiKey}`,
          accept: 'application/json',
        }
      : null;
    const listConversationMessages = async (conversationId) => {
      const res = await fetchJson(
        fetchImpl,
        `${targets.appUrl}/api/v1/conversations/${encodeURIComponent(
          conversationId
        )}/messages?limit=20`,
        { headers: authHeaders },
        options.timeoutMs
      );
      if (res.status !== 200 || !Array.isArray(res.body?.data)) {
        return {
          ok: false,
          status: res.status,
          error: parseApiErrorPayload(res.body),
        };
      }
      return { ok: true, status: res.status, messages: res.body.data };
    };

    if (!options.smoke) {
      push(
        'smoke.send',
        'API v1 send smoke test',
        'skip',
        'read-only run; pass --smoke with WACRM_API_KEY and WACRM_SMOKE_TO to send one tagged test message'
      );
      push(
        'smoke.receipt',
        'Delivery receipt for smoke message',
        'skip',
        'requires --smoke and --wait-receipt'
      );
      push(
        'smoke.receive',
        'Inbound reply to smoke message',
        'skip',
        'requires --smoke and --wait-reply'
      );
      push(
        'smoke.persistence',
        'Stored message key for smoke message',
        'skip',
        'requires --smoke and database access'
      );
    } else if (!authHeaders) {
      push(
        'smoke.send',
        'API v1 send smoke test',
        'fail',
        'WACRM_API_KEY is not set',
        'Create an API key in Settings → API keys with messages:send, messages:read and conversations:read, and export WACRM_API_KEY.'
      );
      push(
        'smoke.receipt',
        'Delivery receipt for smoke message',
        'skip',
        'smoke send did not run'
      );
      push(
        'smoke.receive',
        'Inbound reply to smoke message',
        'skip',
        'smoke send did not run'
      );
    } else if (!targets.smokeTo || !isE164(targets.smokeTo)) {
      push(
        'smoke.send',
        'API v1 send smoke test',
        'fail',
        targets.smokeTo
          ? 'WACRM_SMOKE_TO is not an E.164 phone number (expected e.g. +14155550123)'
          : 'WACRM_SMOKE_TO is not set',
        'Set WACRM_SMOKE_TO to the phone of a test device that can reply (E.164 with leading +).'
      );
      push(
        'smoke.receipt',
        'Delivery receipt for smoke message',
        'skip',
        'smoke send did not run'
      );
      push(
        'smoke.receive',
        'Inbound reply to smoke message',
        'skip',
        'smoke send did not run'
      );
    } else {
      let sendFailure = null;
      try {
        const meRes = await fetchJson(
          fetchImpl,
          `${targets.appUrl}/api/v1/me`,
          { headers: authHeaders },
          options.timeoutMs
        );
        if (meRes.status !== 200 || !meRes.body?.data) {
          const err = parseApiErrorPayload(meRes.body);
          sendFailure = {
            detail: `GET /api/v1/me returned HTTP ${meRes.status}${
              err ? ` (${err.code})` : ''
            }`,
            hint:
              hintForSendError(err?.code) ??
              'Check WACRM_API_KEY and the app URL.',
          };
        } else {
          const scopes = Array.isArray(meRes.body.data.key?.scopes)
            ? meRes.body.data.key.scopes
            : [];
          const missingScopes = SMOKE_REQUIRED_SCOPES.filter(
            (scope) => !scopes.includes(scope)
          );
          const accountId = meRes.body.data.account?.id ?? null;
          if (missingScopes.length > 0) {
            sendFailure = {
              detail: `API key is missing scope(s): ${missingScopes.join(', ')}`,
              hint: 'Grant the key messages:send, messages:read and conversations:read (or create a new key).',
            };
          } else {
            const smokeText = buildSmokeText(runId, targets.smokeText);
            const sendRes = await fetchJson(
              fetchImpl,
              `${targets.appUrl}/api/v1/messages`,
              {
                method: 'POST',
                headers: { ...authHeaders, 'content-type': 'application/json' },
                body: JSON.stringify({
                  to: targets.smokeTo,
                  type: 'text',
                  text: smokeText,
                }),
              },
              options.timeoutMs
            );
            if (sendRes.status !== 201 || !sendRes.body?.data?.message_id) {
              const err = parseApiErrorPayload(sendRes.body);
              sendFailure = {
                detail: `POST /api/v1/messages returned HTTP ${sendRes.status}${
                  err
                    ? ` (${err.code})${err.message ? `: ${err.message}` : ''}`
                    : ''
                }`,
                hint: hintForSendError(err?.code),
              };
            } else {
              const data = sendRes.body.data;
              if (!data.whatsapp_message_id) {
                sendFailure = {
                  detail:
                    'POST /api/v1/messages returned 201 but no whatsapp_message_id',
                  hint: 'The public API contract requires whatsapp_message_id; check send-message.ts.',
                };
              } else {
                const list = await listConversationMessages(
                  data.conversation_id
                );
                const outbound = list.ok
                  ? (list.messages.find((m) => m.id === data.message_id) ??
                    null)
                  : null;
                if (!outbound) {
                  sendFailure = {
                    detail: `message ${data.message_id} sent but not visible in GET /api/v1/conversations/${data.conversation_id}/messages (HTTP ${list.status})`,
                    hint: 'Check app logs for the conversation messages route and the messages row.',
                  };
                } else {
                  smokeResult = {
                    accountId,
                    messageId: data.message_id,
                    conversationId: data.conversation_id,
                    whatsappMessageId: data.whatsapp_message_id,
                    outboundCreatedAt: outbound.created_at ?? null,
                    status: outbound.status ?? null,
                  };
                  push(
                    'smoke.send',
                    'API v1 send smoke test',
                    'pass',
                    `sent to ${targets.smokeTo} via API v1; message_id=${
                      data.message_id
                    }, status=${outbound.status ?? 'unknown'}, whatsapp_message_id present`
                  );
                }
              }
            }
          }
        }
      } catch (err) {
        sendFailure = {
          detail: `smoke request failed: ${errorMessage(err)}`,
          hint: `Verify the app is reachable at ${targets.appUrl}.`,
        };
      }
      if (sendFailure) {
        push(
          'smoke.send',
          'API v1 send smoke test',
          'fail',
          sendFailure.detail,
          sendFailure.hint
        );
      }

      // 5a. Receipt wait
      if (!smokeResult) {
        push(
          'smoke.receipt',
          'Delivery receipt for smoke message',
          'skip',
          'smoke send did not complete'
        );
      } else if (options.waitReceiptSec <= 0) {
        push(
          'smoke.receipt',
          'Delivery receipt for smoke message',
          'skip',
          'requires --smoke and --wait-receipt <seconds>',
          'Pass --wait-receipt 60 to wait for delivered/read on the smoke message.'
        );
      } else {
        const deadline = now() + options.waitReceiptSec * 1000;
        const started = now();
        let lastStatus = smokeResult.status;
        let passed = false;
        let failed = false;
        while (true) {
          const list = await listConversationMessages(
            smokeResult.conversationId
          );
          if (list.ok) {
            const row = list.messages.find(
              (m) => m.id === smokeResult.messageId
            );
            if (row) {
              lastStatus = row.status ?? lastStatus;
              if (lastStatus === 'delivered' || lastStatus === 'read') {
                passed = true;
                break;
              }
              if (lastStatus === 'failed') {
                failed = true;
                break;
              }
            }
          }
          if (now() >= deadline) break;
          await sleep(POLL_INTERVAL_MS);
        }
        const elapsed = ((now() - started) / 1000).toFixed(1);
        if (passed) {
          push(
            'smoke.receipt',
            'Delivery receipt for smoke message',
            'pass',
            `status=${lastStatus} after ${elapsed}s`
          );
        } else if (failed) {
          push(
            'smoke.receipt',
            'Delivery receipt for smoke message',
            'fail',
            `message status=failed after ${elapsed}s`,
            'Check the message error reason in the inbox / worker logs and the session status.'
          );
        } else {
          push(
            'smoke.receipt',
            'Delivery receipt for smoke message',
            'warn',
            `status still ${lastStatus ?? 'unknown'} after ${elapsed}s`,
            'Delivery receipts can lag or be disabled on the recipient phone; check the inbox and worker logs.'
          );
        }
      }

      // 5b. Inbound reply wait
      if (!smokeResult) {
        push(
          'smoke.receive',
          'Inbound reply to smoke message',
          'skip',
          'smoke send did not complete'
        );
      } else if (options.waitReplySec <= 0) {
        push(
          'smoke.receive',
          'Inbound reply to smoke message',
          'skip',
          'requires --smoke and --wait-reply <seconds>',
          `Pass --wait-reply 90 and reply from ${targets.smokeTo} to the smoke message.`
        );
      } else {
        log(
          `Reply from ${targets.smokeTo} to the verification message within ${options.waitReplySec}s…`
        );
        const deadline = now() + options.waitReplySec * 1000;
        const started = now();
        let inbound = null;
        while (true) {
          const list = await listConversationMessages(
            smokeResult.conversationId
          );
          if (list.ok) {
            inbound =
              list.messages.find(
                (m) =>
                  m.direction === 'inbound' &&
                  isReplyAfterOutbound(
                    m.created_at,
                    smokeResult.outboundCreatedAt
                  )
              ) ?? null;
            if (inbound) break;
          }
          if (now() >= deadline) break;
          await sleep(POLL_INTERVAL_MS);
        }
        const elapsed = ((now() - started) / 1000).toFixed(1);
        if (inbound) {
          smokeInbound = inbound;
          push(
            'smoke.receive',
            'Inbound reply to smoke message',
            'pass',
            `inbound reply received after ${elapsed}s (message_id=${
              inbound.id ?? 'unknown'
            }, text=${JSON.stringify(
              typeof inbound.content_text === 'string'
                ? inbound.content_text.slice(0, 80)
                : ''
            )})`
          );
        } else {
          push(
            'smoke.receive',
            'Inbound reply to smoke message',
            'fail',
            `no inbound reply from ${targets.smokeTo} within ${options.waitReplySec}s`,
            'Check the session is connected, the worker can reach /api/internal/whatsapp/events, and WHATSAPP_WORKER_SECRET matches on both services.'
          );
        }
      }
    }

    // 5c. Persistence of the Baileys message key
    if (!smokeResult) {
      if (!options.smoke) {
        // already pushed skip above
      } else {
        push(
          'smoke.persistence',
          'Stored message key for smoke message',
          'skip',
          'smoke send did not complete'
        );
      }
    } else if (!dbProbe) {
      push(
        'smoke.persistence',
        'Stored message key for smoke message',
        'skip',
        'requires database access (SUPABASE_DB_URL or Supabase REST env)'
      );
    } else {
      try {
        const row = await dbProbe.message(smokeResult.messageId);
        if (!row) {
          push(
            'smoke.persistence',
            'Stored message key for smoke message',
            'fail',
            `messages row ${smokeResult.messageId} not found in the database`,
            'Check the app writes the sent message row (send-message.ts) and that the harness points at the same database.'
          );
        } else if (!row.whatsapp_message_key) {
          push(
            'smoke.persistence',
            'Stored message key for smoke message',
            'warn',
            'whatsapp_message_key is null',
            'Baileys rows should keep the message key for reactions, quotes and receipts.'
          );
        } else {
          push(
            'smoke.persistence',
            'Stored message key for smoke message',
            'pass',
            'whatsapp_message_key present'
          );
        }
      } catch (err) {
        push(
          'smoke.persistence',
          'Stored message key for smoke message',
          'fail',
          `could not read the messages row: ${errorMessage(err)}`
        );
      }
    }

    // 5d. Persistence of the inbound reply (Baileys key)
    const inboundTitle = 'Stored message key for inbound reply';
    if (!options.smoke) {
      push(
        'smoke.inbound_persistence',
        inboundTitle,
        'skip',
        'requires --smoke with --wait-reply and database access'
      );
    } else if (!smokeInbound || !smokeInbound.id) {
      push(
        'smoke.inbound_persistence',
        inboundTitle,
        'skip',
        'no inbound reply observed (requires --wait-reply and a reply from WACRM_SMOKE_TO)'
      );
    } else if (!dbProbe) {
      push(
        'smoke.inbound_persistence',
        inboundTitle,
        'skip',
        'requires database access (SUPABASE_DB_URL or Supabase REST env)'
      );
    } else {
      try {
        const row = await dbProbe.message(smokeInbound.id);
        if (!row) {
          push(
            'smoke.inbound_persistence',
            inboundTitle,
            'fail',
            `messages row ${smokeInbound.id} for the inbound reply not found in the database`,
            'Check the inbound pipeline persists worker events (POST /api/internal/whatsapp/events) against the same database.'
          );
        } else if (!row.whatsapp_message_key) {
          push(
            'smoke.inbound_persistence',
            inboundTitle,
            'warn',
            'inbound whatsapp_message_key is null',
            'Baileys rows should keep the message key for reactions, quotes and replies.'
          );
        } else {
          push(
            'smoke.inbound_persistence',
            inboundTitle,
            'pass',
            'inbound whatsapp_message_key present'
          );
        }
      } catch (err) {
        push(
          'smoke.inbound_persistence',
          inboundTitle,
          'fail',
          `could not read the inbound messages row: ${errorMessage(err)}`
        );
      }
    }
  } finally {
    if (dbProbe && input.dbProbe === undefined) {
      await dbProbe.close?.();
    }
  }

  const summary = summarizeChecks(checks);
  return {
    ok: summary.ok,
    runId,
    startedAt: new Date(startedAtMs).toISOString(),
    durationMs: now() - startedAtMs,
    context: {
      appUrl: targets.appUrl,
      workerUrl: targets.workerUrl,
      db: dbProbe ? dbProbe.label : 'not configured',
      smoke: Boolean(options.smoke),
    },
    checks,
    summary,
  };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(parsed.error);
    console.error('');
    console.error(USAGE);
    return EXIT_USAGE;
  }
  if (parsed.options.help) {
    console.log(USAGE);
    return EXIT_OK;
  }
  const result = await runVerification({
    ...deps,
    options: { ...parsed.options, ...(deps.options ?? {}) },
  });
  const output = parsed.options.json
    ? formatJsonReport(result)
    : formatHumanReport(result);
  console.log(output);
  return result.summary.fail > 0 ? EXIT_FAILED : EXIT_OK;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(
        err instanceof Error ? (err.stack ?? err.message) : String(err)
      );
      process.exitCode = EXIT_FAILED;
    }
  );
}
