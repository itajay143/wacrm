# WhatsApp Web (Baileys) verification

This page covers the automated checks and the live verification harness
for the Baileys-only stack. Related:
[rollout guide](whatsapp-web-baileys-rollout.md) ·
[quick-start](whatsapp-web-baileys-quickstart.md) ·
[provider guide](whatsapp-web-baileys.md) ·
[Cloud API removal notes](whatsapp-web-baileys-cloud-api-removal.md).

## 1. Automated local checks

Run from the repository root:

```bash
npm ci
npx tsc --noEmit
npm test
npm run lint
NEXT_PUBLIC_SUPABASE_URL=https://ci.example.supabase.co \
NEXT_PUBLIC_SUPABASE_ANON_KEY=ci-dummy-anon-key \
ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000 \
  npm run build
npm run worker:build
npm audit --omit=dev --audit-level=high
(cd mcp-server && npm ci && npm run typecheck && npm audit --omit=dev --audit-level=high)
```

Database checks (local PostgreSQL 16 or CI):

- Replay every file in `supabase/migrations/` in numeric order on a
  clean database — the final set is 94 files (`001`–`089` plus `092`–`098`).
- Re-run `094_whatsapp_cloud_api_removal.sql` through
  `098_performance_indexes.sql` to confirm idempotency, then re-run the
  checks below.
- Run every `supabase/ci/*.sql` suite in order:
  `automation-loops`, `verify-schema`, `cross-account-links`,
  `message-cache`, `new-project-grants` (before and after `064`),
  `former-admin`, `tenant-write`, `secret-columns`.

## 2. Live verification harness

`npm run verify:whatsapp-web` runs against a deployed app + worker.
Read-only by default; `--smoke` sends exactly one tagged text message to
an explicitly configured test phone.

```bash
# Read-only pass
npm run verify:whatsapp-web -- --app-url https://crm.example.com

# Guarded smoke test
WACRM_API_KEY=wacrm_live_xxx WACRM_SMOKE_TO=+14155550123 \
  npm run verify:whatsapp-web -- --smoke --wait-receipt 60 --wait-reply 90
```

Options:

| Option | Purpose |
| --- | --- |
| `--app-url <url>` | App base URL (default `WACRM_APP_URL`, `NEXT_PUBLIC_SITE_URL`, then `http://localhost:3000`) |
| `--worker-url <url>` | Worker base URL (default `WHATSAPP_WORKER_URL`) |
| `--smoke` | Enable the API v1 send/receive smoke test (needs `WACRM_API_KEY`, `WACRM_SMOKE_TO`) |
| `--wait-receipt <sec>` | Wait up to N seconds for delivered/read |
| `--wait-reply <sec>` | Wait up to N seconds for an inbound reply from the test phone |
| `--timeout <ms>` | Per-request timeout (default 10000) |
| `--no-db` | Skip database checks |
| `--json` | Print one machine-readable JSON object |
| `--help` | Show usage |

Environment (names only): `WACRM_APP_URL`, `WHATSAPP_WORKER_URL`,
`WHATSAPP_WORKER_SECRET`, `SUPABASE_DB_URL` (direct Postgres checks) or
`NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` (REST checks),
`WACRM_API_KEY`, `WACRM_SMOKE_TO`, `WACRM_SMOKE_TEXT`. The harness loads
`.env.local` when present; existing env wins. Exit codes: `0` no failed
checks, `1` at least one failed check, `2` usage error.

### Checks

| Check | What it verifies | Notes |
| --- | --- | --- |
| `app.health` | `GET /api/health` responds 200 | App reachable |
| `worker.health` | `GET {worker}/health` with the shared secret | Worker auth store, embedded flag, session summaries, queue counts |
| `app.guards` | Unauthenticated/invalid requests are rejected | `/api/whatsapp/session/status` → 401, `/api/whatsapp/health` → 401, `/api/whatsapp/config` → 401, `/api/internal/whatsapp/events` → 405, `/api/v1/me` → 401 |
| `db.schema_columns` | Final schema: `whatsapp_config.enforce_24h_window`, `messages.whatsapp_message_key` exist; stale `whatsapp_config.provider`, `messages.provider`, `whatsapp_sessions.provider`, `message_templates.source` are absent; `message_templates.status` defaults to `APPROVED` | Direct Postgres or REST |
| `db.worker_tables` | `whatsapp_sessions`, `whatsapp_session_commands`, `whatsapp_outbound_queue` and the auth-state tables/schema | Direct Postgres or REST |
| `db.migrations` | Migration history records `075`–`094` (including `094_whatsapp_cloud_api_removal.sql`) | Direct Postgres or REST |
| `db.feature_schema` | Feature schema probes: 24h guardrail, command/queue leases, cancellation constraints, contact identity tables/RPCs, durable inbound events, message cache, pending reactions, message parts, template header text | RPC/constraint probes need direct Postgres |
| `db.recovery` | Stale leases/commands, failed or stale queue rows, dead-lettered/stale inbound events, expired cache/pending reactions or large backlog | Warnings/failures point to recovery actions |
| `accounts.sessions` | Per-account `whatsapp_sessions` status | Fails on `logged_out`/`banned`/`conflict`/`error`; warns on unpaired/disconnected; falls back to worker `/health` when DB access is unavailable |
| `smoke.send` | Optional API v1 send to `WACRM_SMOKE_TO` | Only with `--smoke`; requires API key scopes `messages:send`, `messages:read`, `conversations:read` |
| `smoke.receipt` | Outbound row reaches delivered/read | Only with `--wait-receipt` |
| `smoke.receive` | Inbound reply from the test phone appears | Only with `--wait-reply` |
| `smoke.persistence` | Outbound row stores `message_id` and `whatsapp_message_key` | Requires DB access |
| `smoke.inbound_persistence` | Inbound reply row stores `whatsapp_message_key` | Requires DB access |

The smoke test needs an open 24-hour window for the test contact (or
the account guardrail disabled) and never deletes data.

## 3. Interpreting failures

- **`worker.health` fails** — check worker container/process,
  `WHATSAPP_WORKER_URL` and `WHATSAPP_WORKER_SECRET` (same value on app
  and worker), and worker logs.
- **`app.guards` fails** — an endpoint answered without the expected
  auth/method rejection; check middleware/route guards and any proxy
  auth layer.
- **`db.schema_columns` / `db.worker_tables` fails** — pending
  migrations; apply the missing files and re-run. Stale provider/source
  columns mean `094_whatsapp_cloud_api_removal.sql` has not been
  applied.
- **`db.migrations` fails** — the migration history table is missing or
  does not record the expected versions; apply pending migrations.
- **`db.feature_schema` fails** — an RPC/constraint/table from a later
  migration is missing; check the hint for the migration file.
- **`db.recovery` warns/fails** — inspect the listed stale rows or
  backlog; the worker reconciles stale leases every 15 s after expiry
  and sweeps caches/reactions.
- **`accounts.sessions` fails** — a session is `logged_out`, `banned`,
  `conflict` or `error`; open Settings → WhatsApp or check worker logs.
- **`smoke.*` fails** — verify the API key scopes, `WACRM_SMOKE_TO`
  (E.164 test phone), that the test number can receive/send, that the
  24-hour window is open, and that the harness points at the same
  database as the app.

## 4. Live deployment checklist

1. Apply all migrations and start `app` + `worker` (or embedded mode).
2. Confirm `worker.health` is 200 with the expected auth-store backend
   and no secrets/QR in logs.
3. Pair a test number by QR in Settings → WhatsApp; confirm the session
   row is `connected` with `me_jid` set and no `qr` stored.
4. Run the harness read-only pass; all checks pass or only expected
   warnings (e.g. no accounts yet).
5. Run the guarded `--smoke` pass with a test phone; confirm receipt and
   reply.
6. Exercise inbound/outbound text, media, templates, interactive
   messages, reactions, broadcasts (enqueue, cancel, resume) and the
   24-hour guardrail toggle; walk the
   [soak checklist](whatsapp-web-baileys-rollout.md#soak-checklist).
7. Restart the worker and confirm the session resumes without a new QR;
   test disconnect/logout and conflict handling.

## 5. Local verification status

Verified locally on the VPS (Node 24.24.0, PostgreSQL 16) for the final
Baileys-only change:

- `npx tsc --noEmit` — clean.
- `npm test` — **289 files / 3,189 tests passed** (includes
  `scripts/verify-whatsapp-web.test.ts` 65 tests and
  `src/mcp-server-contract.test.ts` 21 tests).
- `npm run lint` — 0 errors, 0 warnings (generated `dist/**` build
  output is ignored by the ESLint config, so the count stays at zero
  after `npm run worker:build`).
- `npm run build` with CI dummy env — succeeded; route manifest has no
  `/api/whatsapp/provider` or `/api/whatsapp/media/[mediaId]`.
- `npm run worker:build` — **276,164 bytes (269.7 kb), 44 modules**.
- `npm audit --omit=dev --audit-level=high` — 0 vulnerabilities (root
  and `mcp-server`); `mcp-server` typecheck clean.
- Clean PostgreSQL 16 replay — **90 migrations** (`001`–`089` plus
  `092`–`094`) applied; `094` re-run idempotently; all seven
  `supabase/ci/*.sql` suites passed after the re-run.

Live verification against a deployed Docker host and a real WhatsApp
number remains an operator step using the harness and checklist above.
