# WhatsApp Web (Baileys) live verification

This page documents the live verification harness
(`scripts/verify-whatsapp-web.mjs`, npm script
`verify:whatsapp-web`) and maps the audit's "do not break" checklist
(§8.1) to automated and manual verification steps.

> **Note after Cloud API removal prep:** on the removal branch the
> harness verifies migrations `075`–`089` and `092`–`094` (`092`–`095` on the
> schema-drop branch), 6 guard probes (`5` on the schema-drop branch where the legacy
> media route is deleted) and Baileys-only account sessions. References
> below to `cloud_api` accounts or Meta rollback describe the pre-removal
> verification record; see
> [Cloud API removal and data migration](whatsapp-web-baileys-cloud-api-removal.md)
> for the current removal gate and data migration.

Related: [Rollout runbook](whatsapp-web-baileys-rollout.md) ·
[Operator quick-start](whatsapp-web-baileys-quickstart.md) ·
[Provider guide](whatsapp-web-baileys.md) (including its
[manual verification checklist](whatsapp-web-baileys.md#manual-verification-checklist-live-deployment)) ·
[Public API](public-api.md)

## What the harness does

Runs against a deployed instance (app + worker + database) and reports
one line per check:

| Check id              | Verifies                                                                                                                                                                                                                                                                 | Data source                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `app.health`          | App responds `200` with `status: ok`, version, database `ok`                                                                                                                                                                                                             | `GET {app}/api/health`                                                                      |
| `worker.health`       | Worker reachable, shared secret accepted, reports `ok`, active auth store, in-memory session count, per-account session summaries (with attention states) and queue stats (queued/processing/failed/oldest queued age)                                                     | `GET {worker}/health` with `Authorization: Bearer $WHATSAPP_WORKER_SECRET`                  |
| `app.guards`          | Unauthenticated/invalid GETs are rejected: session status, WhatsApp health, provider settings, legacy media proxy (removal branch only), API v1 `/me` → `401`; internal events route → `405` (POST only). 6 probes on the removal branch (`5` on schema-drop; the deleted verify-registration and Meta webhook routes are not probed) | `GET {app}/api/...` (no credentials sent)                                                   |
| `db.provider_columns` | `whatsapp_config.provider` (default `baileys` on the removal branch via `094`), `whatsapp_config.enforce_24h_window` (default `true`), `messages.provider`, `messages.whatsapp_message_key` exist (migrations 075/079/080/094)                                            | Direct Postgres (`SUPABASE_DB_URL`) or Supabase REST (service role)                         |
| `db.worker_tables`    | `whatsapp_sessions`, `whatsapp_session_commands`, `whatsapp_outbound_queue` exist; auth-store objects detected (schema `whatsapp_auth` and/or `whatsapp_auth_creds` + `whatsapp_auth_keys`); reports the worker's active `authStore` when known (migrations 076/077/078) | Direct Postgres or Supabase REST                                                            |
| `db.migrations`       | Migration history records every required WhatsApp migration (075–089, 092–095; all required)                                                                                                                                                                            | Direct Postgres `supabase_migrations.schema_migrations` only; skipped with REST             |
| `db.feature_schema`   | 29 schema objects the code relies on: guardrail column, session-command lease/attempts (084), queue defer/lease-renewal RPCs (084), broadcast cancellation RPC + `cancelled` constraints (085), contact identity tables/RPCs (086), durable inbound-event/message-cache/pending-reaction tables + RPCs + constraints (088), all-part message columns (089), queue kinds/account-scoped link constraint + trigger function (087), resolved template text header column (093) | Direct Postgres for columns/tables/RPCs/constraints; REST checks columns/tables only (11 of 29) |
| `db.recovery`         | Recovery state: stale session leases, pending/stale session commands, outbound queue counts (queued/processing/failed/cancelled/stale), durable inbound-event backlog/dead-letter/stale leases, message-cache rows/expired/bytes, pending reactions (unresolved/expired). Backlog → warning; probe error → failure | Direct Postgres only (skipped with REST)                                                    |
| `accounts.sessions`   | Per-account provider (`cloud_api` vs `baileys`) and session state; fails when every account is still `cloud_api` or a Baileys session is `logged_out`/`banned`/`conflict`/`error`, warns on unpaired/disconnected Baileys accounts or mixed legacy `cloud_api` rows (with `migrate:cloud-api-data` hint) | `whatsapp_config` + `whatsapp_sessions` (DB), falling back to worker `/health` session data |
| `smoke.send`          | Guarded: `GET /api/v1/me` (key + scopes), `POST /api/v1/messages` sends one tagged text to `WACRM_SMOKE_TO` (requires an open 24-hour customer-service window for that contact, or the guardrail disabled for the test account), message is visible in the conversation history with `whatsapp_message_id` | Public API v1                                                                               |
| `smoke.receipt`       | Guarded + `--wait-receipt N`: message reaches `delivered`/`read` within N seconds                                                                                                                                                                                        | Public API v1 conversation messages                                                         |
| `smoke.receive`       | Guarded + `--wait-reply N`: an inbound reply from `WACRM_SMOKE_TO` arrives within N seconds (prints a prompt; reply from the test phone)                                                                                                                                 | Public API v1 conversation messages                                                         |
| `smoke.persistence`   | Guarded + DB access: the stored outbound `messages` row has the account's provider and (for Baileys) a non-null `whatsapp_message_key`                                                                                                                                  | Database                                                                                    |
| `smoke.inbound_persistence` | Guarded + `--wait-reply` + DB access: the stored inbound reply row also has the account's provider and (for Baileys) a non-null `whatsapp_message_key`                                                                                                              | Database                                                                                    |

### Non-destructive guarantees

- **Read-only by default.** Without `--smoke` the harness only issues
  `GET` requests and read-only database queries. The `app.guards` probes
  are unauthenticated `GET`s to guarded routes; they never send a
  secret, API key or message.
- **`--smoke` sends exactly one text message**, only to the explicitly
  configured `WACRM_SMOKE_TO` phone (must be E.164, e.g.
  `+14155550123`), tagged with `[wacrm-verify <run-id>]`. It never
  deletes or edits contacts, conversations, messages, templates or
  broadcasts. Because it is a free-form text send, the account's 24-hour
  guardrail applies: have the test phone message the business first, or
  disable the guardrail for this test account (`enforce_24h_window=false`)
  or via `WHATSAPP_ENFORCE_24H_WINDOW=false`, otherwise `smoke.send` fails
  with `403 window_expired`.
- **No secrets are printed.** The API key, worker secret and database
  credentials are never echoed; context output shows URLs and the DB
  mode only.
- The harness does not call session connect/disconnect/logout routes
  and does not restart anything.

## Quick start

```bash
# 1. Read-only run (loads .env.local when present; existing env wins)
npm run verify:whatsapp-web

# 2. Guarded API v1 smoke test — sends one tagged text to the test phone
#    (needs an open 24-hour window for that contact, or the guardrail off)
WACRM_API_KEY=wacrm_live_xxx WACRM_SMOKE_TO=+14155550123 \
  npm run verify:whatsapp-web -- --smoke --wait-receipt 60 --wait-reply 90

# 3. Machine-readable output for logs/automation
npm run verify:whatsapp-web -- --json
```

Inside Docker Compose the app container has the env vars and can reach
the worker on the internal network (the worker port is not published):

```bash
docker compose exec app node scripts/verify-whatsapp-web.mjs \
  --app-url http://localhost:3000
docker compose exec app node scripts/verify-whatsapp-web.mjs \
  --app-url http://localhost:3000 --smoke --wait-reply 90
```

(The app container can reach the app on `localhost:3000`; pass
`WACRM_API_KEY` / `WACRM_SMOKE_TO` into the exec command or export them
in `.env.local` for the smoke run. From the host, set `WACRM_APP_URL`
and `WHATSAPP_WORKER_URL` — the worker URL must be reachable from the
host, which normally means running inside Compose.)

Exit codes: `0` = no failed checks (warnings/skips allowed), `1` = at
least one check failed, `2` = usage error.

### Options

| Option                 | Default                                                          | Meaning                                                          |
| ---------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| `--app-url <url>`      | `WACRM_APP_URL`, `NEXT_PUBLIC_SITE_URL`, `http://localhost:3000` | App base URL                                                     |
| `--worker-url <url>`   | `WHATSAPP_WORKER_URL`                                            | Worker base URL (e.g. `http://worker:3100`); skipped if unset    |
| `--smoke`              | off                                                              | Enable the API v1 send/receive smoke test                        |
| `--wait-receipt <sec>` | `0`                                                              | Wait up to N seconds for `delivered`/`read` after the smoke send |
| `--wait-reply <sec>`   | `0`                                                              | Wait up to N seconds for an inbound reply from `WACRM_SMOKE_TO`  |
| `--timeout <ms>`       | `10000`                                                          | Per-request timeout                                              |
| `--no-db`              | off                                                              | Skip database checks                                             |
| `--json`               | off                                                              | Print a single JSON object                                       |
| `--help`, `-h`         | —                                                                | Usage                                                            |

### Environment variables

Names only — never commit values.

| Variable                                                 | Used for                                                                                        |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `WACRM_APP_URL`                                          | App base URL (fallback: `NEXT_PUBLIC_SITE_URL`, `http://localhost:3000`)                        |
| `WHATSAPP_WORKER_URL`                                    | Worker base URL                                                                                 |
| `WHATSAPP_WORKER_SECRET`                                 | Bearer secret for the worker `/health` check                                                    |
| `SUPABASE_DB_URL`                                        | Direct Postgres checks (schema, tables, migration history, accounts, message row)               |
| `NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | Fallback REST probes for schema/tables/accounts/message row when no direct DB URL is set        |
| `WACRM_API_KEY`                                          | API key for `--smoke` (needs `messages:send`, `messages:read`, `conversations:read`)            |
| `WACRM_SMOKE_TO`                                         | Test recipient phone in E.164 (with leading `+`); required for `--smoke`                        |
| `WACRM_SMOKE_TEXT`                                       | Optional base text for the smoke message (the `[wacrm-verify <run-id>]` prefix is always added) |

`npm run verify:whatsapp-web` loads `.env.local` via
`--env-file-if-exists`; variables already set in the shell win.

## Sample output

```text
wacrm WhatsApp Web live verification
run: 20270101T120000Z-a1b2c3 · app: https://crm.example.com · worker: http://worker:3100 · db: direct Postgres (SUPABASE_DB_URL) · mode: read-only

[PASS] app.health — 200 ok, version 0.8.2, database ok
[PASS] worker.health — 200 ok; worker worker-1; auth store: postgres; 1 active session(s); sessions: acc-web=connected; queue: 0 queued, 0 processing, 0 failed
[PASS] app.guards — 6/6 guarded endpoints rejected unauthenticated/invalid GETs (/api/whatsapp/session/status → 401, /api/whatsapp/health → 401, /api/whatsapp/provider → 401, /api/whatsapp/media/1234567890 → 401, /api/internal/whatsapp/events → 405, /api/v1/me → 401)
[PASS] db.provider_columns — whatsapp_config.provider (default baileys), messages.provider, messages.whatsapp_message_key present; enforce_24h_window default true
[PASS] db.worker_tables — whatsapp_sessions, whatsapp_session_commands, whatsapp_outbound_queue present; auth store: schema whatsapp_auth + tables whatsapp_auth_creds + whatsapp_auth_keys (worker reports authStore=postgres)
[PASS] db.migrations — 075–095 applied
[PASS] db.feature_schema — 29/29 feature schema probe(s) present
[PASS] db.recovery — stale session leases: 0; session commands: 0 pending, 0 stale; outbound queue: 0 queued, 0 processing, 0 failed, 0 cancelled; inbound events: 0 pending, 0 processing, 0 dead-lettered; pending reactions: 0 unresolved; message cache: 0 row(s)
[PASS] accounts.sessions — 2 account(s): 0 cloud_api, 2 baileys, all connected
[SKIP] smoke.send — read-only run; pass --smoke with WACRM_API_KEY and WACRM_SMOKE_TO to send one tagged test message
[SKIP] smoke.receipt — requires --smoke and --wait-receipt
[SKIP] smoke.receive — requires --smoke and --wait-reply
[SKIP] smoke.persistence — requires --smoke and database access
[SKIP] smoke.inbound_persistence — requires --smoke with --wait-reply and database access

Summary: 9 passed, 0 failed, 0 warning(s), 5 skipped
```

With `--json` the output is one object:

```jsonc
{
  "ok": true,
  "runId": "20270101T120000Z-a1b2c3",
  "startedAt": "2027-01-01T12:00:00.000Z",
  "durationMs": 412,
  "context": { "appUrl": "…", "workerUrl": "…", "db": "…", "smoke": false },
  "checks": [
    { "id": "app.health", "title": "…", "status": "pass", "detail": "…" },
  ],
  "summary": { "pass": 6, "fail": 0, "warn": 0, "skip": 4, "ok": true },
}
```

## Local verification status (Phase 10)

> Counts in this section are the Phase 10 snapshot (79 migrations,
> 54 harness tests, 6/4 checks). Phase 19 re-ran everything on the
> current tree — see
> [Local verification status (Phase 19)](#local-verification-status-phase-19)
> for current numbers and evidence.

The executable parts of the rollout were verified on the VPS without a
Docker daemon and without a real WhatsApp number. Nothing in this
section is a substitute for the live soak run: it proves the image
recipes, migrations, worker protocol, embedded fallback, database
drills and the harness itself against local PostgreSQL 16, the real
worker bundle and a real Next.js standalone server, with a simulated
Supabase REST endpoint and a simulated API v1 app where a hosted
project would be required.

What was exercised locally:

- **Dockerfile + Compose (static + step-simulated).** All stages
  (`deps`, `builder`, `runner`, `worker-deps`, `worker-builder`,
  `worker`) and Compose services were checked statically (46
  assertions: build context/args, env files, healthchecks, internal-only
  worker port, no volumes, `depends_on: service_healthy`, startup
  commands — also guarded in CI by `scripts/deploy-config.test.ts`). The worker recipe was executed step by step in a temp
  directory: `npm ci --omit=dev` (153 production packages),
  `npm run worker:build` from a `.dockerignore`-filtered context, then
  `node dist/worker/index.mjs` from a prod-only tree — it booted,
  served `/health` (`authStore: postgres`, 401 without the secret),
  handled the app-side worker client (22 checks) and shut down
  gracefully on SIGTERM. The app recipe was simulated the same way:
  `next build` with only the Dockerfile build args (no runtime
  secrets), then `.next/standalone` + `.next/static` + `public` run as
  `node server.js` — `/api/health` 200 and the internal events route
  behaved as expected. The exact Compose healthcheck `node -e` commands
  were run against both processes (healthy → exit 0; wrong worker
  secret / worker down / database down after the 5 s probe cache → exit
  1). An actual `docker build` / `docker compose up` is **blocked**:
  this VPS has no `docker`, `podman` or `buildah` binary, no
  `/var/run/docker.sock`, and `sudo` requires a password (see
  [Remaining blockers](#remaining-blockers-for-live-verification)).
- **Migrations and database drills.** All 79 migrations replay from the
  Supabase-like baseline on PostgreSQL 16; all seven
  `supabase/ci/*.sql` suites pass; migrations 075–081 re-run
  idempotently; columns, tables and RPC signatures match the worker and
  app code. The official Baileys Postgres auth store was opened against
  the migration-077 schema (`whatsapp_auth`): save creds + keys,
  reopen, clear — 18 whatsmeow/Baileys tables created at runtime. Lease
  RPCs were tested for claim/renew/release/ownership/expiry; provider
  rollback was tested at DB level (`authenticated` cannot update
  `whatsapp_config.provider`, `service_role` flips to `cloud_api`
  keeping Meta credentials, CHECK rejects invalid values, flips back);
  backup/restore was tested with `pg_dump --schema=whatsapp_auth`,
  fallback-table dumps and a full dump restored into a fresh database,
  then clearing leases and re-claiming.
- **Worker startup + app↔worker protocol.** The worker bundle from the
  prod-only simulated image was started against local Postgres and a
  simulated Supabase REST endpoint: `/health` 200 with
  Bearer/`x-worker-secret`, 401 without/wrong secret, 405/400/413
  handling, session status, safe `not_connected` / `not_configured`
  errors, `disconnect`/`logout` command RPCs (no WhatsApp socket was
  ever opened), app-side `worker-client.ts` 22 checks, graceful
  SIGTERM shutdown (exit 0, `worker stopped`, port closed, no secret in
  logs). The encrypted auth-store fallback was selected when
  `SUPABASE_DB_URL` was unset with `ENCRYPTION_KEY` set (`/health`
  reports `authStore: supabase-encrypted`); a resumable session with no
  auth state was marked `logged_out` with the auth-state-missing error
  and no socket was opened. The worker
  `createHttpEventSink` delivered a status event to the real standalone
  app's `POST /api/internal/whatsapp/events` (401 without/wrong secret,
  400 malformed, 200 `{ ok: true, processed: 1 }`).
- **Embedded worker fallback.** The standalone app was started with
  `ENABLE_EMBEDDED_WHATSAPP_WORKER=true`: the single-replica warning was
  logged, the in-process worker listened on `127.0.0.1:3101` only,
  `/health` reported `embedded: true` + `authStore: postgres` + 401
  without the secret, and the app stayed healthy. Failure modes were
  verified: missing `WHATSAPP_WORKER_SECRET` and a port conflict log
  `[instrumentation] embedded WhatsApp worker failed to start: …`
  while the app keeps serving; a stale lease held by another worker
  makes `resumeAll` log `session resume skipped` (lease held by another
  worker) and open no socket.
- **Verification harness.** `scripts/verify-whatsapp-web.test.ts` (54
  tests) passes. The harness ran against the real standalone app, real
  worker bundle and local PostgreSQL: read-only run **6 passed, 0
  failed, 4 skipped**; `--smoke --wait-receipt --wait-reply` against a
  simulated API v1 app backed by local PostgreSQL **10 passed, 0
  failed**; REST-probe mode 5 passed / 5 skipped; negative runs (wrong
  worker secret, missing migration 080, worker down, missing API key)
  exit 1 with the expected check failing; `--help` exits 0 and usage
  errors exit 2.

### S1–S45 soak checklist status

Status values: **verified locally** (executed on this VPS with the
local stack described above), **partially verified locally** (some
automated or local evidence exists, but the live step is outstanding),
**blocked-live** (needs a real WhatsApp number/QR scan or a deployed
instance and was not executed).

| ID  | Check                                | Status                     | Local evidence / live blocker                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | App health, worker health, DB schema | Verified locally           | Real standalone app `/api/health` 200; real worker `/health` 200/401 (with `sessions`/`sessionSummaries`/`queue`); local PG migrations 001–089 plus 092–094 on removal (all 90; 91 including 095 on schema-drop); harness read-only run 9 passed / 5 skipped against the real app + worker + local PG (Phase 19; migrations re-replayed in Phase 20 and WACR-24). Compose bring-up itself is blocked (no Docker).                     |
| S2  | Outbound text — dashboard composer   | Blocked-live               | Composer/send-core tests in CI; requires a paired WhatsApp session and a real recipient.                                                                                                                                                                                                                            |
| S3  | Outbound text — API v1               | Partially verified locally | Harness `--smoke` against a simulated API v1 app + local PG + real worker passed all 4 smoke checks; real delivery requires a paired number.                                                                                                                                                                        |
| S4  | Inbound text                         | Blocked-live               | Normalizer/pipeline tests + worker→app HTTP event delivery verified with a status event; real inbound requires the linked phone.                                                                                                                                                                                    |
| S5  | Idempotent inbound                   | Partially verified locally | Pipeline idempotency tests; worker event sink retry/HTTP delivery verified; retry during a live burst requires the deployed stack.                                                                                                                                                                                  |
| S6  | `fromMe` echo                        | Blocked-live               | Normalizer ignores `fromMe` (unit tests); echo from the linked phone needs a live session.                                                                                                                                                                                                                          |
| S7  | Outbound media                       | Blocked-live               | Transport/worker media + SSRF guard tests; real upload/send needs a live session.                                                                                                                                                                                                                                   |
| S8  | Inbound media                        | Blocked-live               | Media download/storage unit tests; real WhatsApp download + Supabase Storage upload needs a live session. Migration 081 + auth schema verified locally.                                                                                                                                                             |
| S9  | Receipts                             | Partially verified locally | Status pipeline + harness receipt wait exercised against the simulated app/DB; real receipts need the recipient phone.                                                                                                                                                                                              |
| S10 | Reactions                            | Blocked-live               | Transport/worker reaction tests; real round-trip needs a live session.                                                                                                                                                                                                                                              |
| S11 | Replies / quotes                     | Blocked-live               | Message-key/quote tests; real quote rendering needs a live session.                                                                                                                                                                                                                                                 |
| S12 | Interactive messages                 | Blocked-live               | Native/fallback + inbound payload tests; real button/list delivery needs a live session.                                                                                                                                                                                                                            |
| S13 | Local templates                      | Partially verified locally | Migration 079, template render/CRUD tests; live send from picker/broadcast/automation/flow/API/MCP needs a paired number.                                                                                                                                                                                           |
| S14 | Worker restart                       | Partially verified locally | Real worker SIGTERM graceful shutdown verified (exit 0, `worker stopped`, port closed) and lease release RPC tested at DB level; `SessionManager.reconcile()` now retries a stale-lease-skipped session every 15 s (`worker/session-manager.test.ts`). Reconnect without re-scan needs a live session. |
| S15 | App restart                          | Partially verified locally | Standalone app restart with the worker running and the internal events route verified; worker→app delivery resumes on the HTTP path. Embedded mode now stops gracefully on SIGTERM/SIGINT (shutdown hooks; re-verified Phase 19). Live session continuity needs a paired number.                                   |
| S16 | Full deploy / recreate               | Blocked-live               | No Docker daemon. Image recipes step-simulated (worker prod-only tree boot + graceful stop; standalone app runner boot + healthchecks). Compose worker is now in the `whatsapp-web` profile.                                                                                                                        |
| S17 | Phone unlink (`401 loggedOut`)       | Blocked-live               | Disconnect-matrix unit tests; unlinking the device needs a live session.                                                                                                                                                                                                                                            |
| S18 | Duplicate socket (`440 conflict`)    | Partially verified locally | DB lease claim/renew/release/ownership/expiry verified on local PG; stale-lease claim rejected in the embedded run; real `440` socket behaviour needs a live session.                                                                                                                                               |
| S19 | Banned/forbidden (`403`)             | Blocked-live               | Unit tests only; needs a sandbox/blocked number.                                                                                                                                                                                                                                                                    |
| S20 | Restart required (`515`)             | Blocked-live               | Unit tests only; observed during real pairing/init.                                                                                                                                                                                                                                                                 |
| S21 | Broadcast pacing                     | Partially verified locally | Queue schema/RPCs replayed and outbound-queue tests in CI; live pacing and recipient delivery need a paired number.                                                                                                                                                                                                 |
| S22 | Automations & flows                  | Partially verified locally | Automation/flow tests + migration replay; live inbound trigger/reply needs a paired number.                                                                                                                                                                                                                         |
| S23 | AI auto-reply                        | Blocked-live               | Unit tests only; needs live inbound messages.                                                                                                                                                                                                                                                                       |
| S24 | Identity (PN/LID)                    | Partially verified locally | Migrations 081/086 + identity/JID/alias/merge/LID-mapping tests (canonical identities, account scoping, auto-merge via `merge_contacts`, unknown-LID safety, worker mapping persistence); real LID inbound needs a live session. Pure BSUID-only ↔ LID-only linkage still requires a phone/PN disclosure or manual merge. |
| S25 | Public API v1                        | Partially verified locally | Harness `--smoke` exercised against a simulated API v1 app backed by local PG; API contract tests in CI; real instance/API key outstanding.                                                                                                                                                                         |
| S26 | Outbound webhooks                    | Partially verified locally | Pipeline/webhook tests; live webhook delivery needs the deployed stack.                                                                                                                                                                                                                                             |
| S27 | MCP                                  | Partially verified locally | `mcp-server` typecheck + API contract tests in CI; live Baileys-backed account needed.                                                                                                                                                                                                                              |
| S28 | Dashboard & notifications            | Blocked-live               | Build/typecheck + health verified; UI/Realtime/browser notifications need a deployed instance and live data.                                                                                                                                                                                                        |
| S29 | Security                             | Partially verified locally | All 7 CI SQL suites pass on local replay (RLS/grants/secret columns/tenant writes); internal endpoints reject unauthenticated calls (worker + app); authenticated cannot update provider; no secrets in logs. Live spot-check pending.                                                                              |
| S30 | 24h guardrail                        | Partially verified locally | Migration 079 column + guardrail unit tests + server-side enforcement tests (`send-message`, flows, automations; 403 `window_expired`, templates exempt); UI timer/template gate needs a browser + deployed instance.                                                                                                                               |
| S31 | Embedded fallback                    | Partially verified locally | Real standalone app with embedded worker: warning logged, `embedded: true`, 127.0.0.1-only bind, 401 without secret, failure modes logged without breaking the app; Phase 19 re-verified SIGTERM → `worker stopped`, port closed (shutdown hooks). Pairing/send/receive blocked-live.                            |
| S32 | Backup/restore drill                 | Partially verified locally | DB-level drill: `pg_dump --schema=whatsapp_auth` (18 tables after Baileys init), fallback tables dump, full restore into a fresh DB, clear leases, claim succeeds. Real credentials/staging reconnect blocked-live.                                                                                                 |
| S33 | Rollback drill                       | Partially verified locally | DB-level: `authenticated` cannot flip provider, `service_role` flips `baileys → cloud_api` keeping Meta credentials, invalid provider rejected, flips back. Live Meta send/receive blocked-live.                                                                                                                    |
| S34 | No Cloud API regression              | Partially verified locally | Existing Meta/Cloud API tests remain green in CI (2,732 tests); provider rollback verified at DB level; live Cloud API account send/templates/webhook blocked-live.                                                                                                                                                 |
| S35 | Durable inbound events               | Partially verified locally | Phase 19: `whatsapp_inbound_events` table/RPCs/constraints in `db.feature_schema`, counts in `db.recovery`; local PG drill verified per-chat ordering, lease exclusion, wrong-worker rejection, processed/dead-letter transitions, retry backoff, expired-lease reclaim and retention cleanup; app-down event replay during a live burst needs the deployed stack. |
| S36 | Persistent message keys across restart | Partially verified locally | Phase 19: `whatsapp_message_cache` table + cleanup RPC in `db.feature_schema`, counts in `db.recovery`; local PG drill verified expired/row-cap/byte-cap eviction; restart-time reaction/quote/retry resolution on a paired session needs the deployed stack. |
| S37 | Contact identity mapping             | Partially verified locally | Phase 19: `contact_identities`/`contact_lid_mappings` tables + `canonical_contact_identity`/`record_contact_lid_mapping`/`merge_contacts` RPCs in `db.feature_schema`; local PG drill verified canonical forms, trigger-synced aliases, mapping upsert and a no-loss merge; live LID/phone inbound and merge UI need the deployed stack. |
| S38 | Reaction reconciliation              | Partially verified locally | Phase 19: `whatsapp_pending_reactions` table in `db.feature_schema`, active/expired counts in `db.recovery`; local PG drill verified upsert dedupe and expiry query; unit tests cover park/reconcile/sweep; live out-of-order reaction round-trip needs a paired session. |
| S39 | Bounded parallel media               | Partially verified locally | Phase 19: bounded-parallel-media unit tests + `WHATSAPP_MEDIA_CONCURRENCY` documented in `.env.example` and validated at boot; live media burst needs a paired session. |
| S40 | Broadcast cancellation               | Partially verified locally | Phase 19: `cancel_broadcast` RPC + `cancelled` constraints in `db.feature_schema`; local PG drill verified cancel result counts, row states, sent-row preservation, idempotent repeat, cross-account `not_found`, sent-broadcast `not_cancellable`; live cancellation during a paced broadcast needs a paired session. |
| S41 | Server-side 24h guardrail            | Partially verified locally | Covered by S30: server-side guardrail tests + harness schema/guard checks; live UI timer/gate needs a browser + deployed instance. |
| S42 | Legacy Meta route guards             | Partially verified locally | Removal branch: `verify-registration`, Meta webhook and template webhook routes are deleted (404); the guarded legacy media proxy returns 404 without a Meta token and 410 `legacy_media_unsupported` on decrypt failure; harness `app.guards` covers 6 probes on removal (5 on schema-drop, where the media route is deleted) + route/guard unit tests; live Baileys-account spot-check needs the deployed stack. |
| S43 | Provider-aware health & settings     | Partially verified locally | Phase 19: harness `app.guards` confirms auth guards; route tests cover provider-aware health/provider view; live UI health chip/settings needs a browser + deployed instance. |
| S44 | Recovery after ungraceful stop       | Partially verified locally | Phase 19/WACR-24: local PG drills cover session leases (8/8), command lease/retry (084), queue claim/renew/defer/complete (084), durable inbound events (088), message cache (088), broadcast cancellation (085), contact merge (086), queue kinds/links (087), provider default flip (094) and data-migration rollback; real SIGKILL/reconnect needs a paired session. |
| S45 | Worker diagnostics contract          | Partially verified locally | Phase 19: real worker `/health` verified locally against the worker bundle (Bearer secret, 401 without/wrong secret, `worker started` without secrets, SIGTERM exit 0) and rendered by the harness (`sessions`/`sessionSummaries`/`queue`); live worker diagnostics need the deployed worker. |

### Phase 10 findings — resolved on main

The Phase 10 verification flagged three code findings and one config
gap. All four are fixed on main and covered by tests:

| Finding | Status | Evidence |
| --- | --- | --- |
| `resumeAll` did not retry a session skipped because of a stale lease | **Fixed** | `SessionManager.reconcile()` runs every 15 s (`worker/session-manager.ts`), claims sessions whose lease has expired and resumes them without manual Restart/Connect (`worker/session-manager.test.ts`). |
| Embedded worker had no SIGTERM/SIGINT shutdown hook | **Fixed** | `installEmbeddedWorkerShutdownHooks` / `stopEmbeddedWorker` (`worker/embedded.ts`, wired from `src/instrumentation-node.ts`) close sockets, flush events (bounded to 10 s) and release leases; `worker/embedded.test.ts` covers signal handling. Re-verified live in Phase 19 (SIGTERM logs `worker stopped`, port closes). |
| Worker logger redacted `authStore` in the `worker started` line | **Fixed** | `SAFE_KEYS` allow-lists `authStore` (`worker/logger.ts`); credentials and QR values stay redacted (`worker/logger.test.ts`). |
| Compose worker crash-loop for app-only deployments | **Fixed** | Worker is in the opt-in `whatsapp-web` profile; Compose pins `WHATSAPP_WORKER_URL`/`WHATSAPP_APP_URL` and forces `ENABLE_EMBEDDED_WHATSAPP_WORKER=false` on the worker service (`docker-compose.yml`, guarded by `scripts/deploy-config.test.ts`). |

## Local verification status (Phase 19)

Phase 19 re-reviewed every deployment/verification artefact against
current main and extended the harness and S-checklist for the features
implemented since Phase 10 (durable inbound events, persistent message
keys, contact identity mapping, reaction reconciliation, bounded
parallel media, broadcast cancellation, server-side 24h guardrail,
legacy route guards, provider-aware health/settings). As in Phase 10,
nothing here replaces the live run; the remaining blockers are listed
below with the exact external prerequisites.

### Deployment review — gaps found and fixed in Phase 19

1. **Verification harness missing from the app image** — the runner
   stage copied only `.next/standalone`, `.next/static` and `public`,
   so the documented `docker compose exec app node scripts/verify-whatsapp-web.mjs`
   command failed with `Cannot find module`. Fixed in `Dockerfile`
   (`COPY --from=builder ... /app/scripts/verify-whatsapp-web.mjs
   ./scripts/verify-whatsapp-web.mjs`), guarded by
   `scripts/deploy-config.test.ts`, and re-verified by step-simulating
   the runner stage and running the harness from the simulated image.
2. **Docker stop timeout shorter than the graceful-shutdown drain** —
   the worker's event sink flushes for up to 10 s and the embedded
   shutdown hooks stop sockets/leases before exit; Docker's default
   10 s stop timeout could SIGKILL mid-shutdown. Both Compose services
   now set `stop_grace_period: 30s`.
3. **Embedded mode in Compose had no documented URL override** —
   Compose pins `WHATSAPP_WORKER_URL=http://worker:3100` on the app,
   which does not resolve when the `worker` service is not started.
   Docs (`.env.example`, `docs/docker.md`,
   `docs/whatsapp-web-baileys.md`, quick-start, runbook) now state that
   Compose embedded mode needs `WHATSAPP_WORKER_URL=http://127.0.0.1:3100`.
4. **Stale Phase 10 docs** — embedded no-stop-hook, no-retry
   stale-lease, redacted `authStore`, and 075–081-only migration ranges (now every migration through the latest file)
   were corrected across the Baileys docs.
5. **Harness gaps** — unreachable worker `/health` session/queue
   fallbacks were removed/aligned to the worker contract (see
   `worker.health` above); new `app.guards`, `db.feature_schema`,
   `db.recovery` and `smoke.inbound_persistence` checks were added and
   the migration range extended to every WhatsApp migration.

### Local verification executed in Phase 19

- **Full local suite on final main:** `npm test` 321 files / 3,673
  tests passed; `npx tsc --noEmit` clean; `npm run lint` 0 errors
  (40 pre-existing warnings); `npm run build` passed with CI dummy
  build args; `npm run worker:build` passed (275,758 bytes / 269.3 kb,
  45 modules, bundle guard green).
- **Static config checks:** `scripts/deploy-config.test.ts` (6 tests)
  guards Dockerfile stages/build args/scripts copy, Compose worker
  profile/healthchecks/internal-only port/pinned URLs/`stop_grace_period`,
  `.env.example` completeness against every app/worker env var read in
  code, and `.dockerignore` safety.
- **Runner image simulation:** `.next/standalone` + `.next/static` +
  `public` + `scripts/verify-whatsapp-web.mjs` copied into a temp dir
  (the exact Dockerfile runner layout) and run with `node server.js`
  against local PostgreSQL 16 and a simulated Supabase REST endpoint:
  `/api/health` 200, and the harness ran from the simulated image
  (read-only) with `app.health`, `app.guards` (6/6 on removal; 5/5 schema-drop), `db.provider_columns`,
  `db.worker_tables`, `db.migrations` and `db.recovery` passing.
- **Worker + app stack:** real worker bundle (`dist/worker/index.mjs`)
  against local Postgres + simulated REST: `/health` 200 with the
  bearer secret (`authStore: postgres`, `sessions`, `sessionSummaries`,
  `queue`), 401 without it, `worker started` logged without secrets;
  harness against app + worker passed `worker.health` and rejected a
  wrong secret; worker SIGTERM exited 0 with `worker stopped` and the
  port closed. Read-only harness run against the real standalone app +
  real worker + local PG: **9 passed, 0 failed, 0 warnings, 5 skipped**
  (app.health, worker.health, app.guards 6/6 on removal / 5/5 schema-drop, db.provider_columns,
  db.worker_tables, db.migrations 075–089 plus 092–094 on the removal
  branch (075–089 plus 092–093 on main; plus 095 on schema-drop),
  db.feature_schema 29/29,
  db.recovery, accounts.sessions; smoke checks skipped without
  `--smoke`).
- **Embedded mode:** standalone app with
  `ENABLE_EMBEDDED_WHATSAPP_WORKER=true`: single-replica warning,
  `/health` reports `embedded: true`, SIGTERM logs `worker stopped` and
  closes the port (shutdown hooks work).
- **Migrations + DB drills (local PostgreSQL 16):** all 89 migrations
  (001–089 plus 092–093) replay from the Supabase-like baseline on main;
  the Cloud API removal branch adds `094_whatsapp_provider_default.sql`
  and all 90 migrations (001–089 plus 092–094) replay cleanly, with `094`
  idempotent (WACR-24). The schema-drop branch adds
  `095_whatsapp_cloud_api_schema_drop.sql` (91 migrations, 001–089 plus
  092–095), which also replays cleanly with `095` idempotent and its
  guard fixture passing. All seven
  `supabase/ci/*.sql` suites pass; the WhatsApp migrations re-run
  idempotently. Drills passed for session lease RPCs (8/8);
  session-command lease/retry (084); outbound queue
  claim/renew/defer/complete (084); broadcast cancellation (085:
  cancel result counts, broadcast/recipient/queue row states, sent-row
  preservation, idempotent repeat, cross-account `not_found`,
  sent-broadcast `not_cancellable`); contact identity (086: canonical
  forms, trigger-synced aliases, LID↔PN mapping upsert, no-loss
  `merge_contacts` with loser deleted and conversation/message/alias
  preserved); durable inbound events (088: per-chat head ordering, lease
  exclusion, wrong-worker rejection, processed/dead-letter transitions,
  retry backoff, expired-lease reclaim, retention cleanup); message
  cache cleanup (088: expired/row-cap/byte-cap eviction); pending
  reactions (088: upsert dedupe + expiry); all-part message persistence
  (089: parts containment lookup, broadcast recipient
  `whatsapp_message_ids`); queue kinds/links (087: `media` rejected,
  cross-account broadcast link rejected, broadcast delete unlinks queue
  row without deleting it); provider rollback with `authenticated`
  denied, guardrail column preserved and CHECK enforcement;
  `whatsapp_auth` schema dump/restore.
- **Harness unit tests:** `scripts/verify-whatsapp-web.test.ts` (68
  tests) covers every check path, including the new guards, feature
  schema, recovery (cache/reactions/inbound events), the worker `/health`
  contract (`sessions`/`sessionSummaries`/`queue`) and
  inbound-persistence checks; `scripts/deploy-config.test.ts` (6 tests)
  guards the deployment config.

### External prerequisites for live verification

Everything below is what remains before S1–S45 can be executed on a
real deployment. Nothing in this list was
available on this VPS: there is no Docker daemon and no WhatsApp number,
and no hosted Supabase project is provisioned for this project.

**1. Docker host** (or a Podman host with Compose v2)

- Docker Engine 24+ with the Compose v2 plugin (`docker compose
  version`), enough disk for two images (~1.5–2 GB), outbound network
  access to `registry.npmjs.org`, `github.com` and WhatsApp Web
  endpoints.
- A checkout of `itajay143/wacrm` `main` (or the release branch being
  verified) on that host.

**2. Hosted Supabase project (or self-hosted Supabase/Postgres 15+)**

- Project URL, anon key and service-role key.
- Direct or pooler Postgres connection string (`SUPABASE_DB_URL`) whose
  role can use/create objects in the `whatsapp_auth` schema (the
  migration creates `wacrm_worker` as `NOLOGIN`; connect as the owner or
  a role that is a member of it).
- Every migration in `supabase/migrations/` applied **before** starting
  the new build:

  ```bash
  supabase db push
  # or, from the deployment host:
  for f in $(ls supabase/migrations/*.sql | sort); do
    psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f "$f" || exit 1
  done
  ```

- Private `chat-media` storage bucket (migration 069) and storage
  backups.

**3. wacrm admin account and API key**

- One admin/owner account in the deployed app (sign up, confirm email
  if confirmation is enabled).
- One API key created in **Settings → API keys** with scopes
  `messages:send`, `messages:read`, `conversations:read` (used only by
  the guarded `--smoke` run).

**4. Real test WhatsApp number and consenting recipients**

- A company-owned test phone with WhatsApp installed, able to link a
  device (**WhatsApp → Settings → Linked devices → Link a device**) to
  scan the QR shown in **Settings → WhatsApp**.
- A second consenting test phone (not a customer) to be
  `WACRM_SMOKE_TO`, able to send/receive messages with the test number.
  For `--smoke`, the test phone must message the business first (open
  24-hour customer-service window) or the guardrail must be disabled for
  the test account (`PATCH /api/whatsapp/provider
  {"enforce_24h_window": false}`) or deployment
  (`WHATSAPP_ENFORCE_24H_WINDOW=false`), because the smoke message is
  free-form text.
- Keep the test number's Meta Cloud API credentials on file if rollback
  (S33) will be drilled.

**5. Environment file (`.env.local` on the Docker host)**

Required (names only — never commit values):

```bash
NEXT_PUBLIC_SUPABASE_URL=https://<project>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon-key>
SUPABASE_SERVICE_ROLE_KEY=<service-role-key>
ENCRYPTION_KEY=<64-hex-chars>          # openssl rand -hex 32
WHATSAPP_WORKER_SECRET=<long-random>   # openssl rand -hex 32 (>= 16 chars)
SUPABASE_DB_URL=postgresql://...       # auth store + harness DB checks
NEXT_PUBLIC_SITE_URL=https://crm.example.com
META_APP_SECRET=<meta-app-secret>      # while any cloud_api account exists
# Optional tuning: WHATSAPP_SEND_RATE_PER_SEC, WHATSAPP_SEND_BURST,
# WHATSAPP_SESSION_LEASE_SECONDS, WHATSAPP_WORKER_LOG_LEVEL, ...
# Smoke only (export in the exec shell):
WACRM_API_KEY=wacrm_live_...
WACRM_SMOKE_TO=+14155550123
```

**6. Exact command sequence**

```bash
# Stage 0 — build and start app + worker (worker is opt-in profile)
cp .env.example .env.local   # fill in the values above
docker compose --env-file .env.local up -d --build app worker
docker compose ps            # app + worker healthy
docker compose logs --tail=100 worker

# Read-only verification from inside the app image (worker port is internal)
docker compose exec app node scripts/verify-whatsapp-web.mjs \
  --app-url http://localhost:3000

# Pair the test number: Settings → WhatsApp → WhatsApp Web (QR) →
# Connect WhatsApp → scan QR on the test phone (or PATCH /api/whatsapp/config).

# Guarded smoke test: one tagged text, wait for receipt + inbound reply
docker compose exec \
  -e WACRM_API_KEY=wacrm_live_xxx \
  -e WACRM_SMOKE_TO=+14155550123 \
  app node scripts/verify-whatsapp-web.mjs \
  --app-url http://localhost:3000 --smoke --wait-receipt 60 --wait-reply 90

# Then work through S1–S45 (rollout runbook §5), recording evidence
# per row.

# Backup before/after risky steps
pg_dump "$SUPABASE_DB_URL" --schema=whatsapp_auth --format=custom \
  --file=whatsapp-auth-$(date -u +%Y%m%dT%H%M%SZ).dump

# Rollback drill (S33): flip provider to cloud_api, disconnect session,
# restart worker, verify Meta send/receive, flip back.
docker compose restart worker
```

### Remaining blockers for live verification

| Blocker                                | Why it blocks                                                                                                                                                               | What was verified instead                                                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| No Docker daemon                       | No `docker`/`podman`/`buildah` binary, no `/var/run/docker.sock`, `sudo` requires a password — cannot run `docker build` or `docker compose up`                             | Static Dockerfile/Compose checks (6 test groups), step-simulated runner + worker recipes, harness run from the simulated runner image, exact healthcheck commands against the simulated processes |
| No real WhatsApp test number / QR scan | Pairing, inbound/outbound delivery, receipts, reactions, media, interactive, templates, broadcast pacing/cancellation and 401/403/440/515 handling need a phone that can link the device | Worker bundle + auth store + lease/queue RPC drills + app↔worker protocol + harness logic exercised locally without opening any WhatsApp socket |
| No deployed instance / credentials     | App, worker, hosted Supabase, API key and test phone are not provisioned for this project on this VPS                                                                       | Standalone app + worker + local PostgreSQL 16 + simulated Supabase REST/API v1                                                                 |
| No authorized deployment environment   | Live soak S1–S45 and the 30–60 day stability window require an operator-owned staging/production deployment                                                                   | Everything executable locally is documented above; live items stay **blocked-live**                                                            |

## Local verification status (Phase 20)

Phase 20 re-verified main after fixing the Phase 18 audit findings P1–P11 (P12 is removal-branch only and skipped on main), adding migrations `092`/`093` and updating docs; Phase 21 then removed dead files, exports and unused i18n keys. Local only: no deployed app/worker, paired number or Docker daemon was available, so live checks remain blocked as listed above.

### Local verification executed in Phase 20/21

- **Full suite:** `npm test` — 324 files / 3,707 tests passed; `npx tsc --noEmit` clean; `npm run lint` — 0 errors, 23 pre-existing warnings; `mcp-server` `npm run typecheck` clean.
- **Builds:** `npm run build` passed with CI dummy env; `npm run worker:build` — 276,970 bytes (270.5 kb), 45 modules.
- **Dependency audit:** `npm audit --omit=dev --audit-level=high` — 0 vulnerabilities; no new dependencies.
- **PostgreSQL 16 replay:** all **89 migrations** (`001`–`089`, `092`, `093`) applied from the clean baseline; all seven `supabase/ci/*.sql` suites passed; `092`/`093` re-ran idempotently and `verify-schema.sql` + checks passed afterwards.
- **Migration 092 drill:** dashboard KPIs include `cancelled` broadcasts in the current and previous periods; setup connectivity is provider-aware (`baileys` reads the connected `whatsapp_sessions` row, `cloud_api` reads `whatsapp_config.status`).
- **Harness:** required migrations `075`–`089`, `092`–`093`; 29 feature schema probes (11 in REST mode); harness tests pass.

### Security and performance notes

- Flow `handoff` now sets `ai_autoreply_disabled` on both the explicit and fallback paths, and assignee handoff awaits `conversation_assigned` automations scoped by the run's account/contact; AI auto-reply additionally requires `conversations.status === 'open'`. The AI take-over route fires `conversation_assigned` only after an account-scoped update succeeds (route tests cover cross-account 404 and failed update).
- `headerMediaId` was removed from the provider-neutral API/MCP/render contract while the Meta Cloud API builder keeps its internal `MetaSendTimeParams`; no Cloud API capability was removed and the default provider was not flipped.
- Migrations `092`/`093` keep `SECURITY DEFINER` + `search_path` and re-apply grants; `messages.template_header_text` is covered by the existing table grants/RLS. No secrets or credentials were added.
- Worker bundle grew by 1.2 kb (275,758 → 276,970 bytes, 45 modules) for the lease-renewal map/timers; timers are `unref()`ed, `stopAll` shuts down sessions in parallel, and no dependencies were added.

## Local verification status (WACR-24 final sync)

Both removal branches were rebased onto fork main `207928c` (PRs #19–#25) and the removal migrations renumbered to `094_whatsapp_provider_default.sql` / `095_whatsapp_cloud_api_schema_drop.sql`. Local only: no deployed app/worker, paired number or Docker daemon was available, so live checks remain blocked as listed above.

### Removal branch (`feat/wacr-16-cloud-api-removal-prep`, draft PR #15)

- **Full suite:** `npm test` — 294 files / 3,271 tests passed; `npx tsc --noEmit` clean; `npm run lint` — 0 errors, 25 pre-existing warnings; `mcp-server` `npm run typecheck` clean.
- **Builds:** `npm run build` passed with CI dummy env; `npm run worker:build` — 276,794 bytes (270.3 kb), 45 modules.
- **Dependency audit:** `npm audit --omit=dev --audit-level=high` — 0 vulnerabilities in both root and `mcp-server`.
- **PostgreSQL 16 replay:** all **90 migrations** (`001`–`089` plus `092`–`094`) applied from the clean baseline; all seven `supabase/ci/*.sql` suites passed; `094` re-ran idempotently and `verify-schema.sql` + checks passed afterwards. Data-migration integration test (dry-run/apply/idempotent/rollback) and legacy-media backfill integration test (messages + template headers + rollback) passed.
- **PR #25 integration:** flow handoff AI pause + `conversation_assigned` + assignee/tag pickers, outbound batch lease renewal, cancelled dashboard KPIs/provider-aware setup (`092`), inbox `/api/whatsapp/health` check, `headerMediaId` removed from the provider-neutral contract, automation template header persistence, resolved template text header (`093`), deterministic “First member” round-robin, parallel worker shutdown/command reclaim and Phase 21 cleanup all pass on the Baileys-only contract.
- **Harness:** required migrations `075`–`089`, `092`–`094`; 29 feature schema probes (11 in REST mode); harness tests pass.

### Schema-drop branch (`feat/wacr-16-cloud-api-schema-drop`, no PR)

- **Full suite:** `npm test` — 293 files / 3,261 tests passed; `npx tsc --noEmit` clean; `npm run lint` — 0 errors, 25 pre-existing warnings; `mcp-server` `npm run typecheck` clean.
- **Builds:** `npm run build` passed with CI dummy env; `npm run worker:build` — 276,794 bytes (270.3 kb), 45 modules.
- **Dependency audit:** `npm audit --omit=dev --audit-level=high` — 0 vulnerabilities in both root and `mcp-server`.
- **PostgreSQL 16 replay:** all **91 migrations** (`001`–`089` plus `092`–`095`) applied from the clean baseline; all seven `supabase/ci/*.sql` suites passed; `095` re-ran idempotently and `verify-schema.sql` + checks passed afterwards. Guard fixture refuses unmigrated `cloud_api` / `APPROVED source='meta'` rows and applies after data migration; end-to-end flow (`001`–`094` → data migration → media backfill → `095` → checks) passes; pre-Step-5 scripts refuse a post-`095` database with a clear error.
- **Harness:** required migrations `075`–`089`, `092`–`095`; 5 guard probes (legacy media route deleted); 29 feature schema probes (11 in REST mode); harness tests pass.

## Fixing failures

| Check                 | Typical cause                                                                                                                                                          | Fix                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `app.health`          | App down or database unreachable (`503 degraded`)                                                                                                                      | Check app logs and Supabase connectivity                                                                                              |
| `worker.health`       | `HTTP 401` → `WHATSAPP_WORKER_SECRET` differs between app and worker; connection error → worker not running / wrong URL; `queue: unavailable` → worker could not read queue stats | Align the secret on both services; `docker compose logs worker`; check `SUPABASE_DB_URL`/service-role credentials; use `--worker-url` or run inside Compose |
| `app.guards`          | A route that should require auth/signature answered 200/5xx or was unreachable                                                                                         | Check the route guards and whether an auth proxy in front of the app intercepts requests; verify the app URL                           |
| `db.provider_columns` | Migrations 075/079/080 not applied (`provider`, `enforce_24h_window`, `messages.provider`/key)                                                                         | Apply migrations, re-run                                                                                                              |
| `db.worker_tables`    | Migrations 076/077/078 not applied                                                                                                                                     | Apply migrations; if only auth-store objects are missing, confirm 077 ran and the worker reports its `authStore`                      |
| `db.migrations`       | Required version missing from history (075–089, 092–095, all required)                                                                                           | Apply pending migrations; if the history format is unrecognized it warns instead of failing (schema probes are authoritative)         |
| `db.feature_schema`   | Guardrail column, command lease columns (084), queue defer/lease-renew RPCs (084), `cancel_broadcast` + `cancelled` constraints (085), contact identity tables/RPCs (086), inbound event/cache/reaction tables + RPCs + constraints (088), all-part message columns (089), queue kinds/links (087) or resolved template text header column (093) missing | Apply the migrations listed in the detail; RPC/constraint/trigger-function probes need `SUPABASE_DB_URL` (skipped with REST-only probes) |
| `db.recovery`         | Stale leases, stale session commands, failed/stale queue rows, dead-lettered/stale inbound events, expired message-cache rows, expired/unresolved pending reactions or a large backlog (warning); probe error (failure) | Inspect the queries in [runbook §7.2](whatsapp-web-baileys-rollout.md#72-useful-queries); the worker reconciles stale leases every 15 s after expiry and sweeps caches/reactions; dead-lettered rows need operator follow-up |
| `accounts.sessions`   | All accounts still `cloud_api` → fail; Baileys account `banned`/`logged_out`/`conflict`/`error` → fail; unpaired/disconnected or mixed legacy `cloud_api` rows → warn | See the incident playbook in the [rollout runbook](whatsapp-web-baileys-rollout.md#9-incident-playbook); run `migrate:cloud-api-data -- --apply` for legacy rows, pair via Settings → WhatsApp |
| `smoke.send`          | Missing key/scopes (`401`/`403`), invalid `WACRM_SMOKE_TO`, `window_expired` (24-hour guardrail closed), `whatsapp_not_connected` (session disconnected), provider error (`whatsapp_provider_unavailable` → worker/URL/secret; `meta_error` → Cloud API credentials) | Follow the printed hint; for `window_expired` have the test phone message the business first or disable the guardrail for the test account; verify provider and worker health |
| `smoke.receipt`       | Still `sent` at timeout → warn; `failed` → fail                                                                                                                        | Check recipient phone/receipts, session status, message error reason in the inbox                                                     |
| `smoke.receive`       | No inbound reply within timeout                                                                                                                                        | Reply from the test phone; check session connected, worker→app events route reachable, shared secret matches                          |
| `smoke.persistence`   | Stored `messages.provider` mismatches the account provider, row missing, or Baileys key null                                                                           | Check `send-message.ts` / inbound pipeline persistence; Baileys rows must store the key                                               |
| `smoke.inbound_persistence` | The inbound reply row is missing, has the wrong `messages.provider`, or a null `whatsapp_message_key`                                                             | Check `POST /api/internal/whatsapp/events` → inbound pipeline persistence and that the harness points at the same database           |

## Audit §8.1 verification matrix

Each item of the audit's "do not break" checklist (§8.1) mapped to
automated coverage (CI tests, harness checks) and manual verification
steps (soak checklist IDs in
[whatsapp-web-baileys-rollout.md §5](whatsapp-web-baileys-rollout.md#5-soak-test-checklist)).
"CI tests" means the repository's Vitest suite and the Migrations SQL
checks (the `Migrations` workflow, path-filtered to `supabase/**` and the
workflow file); exact file names may grow as Phases 3–5 land.

| #   | §8.1 item                                                                                                                                                                                   | Automated                                                                                                                                                                                                                                   | Manual (runbook §5)                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1   | Connection/onboarding (Cloud API legacy): config save/validate/register/subscribe, verify registration, webhook GET/POST HMAC, multi-app/multi-WABA, delete config                          | Existing route tests (`src/app/api/whatsapp/config/*`, webhook, meta-api tests); harness `accounts.sessions` shows `cloud_api` accounts untouched                                                                                           | S34                                                |
| 2   | Connection (Baileys): connect → QR → connected, refresh, admin-only, logout clears creds, disconnect keeps creds, restart, reconnect after app/worker restart, duplicate-socket conflict    | Session route tests + worker/session-manager tests (Phase 2); harness `worker.health`, `accounts.sessions`, `db.worker_tables`; CI SQL checks for `whatsapp_sessions`                                                                       | §4 pairing; S14, S15, S16, S17, S18, S19, S20, S31 |
| 3   | Inbound text: contact/conversation/message/unread/preview/Realtime/webhook, idempotent, no `fromMe` duplicate                                                                               | `inbound-pipeline.test.ts`; harness `smoke.receive`                                                                                                                                                                                         | S4, S5, S6                                         |
| 4   | Outbound text: composer + `/api/v1/messages`, row status, response shape/`whatsapp_message_id`, 24h guardrail                                                                               | `send-message`/transport/route tests; harness `smoke.send`, `smoke.persistence`, `smoke.receipt`                                                                                                                                            | S2, S3, S30                                        |
| 5   | Media outbound: image/video/audio(PTT)/document, caps, visible in WhatsApp + history                                                                                                        | Transport/media tests (Phase 3); harness does not send media                                                                                                                                                                                | S7                                                 |
| 6   | Media inbound: download at ingest, `chat-media`, `/api/media/...` after restart, placeholders, legacy Meta proxy                                                                            | Worker media + storage tests (Phase 3); CI storage/RLS checks                                                                                                                                                                               | S8                                                 |
| 7   | Reactions: outbound add/remove, inbound add/remove, target resolves, legacy path unchanged                                                                                                  | Reaction/pipeline tests; harness `smoke.persistence` (key present for reactions)                                                                                                                                                            | S10                                                |
| 8   | Replies/quotes                                                                                                                                                                              | Pipeline/transport tests                                                                                                                                                                                                                    | S11                                                |
| 9   | Interactive: buttons/lists native or numbered fallback, inbound payloads, flows/automations, validation                                                                                     | Interactive + template-render tests (Phase 3/4)                                                                                                                                                                                             | S12                                                |
| 10  | Templates (local): CRUD with headers/body/footer/buttons, picker/broadcast/automation/flow/API/MCP, variables, legacy Meta submit/sync                                                      | Template tests (Phase 4); harness `db.migrations` (079), `db.provider_columns`; API smoke only sends text                                                                                                                                   | S13                                                |
| 11  | Broadcasts: wizard/audience/variables, worker queue pacing, statuses/retry/resume, cancel on disconnect, legacy browser path                                                                | Broadcast tests (Phase 4); harness `db.worker_tables` (queue table); §7 monitoring queries                                                                                                                                                  | S21                                                |
| 12  | Automations: triggers, send_message/buttons/list/template, tags/conditions/wait/webhook/wait_for_reply, cron, loop guard                                                                    | Automation tests; harness `smoke.receive` (inbound triggers)                                                                                                                                                                                | S22                                                |
| 13  | Flows: triggers, send nodes, collect_input, conditions, tags, handoff, timeout cron, validation                                                                                             | Flow tests                                                                                                                                                                                                                                  | S22                                                |
| 14  | AI: auto-reply, limits, typing, handoff, manual reply, no duplicates, opt-out                                                                                                               | `src/lib/ai/auto-reply.test.ts` + transport tests                                                                                                                                                                                           | S23                                                |
| 15  | Statuses/receipts: sent/delivered/read/failed, out-of-order, failed reasons, status ladder                                                                                                  | Status/receipt tests; harness `smoke.receipt`                                                                                                                                                                                               | S9                                                 |
| 16  | Identity: phone-only, BSUID/username legacy, LID inbound, phone↔LID resolution, dedupe, send to existing conversations                                                                      | Identity/jid/alias/merge tests (Phase 3 + 15.3); harness `db.migrations` (081, 086) and `db.feature_schema` (identity tables/RPCs)                                                                                                          | S24, S37                                           |
| 17  | Public API v1: `/me`, contacts, conversations, send text/media/template/interactive, broadcasts, webhooks, auth/scopes/errors/limits                                                        | `src/app/api/v1/**` tests; harness `smoke.send` exercises `/me`, `/messages`, conversation messages                                                                                                                                         | S25                                                |
| 18  | Outbound webhooks: `message.received`, `message.status_updated`, `conversation.created`, signature/retries/SSRF                                                                             | `src/lib/webhooks/*` tests + pipeline tests                                                                                                                                                                                                 | S26                                                |
| 19  | MCP: `send_message` (text/template/media/interactive), read tools, `send_broadcast`                                                                                                         | `mcp-server` typecheck + API tests + `src/mcp-server-tools.test.ts`                                                                                                                                                                         | S27                                                |
| 20  | Dashboard/notifications: setup checklist, health chip, failed messages, unread, browser notifications, Realtime                                                                             | Build/typecheck + UI tests; harness `app.health`                                                                                                                                                                                            | S28                                                |
| 21  | Security/RLS: session/auth/queue tables invisible to anon/authenticated, secrets hidden, internal endpoints authenticated, QR never logged, admin-only session actions, encryption/rotation | Migrations job: `supabase/ci/verify-schema.sql`, `secret-columns-checks.sql`, `tenant-write-checks.sql`, `new-project-grants-*.sql`; session/internal route tests; harness `db.provider_columns`, `db.worker_tables` confirm schema objects | S29                                                |
| 22  | Deployment: Compose app+worker bring-up, restart both without re-pairing, upgrade/rollback, embedded single-process mode, CI green, docs accurate                                           | CI jobs (Lint/typecheck/test/build, Dependency audit, Migrations); harness full run (`app.health`, `worker.health`, `db.*`, `accounts.sessions`, smoke)                                                                                     | S14, S15, S16, S31, S32, S33                       |

### What the harness cannot verify

These remain manual (phone/UI/protocol dependent) and are covered by the
soak checklist:

- Real QR scanning, expiry, refresh and phone-side login failures.
- Actual WhatsApp delivery of media, reactions, quotes, interactive
  payloads and templates (the harness smoke test sends text only).
- Receipts when the recipient phone disables them.
- Phone unlink (`401`), ban (`403`), duplicate socket (`440`), restart
  required (`515`) and protocol changes.
- Broadcast pacing timing and browser-vs-worker behavior.
- Dashboard UI, Realtime updates, browser notifications and MCP UI
  flows.
- Backup/restore and rollback drills on a real deployment (the
  database-level steps were verified locally — see
  [Local verification status](#local-verification-status-phase-19);
  staging reconnect and live Meta traffic remain manual).

The harness also does not assert RLS/grants directly; the Migrations CI
job (`supabase/ci/*.sql`) is the authoritative check for table
visibility and secret-column hiding.
