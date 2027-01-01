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
| `db.migrations`       | Migration history records 075–081 (required: 075, 076, 078, 080; conditional: 077; expected: 079, 081)                                                                                                                                                                   | Direct Postgres `supabase_migrations.schema_migrations` only; skipped with REST             |
| `accounts.sessions`   | Per-account provider (`cloud_api` vs `baileys`) and session state; fails on `logged_out`/`banned`/`conflict`/`error`, warns on unpaired/disconnected Baileys accounts                                                                                                    | `whatsapp_config` + `whatsapp_sessions` (DB), falling back to worker `/health` session data |
| `smoke.send`          | Guarded: `GET /api/v1/me` (key + scopes), `POST /api/v1/messages` sends one tagged text to `WACRM_SMOKE_TO`, message is visible in the conversation history with `whatsapp_message_id`                                                                                   | Public API v1                                                                               |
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
  broadcasts.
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

## Fixing failures

| Check                 | Typical cause                                                                                                                                                          | Fix                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `app.health`          | App down or database unreachable (`503 degraded`)                                                                                                                      | Check app logs and Supabase connectivity                                                                                              |
| `worker.health`       | `HTTP 401` → `WHATSAPP_WORKER_SECRET` differs between app and worker; connection error → worker not running / wrong URL                                                | Align the secret on both services; `docker compose logs worker`; use `--worker-url` or run inside Compose                             |
| `db.provider_columns` | Migrations 075/080 not applied                                                                                                                                         | Apply migrations, re-run                                                                                                              |
| `db.worker_tables`    | Migrations 076/077/078 not applied                                                                                                                                     | Apply migrations; if only auth-store objects are missing, confirm 077 ran and the worker reports its `authStore`                      |
| `db.migrations`       | Required version missing from history                                                                                                                                  | Apply pending migrations; if the history format is unrecognized it warns instead of failing (schema probes are authoritative)         |
| `accounts.sessions`   | Baileys account `banned`/`logged_out`/`conflict`/`error` → fail; unpaired/disconnected → warn                                                                          | See the incident playbook in the [rollout runbook](whatsapp-web-baileys-rollout.md#9-incident-playbook); pair via Settings → WhatsApp |
| `smoke.send`          | Missing key/scopes (`401`/`403`), invalid `WACRM_SMOKE_TO`, provider error (`whatsapp_provider_unavailable` → worker/URL/secret; `meta_error` → Cloud API credentials) | Follow the printed hint; verify the account provider and worker health                                                                |
| `smoke.receipt`       | Still `sent` at timeout → warn; `failed` → fail                                                                                                                        | Check recipient phone/receipts, session status, message error reason in the inbox                                                     |
| `smoke.receive`       | No inbound reply within timeout                                                                                                                                        | Reply from the test phone; check session connected, worker→app events route reachable, shared secret matches                          |
| `smoke.persistence`   | Stored `messages.provider` mismatches the account provider, row missing, or Baileys key null                                                                           | Check `send-message.ts` / inbound pipeline persistence; Baileys rows must store the key                                               |

## Audit §8.1 verification matrix

Each item of the audit's "do not break" checklist (§8.1) mapped to
automated coverage (CI tests, harness checks) and manual verification
steps (soak checklist IDs in
[whatsapp-web-baileys-rollout.md §5](whatsapp-web-baileys-rollout.md#5-soak-test-checklist)).
"CI tests" means the repository's Vitest suite and the Migrations SQL
checks that run on every PR; exact file names may grow as Phases 3–5
land.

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
| 16  | Identity: phone-only, BSUID/username legacy, LID inbound, phone↔LID resolution, dedupe, send to existing conversations                                                                      | Identity/jid tests (Phase 3); harness `db.migrations` (081)                                                                                                                                                                                 | S24                                                |
| 17  | Public API v1: `/me`, contacts, conversations, send text/media/template/interactive, broadcasts, webhooks, auth/scopes/errors/limits                                                        | `src/app/api/v1/**` tests; harness `smoke.send` exercises `/me`, `/messages`, conversation messages                                                                                                                                         | S25                                                |
| 18  | Outbound webhooks: `message.received`, `message.status_updated`, `conversation.created`, signature/retries/SSRF                                                                             | `src/lib/webhooks/*` tests + pipeline tests                                                                                                                                                                                                 | S26                                                |
| 19  | MCP: `send_message` (text/template/media), read tools, `send_broadcast`                                                                                                                     | `mcp-server` typecheck + API tests                                                                                                                                                                                                          | S27                                                |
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
- Backup/restore and rollback drills (staging).

The harness also does not assert RLS/grants directly; the Migrations CI
job (`supabase/ci/*.sql`) is the authoritative check for table
visibility and secret-column hiding.
