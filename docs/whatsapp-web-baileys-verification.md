# WhatsApp Web (Baileys) live verification

This page documents the live verification harness
(`scripts/verify-whatsapp-web.mjs`, npm script
`verify:whatsapp-web`) and maps the audit's "do not break" checklist
(§8.1) to automated and manual verification steps.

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
| `worker.health`       | Worker reachable, shared secret accepted, reports `ok`, active auth store, session count (and queue stats when present)                                                                                                                                                  | `GET {worker}/health` with `Authorization: Bearer $WHATSAPP_WORKER_SECRET`                  |
| `db.provider_columns` | `whatsapp_config.provider` (default `cloud_api`), `messages.provider`, `messages.whatsapp_message_key` exist (migrations 075/080)                                                                                                                                        | Direct Postgres (`SUPABASE_DB_URL`) or Supabase REST (service role)                         |
| `db.worker_tables`    | `whatsapp_sessions`, `whatsapp_session_commands`, `whatsapp_outbound_queue` exist; auth-store objects detected (schema `whatsapp_auth` and/or `whatsapp_auth_creds` + `whatsapp_auth_keys`); reports the worker's active `authStore` when known (migrations 076/077/078) | Direct Postgres or Supabase REST                                                            |
| `db.migrations`       | Migration history records 075–081 (required: 075, 076, 077, 078, 080; expected: 079, 081)                                                                                                                                                                                | Direct Postgres `supabase_migrations.schema_migrations` only; skipped with REST             |
| `accounts.sessions`   | Per-account provider (`cloud_api` vs `baileys`) and session state; fails on `logged_out`/`banned`/`conflict`/`error`, warns on unpaired/disconnected Baileys accounts                                                                                                    | `whatsapp_config` + `whatsapp_sessions` (DB), falling back to worker `/health` session data |
| `smoke.send`          | Guarded: `GET /api/v1/me` (key + scopes), `POST /api/v1/messages` sends one tagged text to `WACRM_SMOKE_TO` (requires an open 24-hour customer-service window for that contact, or the guardrail disabled for the test account), message is visible in the conversation history with `whatsapp_message_id` | Public API v1                                                                               |
| `smoke.receipt`       | Guarded + `--wait-receipt N`: message reaches `delivered`/`read` within N seconds                                                                                                                                                                                        | Public API v1 conversation messages                                                         |
| `smoke.receive`       | Guarded + `--wait-reply N`: an inbound reply from `WACRM_SMOKE_TO` arrives within N seconds (prints a prompt; reply from the test phone)                                                                                                                                 | Public API v1 conversation messages                                                         |
| `smoke.persistence`   | Guarded + DB access: the stored `messages` row has the account's provider and (for Baileys) a non-null `whatsapp_message_key`                                                                                                                                            | Database                                                                                    |

### Non-destructive guarantees

- **Read-only by default.** Without `--smoke` the harness only issues
  `GET` requests and read-only database queries.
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
[PASS] worker.health — 200 ok; worker worker-1; auth store: postgres; 1 active session(s)
[PASS] db.provider_columns — whatsapp_config.provider (default cloud_api), messages.provider, messages.whatsapp_message_key present
[PASS] db.worker_tables — whatsapp_sessions, whatsapp_session_commands, whatsapp_outbound_queue present; auth store: schema whatsapp_auth + tables whatsapp_auth_creds + whatsapp_auth_keys (worker reports authStore=postgres)
[PASS] db.migrations — 075–081 applied
[PASS] accounts.sessions — 2 account(s): 1 cloud_api, 1 baileys, all connected
[SKIP] smoke.send — read-only run; pass --smoke with WACRM_API_KEY and WACRM_SMOKE_TO to send one tagged test message
[SKIP] smoke.receipt — requires --smoke and --wait-receipt
[SKIP] smoke.receive — requires --smoke and --wait-reply
[SKIP] smoke.persistence — requires --smoke and database access

Summary: 6 passed, 0 failed, 0 warning(s), 4 skipped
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

### S1–S34 soak checklist status

Status values: **verified locally** (executed on this VPS with the
local stack described above), **partially verified locally** (some
automated or local evidence exists, but the live step is outstanding),
**blocked-live** (needs a real WhatsApp number/QR scan or a deployed
instance and was not executed).

| ID  | Check                                | Status                     | Local evidence / live blocker                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | App health, worker health, DB schema | Verified locally           | Real standalone app `/api/health` 200; real worker `/health` 200/401; local PG migrations 075–081; harness read-only run 6/6 pass. Compose bring-up itself is blocked (no Docker).                                                                                                                                  |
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
| S14 | Worker restart                       | Partially verified locally | Real worker SIGTERM graceful shutdown verified (exit 0, `worker stopped`, port closed) and lease release RPC tested at DB level. **Finding:** after an ungraceful stop a stale lease makes `resumeAll` skip the session with no retry until manual Restart/Connect; reconnect without re-scan needs a live session. |
| S15 | App restart                          | Partially verified locally | Standalone app restart with the worker running and the internal events route verified; worker→app delivery resumes on the HTTP path. Embedded mode lacks a SIGTERM stop hook (finding). Live session continuity needs a paired number.                                                                              |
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
| S31 | Embedded fallback                    | Partially verified locally | Real standalone app with embedded worker: warning logged, `embedded: true`, 127.0.0.1-only bind, 401 without secret, failure modes logged without breaking the app, stale lease skipped. Pairing/send/receive blocked-live; no graceful stop hook (finding).                                                        |
| S32 | Backup/restore drill                 | Partially verified locally | DB-level drill: `pg_dump --schema=whatsapp_auth` (18 tables after Baileys init), fallback tables dump, full restore into a fresh DB, clear leases, claim succeeds. Real credentials/staging reconnect blocked-live.                                                                                                 |
| S33 | Rollback drill                       | Partially verified locally | DB-level: `authenticated` cannot flip provider, `service_role` flips `baileys → cloud_api` keeping Meta credentials, invalid provider rejected, flips back. Live Meta send/receive blocked-live.                                                                                                                    |
| S34 | No Cloud API regression              | Partially verified locally | Existing Meta/Cloud API tests remain green in CI (2,732 tests); provider rollback verified at DB level; live Cloud API account send/templates/webhook blocked-live.                                                                                                                                                 |

### Findings from Phase 10 (not fixed here; flagged for follow-up)

1. **`resumeAll` does not retry a skipped locked session** —
   `worker/session-manager.ts` (`resumeAll`). On boot, if another
   worker's lease is still unexpired (crash/SIGKILL, or an embedded
   app restart inside the lease TTL), `connect` throws `locked`, the
   error is caught and logged as `session resume skipped`, and nothing
   retries until an admin clicks **Restart**/**Connect** or the process
   restarts after the lease expires. Mitigation in the meantime: use
   graceful stops (`docker compose restart`/`stop`), or wait
   `WHATSAPP_SESSION_LEASE_SECONDS` and click **Restart**.
2. **Embedded worker has no graceful shutdown hook** —
   `src/instrumentation-node.ts` / `worker/embedded.ts` start the
   runtime but do not call `runtime.stop()` on SIGTERM/SIGINT, so
   sockets are not closed gracefully and leases are not released on app
   stop (verified: no `worker stopped` log on SIGTERM). Combined with
   finding 1, an embedded restart within the lease TTL skips auto-resume.
3. **Worker logger redacts the `authStore` field** —
   `worker/logger.ts` treats any key containing `auth` as sensitive, so
   the `worker started` line logs `"authStore":"[redacted]"`. The value
   is still available from `GET /health` (and the harness prints it).
4. **Compose worker profile (fixed in this wave)** — the worker is now
   in the opt-in `whatsapp-web` profile so plain `docker compose up`
   starts only the app; start the worker with
   `docker compose --env-file .env.local up -d --build app worker`.

### Remaining blockers for live verification

| Blocker                                | Why it blocks                                                                                                                                                               | What was verified instead                                                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| No Docker daemon                       | No `docker`/`podman`/`buildah` binary, no `/var/run/docker.sock`, `sudo` requires a password — cannot run `docker build` or `docker compose up`                             | Static Dockerfile/Compose checks (46), step-simulated worker and app image recipes, exact healthcheck commands against the simulated processes |
| No real WhatsApp test number / QR scan | Pairing, inbound/outbound delivery, receipts, reactions, media, interactive, templates, broadcast pacing and 401/403/440/515 handling need a phone that can link the device | Worker bundle + auth store + lease RPCs + app↔worker protocol + harness smoke logic exercised locally without opening any WhatsApp socket      |
| No deployed instance / credentials     | App, worker, hosted Supabase, API key and test phone are not provisioned for this project on this VPS                                                                       | Standalone app + worker + local PostgreSQL 16 + simulated Supabase REST/API v1                                                                 |
| No authorized deployment environment   | Live soak S1–S34 and the 30–60 day stability window require an operator-owned staging/production deployment                                                                 | Everything executable locally is documented above; live items stay **blocked-live**                                                            |

## Fixing failures

| Check                 | Typical cause                                                                                                                                                          | Fix                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `app.health`          | App down or database unreachable (`503 degraded`)                                                                                                                      | Check app logs and Supabase connectivity                                                                                              |
| `worker.health`       | `HTTP 401` → `WHATSAPP_WORKER_SECRET` differs between app and worker; connection error → worker not running / wrong URL                                                | Align the secret on both services; `docker compose logs worker`; use `--worker-url` or run inside Compose                             |
| `db.provider_columns` | Migrations 075/080 not applied                                                                                                                                         | Apply migrations, re-run                                                                                                              |
| `db.worker_tables`    | Migrations 076/077/078 not applied                                                                                                                                     | Apply migrations; if only auth-store objects are missing, confirm 077 ran and the worker reports its `authStore`                      |
| `db.migrations`       | Required version missing from history (075, 076, 077, 078, 080)                                                                                                        | Apply pending migrations; if the history format is unrecognized it warns instead of failing (schema probes are authoritative)         |
| `accounts.sessions`   | Baileys account `banned`/`logged_out`/`conflict`/`error` → fail; unpaired/disconnected → warn                                                                          | See the incident playbook in the [rollout runbook](whatsapp-web-baileys-rollout.md#9-incident-playbook); pair via Settings → WhatsApp |
| `smoke.send`          | Missing key/scopes (`401`/`403`), invalid `WACRM_SMOKE_TO`, `window_expired` (24-hour guardrail closed), `whatsapp_not_connected` (session disconnected), provider error (`whatsapp_provider_unavailable` → worker/URL/secret; `meta_error` → Cloud API credentials) | Follow the printed hint; for `window_expired` have the test phone message the business first or disable the guardrail for the test account; verify provider and worker health |
| `smoke.receipt`       | Still `sent` at timeout → warn; `failed` → fail                                                                                                                        | Check recipient phone/receipts, session status, message error reason in the inbox                                                     |
| `smoke.receive`       | No inbound reply within timeout                                                                                                                                        | Reply from the test phone; check session connected, worker→app events route reachable, shared secret matches                          |
| `smoke.persistence`   | Stored `messages.provider` mismatches the account provider, row missing, or Baileys key null                                                                           | Check `send-message.ts` / inbound pipeline persistence; Baileys rows must store the key                                               |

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
| 16  | Identity: phone-only, BSUID/username legacy, LID inbound, phone↔LID resolution, dedupe, send to existing conversations                                                                      | Identity/jid/alias/merge tests (Phase 3 + 15.3); harness `db.migrations` (081, 086)                                                                                                                                                        | S24                                                |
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
  [Local verification status](#local-verification-status-phase-10);
  staging reconnect and live Meta traffic remain manual).

The harness also does not assert RLS/grants directly; the Migrations CI
job (`supabase/ci/*.sql`) is the authoritative check for table
visibility and secret-column hiding.
