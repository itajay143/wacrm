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
  clean database — the final set is 95 files (`001`–`089` plus `092`–`099`).
- Re-run `094_whatsapp_cloud_api_removal.sql` through
  `099_outbound_queue_legacy_kinds_cleanup.sql` to confirm idempotency,
  then re-run the checks below.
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
| `db.schema_columns` | Final schema: `whatsapp_config.enforce_24h_window`, `messages.whatsapp_message_key` exist; stale `whatsapp_config.provider`, `messages.provider`, `whatsapp_sessions.provider`, `message_templates.source` (removed by `094`) and `contacts.wa_user_id` / `contacts.wa_parent_user_id` (removed by `097`) are absent; `message_templates.status` defaults to `APPROVED` | Direct Postgres or REST |
| `db.worker_tables` | `whatsapp_sessions`, `whatsapp_session_commands`, `whatsapp_outbound_queue` and the auth-state tables/schema | Direct Postgres or REST |
| `db.migrations` | Migration history records `075`–`099` (including `094_whatsapp_cloud_api_removal.sql`, `095_broadcast_inbox_messages.sql`, `096_message_cache_retention.sql`, `097_remove_legacy_bsuid.sql`, `098_performance_indexes.sql`, `099_outbound_queue_legacy_kinds_cleanup.sql`) | Direct Postgres or REST |
| `db.feature_schema` | Feature schema probes (39): 24h guardrail, command/queue leases, cancellation constraints, contact identity tables/RPCs, durable inbound events, message cache, pending reactions, message parts, template header text, broadcast inbox message links + `record_broadcast_message`, cache key metadata + `put_whatsapp_message_cache`, and the four ordered-pagination indexes from `098` | RPC/constraint/index probes need direct Postgres |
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

## 4. Exact manual steps for a live deployment

Prerequisites (none of these exist on the build VPS — they are the
operator's deployed environment):

- A Docker host (Docker Engine + Compose v2) with outbound HTTPS to
  WhatsApp Web and to the Supabase project.
- A Supabase project (or PostgreSQL 16 + Storage) with every migration
  applied, a private `chat-media` bucket and the service role key
  available to the app container.
- Environment: `NEXT_PUBLIC_SUPABASE_URL`,
  `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
  `ENCRYPTION_KEY` (32-byte hex; or the `ENCRYPTION_KEYS` keyring),
  `WHATSAPP_WORKER_SECRET` (same value on app and worker),
  `WHATSAPP_WORKER_URL` (`http://worker:3100` in Compose),
  `WHATSAPP_APP_URL` (`http://app:3000` in Compose) and
  `SUPABASE_DB_URL` (direct Postgres for the worker auth store and the
  harness). Optionally `WHATSAPP_ENFORCE_24H_WINDOW=false` to disable
  the global 24-hour guardrail.
- For the smoke test: a `wacrm_live_…` API key with scopes
  `messages:send`, `messages:read`, `conversations:read`, and
  `WACRM_SMOKE_TO` set to an E.164 test phone you control.
- A real WhatsApp number (test number) that is not paired elsewhere.

Steps:

1. **Apply migrations** — `supabase db push` (or `psql` over
   `supabase/migrations/*.sql` in numeric order). Confirm the 95 files
   (`001`–`089` plus `092`–`099`) are applied, re-run `094`–`099` to
   confirm idempotency, and run every `supabase/ci/*.sql` suite.
2. **Start the stack** — `docker compose --env-file .env.local up
   --build -d app worker` (the worker is in the opt-in `whatsapp-web`
   profile; plain `up` starts only the app). `docker compose ps` shows
   both healthy; the worker logs `worker started` with the auth-store
   backend and no secret or QR value.
3. **Run the harness read-only** — with `WHATSAPP_WORKER_SECRET` and
   `SUPABASE_DB_URL` (or `NEXT_PUBLIC_SUPABASE_URL` +
   `SUPABASE_SERVICE_ROLE_KEY`) in the environment:
   `npm run verify:whatsapp-web -- --app-url https://<host> --worker-url
   http://<worker>:3100`. Expected: `app.health`, `worker.health`,
   `app.guards`, `db.schema_columns`, `db.worker_tables`,
   `db.migrations` (direct Postgres), `db.feature_schema` (39/39 probes
   with direct Postgres) and `db.recovery` pass; `accounts.sessions`
   warns until an account is paired.
4. **Pair the test number** — Settings → WhatsApp → Connect; scan the QR
   on the test phone (WhatsApp → Linked devices) before the 60 s
   countdown expires. Status moves `pairing → connecting → connected`;
   `whatsapp_sessions.status = 'connected'` with `me_jid` set and no
   `qr` stored in any table or log line.
5. **Re-run the harness read-only** — `accounts.sessions` now passes
   for the connected account.
6. **Smoke test (guarded send)** —
   `WACRM_API_KEY=wacrm_live_… WACRM_SMOKE_TO=+<test phone> npm run
   verify:whatsapp-web -- --smoke --wait-receipt 60 --wait-reply 90`.
   It sends one tagged text message, waits for the delivery receipt,
   asks you to reply from the test phone, and confirms the stored
   outbound/inbound rows carry `message_id` and `whatsapp_message_key`.
   The test contact needs an open 24-hour window (or the guardrail
   disabled); the harness never deletes data.
7. **Exercise the soak checklist** — walk the Manual items of the
   [S1–S45 checklist](whatsapp-web-baileys-rollout.md#3-soak-checklist):
   pairing, inbound/outbound text, media, local templates, interactive
   replies, reactions, broadcasts (enqueue, cancel, resume), the 24-hour
   guardrail toggle, restart reconnect, disconnect/logout and conflict
   handling.
8. **Restart and recovery** — `docker compose restart worker`; the
   session resumes from the auth store without a new QR and `db.recovery`
   stays clean. Stop the worker, send a message from the test phone, then
   start the worker again and confirm the message is processed (durable
   spool replay).
9. **Embedded fallback (optional)** — on a single replica set
   `ENABLE_EMBEDDED_WHATSAPP_WORKER=true` and unset `WHATSAPP_WORKER_URL`;
   `worker.health` reports `embedded: true` and pairing/send/receive work
   the same way.

## 5. Local verification status

Verified locally on the VPS (Node 24.24.0, PostgreSQL 16) on the final
Baileys-only tree (main `6c48e40` plus the Phase 30 cleanup; the same
checks are re-run after every merged PR):

- `npx tsc --noEmit` — clean.
- `npm test` — **309 files / 3,362 tests passed** (includes
  `scripts/verify-whatsapp-web.test.ts` 67 tests and
  `src/mcp-server-contract.test.ts` 21 tests).
- `npm run lint` — 0 errors, 0 warnings (generated `dist/**` build
  output is ignored by the ESLint config, so the count stays at zero
  after `npm run worker:build`).
- `npm run build` with CI dummy env — succeeded; route manifest has no
  `/api/whatsapp/provider` or `/api/whatsapp/media/[mediaId]`.
- `npm run worker:build` — **218,618 bytes (213.5 kb), 46 modules**
  (budget < 250,000 B enforced by `scripts/build-worker.test.ts`).
- `npm audit --omit=dev --audit-level=high` — 0 vulnerabilities (root
  and `mcp-server`); `mcp-server` `npm ci` + `npm run typecheck` clean.
- Clean PostgreSQL 16 replay — **95 migrations** (`001`–`089` plus
  `092`–`099`) applied; `094`–`099` re-run idempotently; all seven
  `supabase/ci/*.sql` suites passed after the re-run, plus the
  `new-project-grants` before/after `064` sequence.
- Harness against the replayed schema (direct Postgres) —
  `db.schema_columns`, `db.worker_tables`, `db.feature_schema` (39/39
  probes) and `db.recovery` pass; `accounts.sessions` warns on an empty
  database as expected.
- `npm run bench` — worker cold start ~530 ms, process RSS ~148 MB,
  bundle 218,618 B; DB plan benchmarks in
  [performance.md](./performance.md).

Live verification against a deployed Docker host and a real WhatsApp
number remains an operator step using the harness and the steps above;
it is externally blocked on this VPS and is not claimed.
