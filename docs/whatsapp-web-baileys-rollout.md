# WhatsApp Web (Baileys) rollout runbook

> **Status — historical staged rollout; superseded by the Cloud API
> removal runbook.** This runbook documents the dual-provider rollout
> (staged per-account migration, soak testing, rollback to `cloud_api`,
> monitoring and auth-state backup/restore) that was executed while
> Cloud API still existed. The Cloud API provider is now removed on the
> gated removal branch: for data migration, backup/rollback and the
> exact merge/deploy gate use
> [Cloud API removal and data migration](./whatsapp-web-baileys-cloud-api-removal.md).
> The soak checklist (S1–S45) and monitoring queries here remain useful
> for live verification; Cloud API rollback/flip instructions no longer
> apply.
>
> **Related docs:** [WhatsApp Web provider guide](whatsapp-web-baileys.md)
> (architecture, env vars, disconnect matrix) ·
> [Operator quick-start](whatsapp-web-baileys-quickstart.md) ·
> [Verification harness and §8.1 matrix](whatsapp-web-baileys-verification.md) ·
> [Docker](docker.md) · [Public API](public-api.md) · [MCP](mcp.md) ·
> [Connection troubleshooting](whatsapp-connection-troubleshooting.md) ·
> [Encryption key rotation](encryption-key-rotation.md) ·
> [Cloud API removal runbook](whatsapp-web-baileys-cloud-api-removal.md)

## 1. Purpose and scope

The migration keeps two providers behind one column,
`whatsapp_config.provider`:

| Value                 | Meaning                                                |
| --------------------- | ------------------------------------------------------ |
| `cloud_api` (default) | Meta official Cloud API — existing behavior, unchanged |
| `baileys`             | WhatsApp Web session owned by the worker process       |

Rollout is **per account and staged**, never a big-bang switch. The
runbook's job is to make every stage reversible in minutes, with
evidence recorded for each check. The audit's "do not break" checklist
(§8.1 of the audit report) maps to automated and manual verification
steps in
[whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md).

What is **out of scope** for this migration (do not enable during
rollout): full history sync, groups, status broadcasts, newsletters,
multiple numbers per account.

## 2. Rollout stages

| Stage                          | Scope                                                                                           | Duration (minimum)                                   | Exit criteria                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| 0 — Pre-flight                 | Deploy build + worker, apply migrations, configure env                                          | 1 day                                                | Harness read-only checks pass; backups verified                                  |
| 1 — Internal test number       | One company-owned test number, paired on a dedicated test phone                                 | ≥ 72 h active soak                                   | Every item in §5 passes; rollback drill done twice; zero open P1/P2              |
| 2 — Opt-in pilot accounts      | Named accounts that asked for it (written opt-in)                                               | ≥ 14 days per account                                | No P1, no open P2; error/ban metrics within §7 thresholds; rollback drill proven |
| 3 — Default for new accounts   | New `whatsapp_config` rows default to `baileys` (existing rows stay `cloud_api` until migrated) | until Stage 4 completes                              | New accounts pair and pass the smoke checklist on first try                      |
| 4 — Migrate remaining accounts | One account at a time from `cloud_api` to `baileys`                                             | 30–60 days stability window after the last migration | All active accounts on `baileys`; zero unplanned rollbacks in the final 30 days  |
| 5 — Meta sunset                | Retire Meta-only code/docs/env per §6.3 of the audit                                            | separate Captain-approved PR                         | §10 checklist complete                                                           |

### Stage 0 — Pre-flight

**Entry:** Phases 2–5 merged into the deployed branch; change window
agreed.

**Actions**

1. Confirm the migration set is applied (see §3.1) — `075` through
   `093`.
2. Configure app and worker environment (§3.2) and start the worker
   service (§3.3). Keep `cloud_api` as the provider for every existing
   account.
3. Take a database backup and note the restore point (§8).
4. Run the verification harness read-only from the app container (the
   worker port is internal only):

   ```bash
   docker compose exec app node scripts/verify-whatsapp-web.mjs --app-url http://localhost:3000
   ```

   Every non-smoke check must be `PASS` (warnings only for expected
   not-yet-used features). Fix anything else before continuing.

5. Confirm the app health endpoint and the worker health endpoint
   respond, and that the worker port is **not** published on the host.

**Exit:** harness read-only run has zero failures; backup restore
point recorded; no account is on `baileys` yet.

### Stage 1 — Internal test number

**Entry:** Stage 0 exit met; two test phones available (one to hold the
linked WhatsApp account, one chat partner) and a test account with admin
access.

**Actions**

1. Flip the test account to `baileys` (§4.1), pair the number (§4.2).
2. Run the full soak checklist (§5) — record every check with date,
   time, operator and evidence (message id, screenshot, log line).
3. Restart the worker, restart the app, and redeploy the stack at least
   once each, confirming reconnect without re-scanning (§5 S14–S16).
4. Run the rollback drill (§6) to `cloud_api` and back at least twice;
   record the time to rollback (target: under 5 minutes).
5. Exercise the failure paths on the test number: unlink the device
   from the phone (401 `logged_out`), run a duplicate socket (440
   `conflict`), simulate a forbidden number if a sandbox is available
   (403 `banned`).

**Exit:** all §5 checks pass or are documented with an accepted
explanation; no open P1/P2; rollback drill under 5 minutes; soak ran
≥ 72 h with normal message volume and at least one full day of idle
(no messages) followed by successful send/receive.

**Rollback trigger:** any data loss, duplicate outbound sends, a
session that cannot reconnect without re-pairing, or a ban/logout that
the runbook cannot explain.

### Stage 2 — Opt-in pilot accounts

**Entry:** Stage 1 exit met; Captain has approved the pilot list.
Each pilot account must have Meta credentials and webhook still on file
(the rollback path) and a named admin who requested the switch.

**Actions**

1. For each pilot account, confirm the Meta configuration is still
   valid (Cloud API fallback) and a backup exists.
2. Flip the account to `baileys` and pair the number (§4).
3. Run the harness smoke test per account (`--smoke`, see
   [verification doc](whatsapp-web-baileys-verification.md)).
4. Monitor §7 metrics daily; check the session status and queue depth.
5. Keep the account's Meta webhook registered and credentials in place
   for the entire pilot.

**Exit:** ≥ 14 days per pilot account with no P1, no open P2, no
unplanned rollback, and error/ban metrics within thresholds (§7).

**Rollback trigger:** any P1; a P2 unresolved within one business day;
any `banned` state; failed sends above threshold; inbound delays over
the agreed SLO.

### Stage 3 — Default for new accounts

**Entry:** Stage 2 exit met; Captain approval.

**Actions**

1. Change the onboarding/default provider for newly created
   `whatsapp_config` rows to `baileys` (keep the `cloud_api` option
   available in the UI and API). Existing accounts are not touched.
2. Update the operator quick-start and UI copy to point new users at
   the WhatsApp Web connection flow.
3. Verify the first new accounts end-to-end with the harness.

**Exit:** new accounts pair and pass the smoke checklist without manual
SQL or environment changes.

### Stage 4 — Migrate remaining accounts

**Entry:** Stage 3 exit met; Captain approval of the migration list.

**Actions**

1. Work one account at a time: verify Meta fallback is valid → flip to
   `baileys` → pair → run harness → observe for at least 24 h before
   the next account.
2. Prefer low-volume accounts first; keep the highest-volume accounts
   for the end of the stage.
3. Track the list of migrated accounts and any rollbacks in the rollout
   log.

**Exit:** all active accounts on `baileys`; all pass the §8.1 checklist;
30–60 days stable (see §10) before Stage 5.

### Stage 5 — Meta sunset

Only after §10 criteria are met and Captain approves the cleanup PR.
See §10.

## 3. Prerequisites

### 3.1 Migrations

Apply every migration before restarting on the new build. All are
additive and idempotent:

| Migration                          | Adds                                                                                                                     | Phase |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----- |
| `075_whatsapp_provider.sql`        | `whatsapp_config.provider` (default `cloud_api`), nullable Meta fields, partial unique index, member `SELECT (provider)` | 1     |
| `076_whatsapp_sessions.sql`        | `whatsapp_sessions` state/lease table + claim/renew/release RPCs                                                         | 2     |
| `077_whatsapp_auth_state.sql`      | `whatsapp_auth` schema + `wacrm_worker` role, encrypted `whatsapp_auth_creds` / `whatsapp_auth_keys` tables              | 2     |
| `078_whatsapp_commands_queue.sql`  | `whatsapp_session_commands` + `whatsapp_outbound_queue`                                                                  | 2     |
| `079_whatsapp_templates_local.sql` | local-template support on `message_templates`                                                                            | 4     |
| `080_messages_provider_key.sql`    | `messages.provider`, `messages.whatsapp_message_key` + index                                                             | 1     |
| `081_contacts_jid_lid.sql`         | contacts JID/LID identity columns (`wa_jid` / `wa_lid`)                                                                  | 3     |
| `082_hide_api_key_hashes.sql`      | revokes `api_keys.key_hash` from PostgREST roles (security hardening)                                                    | 8     |
| `083_phase8_contact_and_reply_fixes.sql` | tag search over identity columns, bot-reply timestamps, single pending wait per contact, AI chunking fixes         | 8     |
| `084_whatsapp_worker_reliability.sql` | command lease/attempts, outbound-queue lease renewal + defer + atomic broadcast finalize                              | 8     |
| `085_broadcast_cancellation.sql`   | `cancel_broadcast` RPC, `cancelled` statuses on broadcasts/recipients, updated claim/complete/dashboard RPCs              | 15    |
| `086_contact_identity_map.sql`     | `contact_identities` aliases (trigger-synced), service-role `contact_lid_mappings`, `canonical_contact_identity` / `record_contact_lid_mapping` / `merge_contacts` RPCs, identity-aware duplicate merge + tag filter, backfill and `redeem_invitation` guard | 15.3  |
| `087_whatsapp_outbound_queue_links_kinds.sql` | outbound queue kinds narrowed to `text`/`template`/`reaction`, account-scoped broadcast FK + same-account link trigger, unique `broadcasts(id, account_id)` index | 15.7  |
| `088_whatsapp_inbound_reliability.sql` | `whatsapp_inbound_events` outbox + sequence and claim/complete/release/cleanup RPCs, encrypted `whatsapp_message_cache` + cleanup RPC, `whatsapp_pending_reactions`, `redeem_invitation` guard | 15.1 / 15.2 / 15.4 |
| `089_whatsapp_message_parts.sql`   | `messages.whatsapp_message_parts` + `broadcast_recipients.whatsapp_message_ids` (GIN-indexed), updated `complete_whatsapp_outbound_queue_broadcast` storing all part ids while preserving cancellation | 15.1 / GAP-25 |
| `092_dashboard_overview_cancelled_and_setup.sql` | `dashboard_overview`: broadcast delivered/read KPIs include `cancelled` campaigns; `setup.whatsappConnected` is provider-aware (Baileys session vs Cloud API config status) | 20 |
| `093_message_template_header_text.sql` | `messages.template_header_text` — resolved text-header content of an outbound template send for the Inbox bubble | 20 |
| `094_whatsapp_provider_default.sql` | Cloud API removal branch: flips `whatsapp_config.provider` and `messages.provider` defaults to `baileys` (no existing row is rewritten) | 16 |
| `095_whatsapp_cloud_api_schema_drop.sql` | Step 5 schema-drop branch only: drops Meta-only columns/indexes/status CHECK, sets `message_templates.status` DEFAULT `APPROVED` and `source` DEFAULT `local` (guarded against unmigrated rows) | 16 (Step 5) |

Apply with the Supabase CLI (`supabase db push`) or your normal
migration pipeline. Verify with the harness (`db.provider_columns`,
`db.worker_tables`, `db.migrations`) or directly:

```sql
-- provider columns
select table_name, column_name, column_default
from information_schema.columns
where table_schema = 'public'
  and ((table_name = 'whatsapp_config' and column_name = 'provider')
    or (table_name = 'messages' and column_name in ('provider', 'whatsapp_message_key')));

-- worker tables
select to_regclass('public.whatsapp_sessions') as sessions,
       to_regclass('public.whatsapp_session_commands') as commands,
       to_regclass('public.whatsapp_outbound_queue') as queue;

-- auth store objects
select exists(select 1 from information_schema.schemata where schema_name = 'whatsapp_auth') as auth_schema,
       to_regclass('public.whatsapp_auth_creds') as auth_creds,
       to_regclass('public.whatsapp_auth_keys') as auth_keys;
```

> **Note:** the WhatsApp Web migrations `075`–`089` plus `092`/`093` are
> merged on fork main (`207928c`). The Cloud API removal branch adds
> `094_whatsapp_provider_default.sql`; version numbers are what the
> harness checks, so the checks work even if a filename changes. All 90
> migrations (`001`–`089` plus `092`–`094`: 89 on main + `094` on the
> removal branch) replay cleanly from a baseline database and the WhatsApp
> migrations re-run idempotently (verified locally on PostgreSQL 16 in
> Phase 10, re-checked in Phase 19, and re-checked with `094` on
> `207928c` in WACR-24 — see the
> [verification doc](whatsapp-web-baileys-verification.md#local-verification-status-phase-19)).

### 3.2 Environment variables

Names only — never commit values. Set the shared values in `.env.local`
(loaded by Compose `env_file`) and the worker-specific values on the
worker service.

**Shared / app + worker**

| Variable                             | Required                                | Purpose                                                                                                    |
| ------------------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`           | yes                                     | Supabase project URL (worker also reads `SUPABASE_URL` as fallback)                                        |
| `SUPABASE_SERVICE_ROLE_KEY`          | yes                                     | Service-role key used by the worker and app server code                                                    |
| `WHATSAPP_WORKER_SECRET`             | yes                                     | Shared secret for app↔worker internal calls; ≥ 16 chars, long random value. Identical on both services     |
| `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` | yes (app); yes for encrypted auth store | Existing AES-256-GCM keyring; used for stored secrets and for the `supabase-encrypted` auth store fallback |

**App service**

| Variable                          | Required               | Purpose                                                                                               |
| --------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `WHATSAPP_WORKER_URL`             | yes (dedicated worker) | Internal worker URL, e.g. `http://worker:3100` (never public)                                         |
| `ENABLE_EMBEDDED_WHATSAPP_WORKER` | no (default `false`)   | Embedded single-process fallback; **single replica only**, mutually exclusive with the worker service |

**Worker service**

| Variable                             | Default                        | Purpose                                                                                                                                                        |
| ------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WHATSAPP_APP_URL`                   | — (required in dedicated mode) | Internal app URL for worker→app event callbacks, e.g. `http://app:3000`                                                                                        |
| `WHATSAPP_WORKER_PORT`               | `3100`                         | Internal listen port                                                                                                                                           |
| `WHATSAPP_WORKER_HOST`               | `127.0.0.1`                    | Bind address; the Compose worker service must set `0.0.0.0` so the app container can reach it on the internal network                                          |
| `SUPABASE_DB_URL`                    | —                              | Direct/pooler Postgres connection for the official Baileys Postgres auth store (`whatsapp_auth` schema). When set, the worker uses the `postgres` auth backend |
| `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` | —                              | Required instead of `SUPABASE_DB_URL` for the `supabase-encrypted` auth store fallback                                                                         |
| `WHATSAPP_AUTH_SCHEMA`               | `whatsapp_auth`                | Schema used by the official Postgres auth store                                                                                                                |
| `WHATSAPP_SEND_RATE_PER_SEC`         | `1`                            | Per-account pacing: sustained messages per second                                                                                                              |
| `WHATSAPP_SEND_BURST`                | `3`                            | Per-account pacing: burst size                                                                                                                                 |
| `WHATSAPP_SESSION_LEASE_SECONDS`     | `90`                           | Single-socket lease TTL (heartbeat every third)                                                                                                                |
| `WHATSAPP_WORKER_ID`                 | hostname:pid:random            | Lease owner id (useful to pin in logs)                                                                                                                         |
| `WHATSAPP_WORKER_LOG_LEVEL`          | `info`                         | `info` / `debug` / `warn` / `error`                                                                                                                            |
| `WHATSAPP_COMMAND_POLL_MS`           | `2000`                         | Command table poll interval                                                                                                                                    |
| `WHATSAPP_QUEUE_POLL_MS`             | `1000`                         | Outbound queue poll interval                                                                                                                                   |
| `WHATSAPP_EVENT_MAX_ATTEMPTS`        | `5`                            | Worker→app event delivery retries                                                                                                                              |
| `WHATSAPP_MESSAGE_CACHE_TTL_HOURS`   | `168` (1–8760)                 | Persistent message-cache row TTL (`whatsapp_message_cache`)                                                                                                    |
| `WHATSAPP_MESSAGE_CACHE_MAX_ROWS`    | `2000` (10–100000)             | Per-account message-cache row cap (oldest rows pruned first)                                                                                                   |
| `WHATSAPP_MESSAGE_CACHE_MAX_BYTES`   | `26214400` (25 MiB)            | Per-account message-cache byte cap                                                                                                                             |
| `WHATSAPP_MESSAGE_CACHE_CLEANUP_MS`  | `300000` (10s–24h)             | Message-cache cleanup interval                                                                                                                                |
| `WHATSAPP_MEDIA_CONCURRENCY`         | `3` (1–4)                      | Bounded parallel inbound media downloads per worker                                                                                                            |
| `WHATSAPP_PENDING_REACTION_SWEEP_MS` | `60000` (5s–1h)                | Pending-reaction reconciliation/cleanup sweep interval                                                                                                         |

**Legacy (kept while any `cloud_api` account exists)**

`META_APP_SECRET`, `META_APP_ID`, `META_API_VERSION`,
`WHATSAPP_TEMPLATES_DRY_RUN` stay required/optional exactly as before
for Cloud API accounts. Do not remove them before Stage 5.

> Worker config is validated at boot: the worker refuses to start with a
> clear error if `WHATSAPP_WORKER_SECRET` is missing/short, if
> `WHATSAPP_APP_URL` is missing in dedicated mode, or if neither
> `SUPABASE_DB_URL` nor an encryption key is configured.

### 3.3 Docker Compose worker service

The worker is a second Compose service (`worker`) built from the same
repository's `worker` Dockerfile stage (entrypoint
`dist/worker/index.mjs`, built with `npm run worker:build`). It runs on
the same internal network as the app and **must not publish a host
port**:

- App → worker: `http://worker:3100` (`WHATSAPP_WORKER_URL`, set by
  Compose on the `app` service by default), authenticated with
  `Authorization: Bearer ${WHATSAPP_WORKER_SECRET}`.
- Worker → app: `http://app:3000/api/internal/whatsapp/events`
  (`WHATSAPP_APP_URL`, set by Compose on the `worker` service by
  default), authenticated with the same secret.
- Worker health: `GET http://worker:3100/health` (authenticated; returns
  `{ ok, workerId, authStore, embedded, sessions, sessionSummaries,
  queue, uptimeSeconds }`, where `sessions` is the in-memory session
  count, `sessionSummaries` lists per-account status/phone/push name/
  last disconnect code/error for sessions held by that worker, and
  `queue` is `{ queued, processing, failed, oldestQueuedAgeMs }` or
  `null` when the queue stats could not be read).
- Compose sets `WHATSAPP_WORKER_HOST=0.0.0.0` and
  `WHATSAPP_WORKER_PORT=3100` on the worker service, starts it after the
  app is healthy (`depends_on: service_healthy`) and checks its health
  with the Bearer secret.

The `worker` service is in the opt-in Compose profile `whatsapp-web`, so
a plain `docker compose --env-file .env.local up -d --build` starts only
the app — deployments that do not run the worker never crash-loop it when
the optional worker environment variables are unset. Start both services
explicitly from the repository root (or add `--profile whatsapp-web`):

```bash
docker compose --env-file .env.local up -d --build app worker
docker compose ps
docker compose logs --tail=100 worker
```

The worker container has no volumes: all session/auth state lives in
the database (`whatsapp_sessions`, `whatsapp_auth*` / `whatsapp_auth`
schema), so recreating the container does not lose a pairing.

For local (non-Docker) development: `npm run worker:build && npm run
worker:start` (or `npm run worker:dev`), with
`WHATSAPP_APP_URL=http://localhost:3000` and
`WHATSAPP_WORKER_HOST=127.0.0.1`. See [docker.md](docker.md) for the
full deployment notes.

**Single-owner rule.** Run **either** the dedicated `worker` service
**or** embedded mode (`ENABLE_EMBEDDED_WHATSAPP_WORKER=true` in a
single-replica app), never both for the same account. Two sockets on
one session trigger `440 connectionReplaced` and mark the session
`conflict`. The `whatsapp_sessions` lease (`lock_owner` / `locked_until`)
is a second guard, not a license to run duplicates.

### 3.4 Auth-state store

Two backends are supported; pick one per deployment (the worker chooses
at boot):

1. **Official Postgres auth store (primary, recommended).** Requires
   `SUPABASE_DB_URL` — a direct or pooler Postgres connection whose role
   can create/use tables in the `whatsapp_auth` schema. Migration 077
   creates the schema and a restricted `wacrm_worker` role (`NOLOGIN` by
   default — grant it a login/credentials or use a role with `USAGE,
CREATE` on `whatsapp_auth`). The schema is revoked from
   `PUBLIC`/`anon`/`authenticated` and is not exposed through PostgREST.
2. **Encrypted Supabase store (fallback).** Used automatically when
   `SUPABASE_DB_URL` is not set; requires `ENCRYPTION_KEY` (or
   `ENCRYPTION_KEYS`) and stores BufferJSON payloads encrypted in
   `whatsapp_auth_creds` / `whatsapp_auth_keys`. `npm run
secrets:reencrypt` rotates these along with other encrypted columns
   (see [encryption-key-rotation.md](encryption-key-rotation.md)).

The worker `/health` response reports the active backend
(`authStore: "postgres" | "supabase-encrypted"`). Record it in the
rollout log. Both backends are service-role/worker only — no client
grants.

### 3.5 Access and test devices

- An **admin or owner** account on the deployment (session actions are
  admin-only).
- For Stage 1: two phones — the phone that will hold the linked WhatsApp
  account, and a separate chat partner phone (used as `WACRM_SMOKE_TO`).
- For the API smoke test: an API key with `messages:send`,
  `messages:read` and `conversations:read` scopes.
- Access to app/worker logs and to the database (for harness DB checks
  and SQL runbook steps).

### 3.6 Backups before starting

Take a fresh database backup (and confirm storage backups for
`chat-media`) before Stage 0 and before each stage that flips accounts.
Auth state is inside the database — see §8 for what that means for
backup handling.

## 4. Pairing procedure

### 4.1 Enable the provider for the account

On the Cloud API removal branch, **Settings → WhatsApp** as an admin
shows the WhatsApp Web session panel directly (the provider selector is
gone). The stored provider is `whatsapp_config.provider = 'baileys'`;
the admin-only `PATCH /api/whatsapp/config` with
`{ "provider": "baileys" }` remains for API compatibility (it creates
the config row if needed and flips a lingering `cloud_api` row to
`baileys`). Pre-removal dual-provider steps that chose between
WhatsApp Web and Cloud API are historical only.

SQL fallback (service role only — `authenticated` cannot update
`provider`, per migrations 067/074/075):

```sql
-- switch an account to WhatsApp Web
update whatsapp_config
set provider = 'baileys'
where account_id = '<account-uuid>';

-- rollback path
update whatsapp_config
set provider = 'cloud_api'
where account_id = '<account-uuid>';
```

Keep the account's Meta credentials (`phone_number_id`, encrypted
`access_token`, webhook) in place while the account is on `baileys` —
they are the rollback path.

### 4.2 Connect and scan the QR

1. As an admin, open **Settings → WhatsApp** for the account, then click
   **Connect WhatsApp** in the **WhatsApp Web session** panel (this
   queues a `connect` command; the worker starts pairing).
2. A QR code appears with a 60-second expiry countdown and refreshes
   while pairing. The worker keeps the QR in memory only; it is never
   logged or persisted.
3. On the phone that will hold the session: **WhatsApp → Settings →
   Linked devices → Link a device**, then scan the QR.
4. The session moves `pairing → connecting → connected`; the panel
   shows the linked phone number and push name.

Notes:

- If the QR expires, wait for the automatic refresh or click **Refresh QR
  code** / **Connect WhatsApp** again. Never share a QR screenshot —
  scanning it links a device to the account.
- A phone can link up to 4 devices; the worker counts as one.
- If the phone requires a passkey or reports a login failure, the panel
  shows the reason — resolve on the phone and connect again.
- Do not run a second worker/embedded instance for the same account
  (see §3.3).

### 4.3 Confirm the session

```bash
# inside the app container when using Docker Compose (worker port is internal)
docker compose exec app node scripts/verify-whatsapp-web.mjs --app-url http://localhost:3000
```

Expect `accounts.sessions` to report the account as `baileys: connected`
and `worker.health` to report the worker's `authStore` and active
session count. The session row is in `whatsapp_sessions`:

```sql
select account_id, status, phone_e164, push_name, last_connected_at,
       last_disconnect_code, last_error, reconnect_attempts,
       lock_owner, locked_until
from whatsapp_sessions
where account_id = '<account-uuid>';
```

### 4.4 First message

Send a text from the dashboard composer to the chat partner phone, then
reply from the partner phone. Confirm the outbound row goes
`sending → sent → delivered/read` and the inbound reply appears in the
inbox. Then run the guarded API smoke test (see
[verification doc](whatsapp-web-baileys-verification.md)):

```bash
WACRM_API_KEY=... WACRM_SMOKE_TO=+14155550123 \
  npm run verify:whatsapp-web -- --smoke --wait-receipt 60 --wait-reply 90
```

### 4.5 Disconnect vs Log out vs Restart

| Action               | What it does                                             | Auth state | Use when                                                                         |
| -------------------- | -------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------- |
| **Disconnect**       | Closes the socket, keeps credentials                     | Kept       | Temporary pause, maintenance, moving the account to another worker/embedded mode |
| **Restart**          | Closes and reopens the socket with existing credentials  | Kept       | Stuck reconnect, after config change; no QR needed                               |
| **Log out / unlink** | Calls WhatsApp logout and clears the account's auth rows | Cleared    | Retiring the number, phone lost, or `logged_out` recovery; requires a new QR     |

All three are admin-only and go through the session API
(`/api/whatsapp/session/*`). Each action is stored as a durable row in
`whatsapp_session_commands` and executed by the worker at most once; if
the worker is unreachable the API answers `202 { queued: true }` and the
row stays `pending` until the worker's poller picks it up. **Connect**
reconnects with the stored credentials without a QR if the device is
still linked, and starts a new QR pairing otherwise.

### 4.6 Re-pairing after `logged_out` / `401`

When the phone unlinks the device or credentials become invalid:

1. The session stops reconnecting and moves to `logged_out`; auth rows
   are cleared.
2. Open **Settings → WhatsApp**, click **Connect WhatsApp**, scan the
   new QR.
3. If the session is stuck, use **Restart**; if it still fails, check
   worker logs for `401`/`411` and see §9.

## 5. Soak-test checklist

Run on the Stage 1 test number first; repeat the relevant items for
pilot accounts. Record date/time, operator, account, result and evidence
(message id, screenshot, log line) for every row. "Auto" items can be
covered by the harness, CI tests or SQL queries; "Manual" items need a
real phone.

| ID  | Check                                | How                                                                                                                                                                                                         | Auto / Manual                                   |
| --- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| S1  | App health, worker health, DB schema | Harness `verify:whatsapp-web` (in Compose: `docker compose exec app node scripts/verify-whatsapp-web.mjs --app-url http://localhost:3000`)                                                                  | Auto                                            |
| S2  | Outbound text — dashboard composer   | Send text; row `sending → sent`; arrives on partner phone                                                                                                                                                   | Manual                                          |
| S3  | Outbound text — API v1               | `--smoke` run (`POST /api/v1/messages`), response `message_id`, `whatsapp_message_id`, conversation id                                                                                                      | Auto (harness)                                  |
| S4  | Inbound text                         | Partner replies; contact/conversation/message/unread/preview update; Realtime UI updates; no duplicate on retry                                                                                             | Manual                                          |
| S5  | Idempotent inbound                   | Worker retries event delivery (restart app during a burst or check pipeline tests); no duplicate messages                                                                                                   | Auto (tests) + Manual                           |
| S6  | `fromMe` echo                        | Message sent from the linked phone itself does not create a duplicate outbound row                                                                                                                          | Manual                                          |
| S7  | Outbound media                       | Image, video, audio/voice note (PTT), document with filename + caption; size caps enforced; visible in WhatsApp and CRM history                                                                             | Manual                                          |
| S8  | Inbound media                        | Image, video, audio, document, sticker download at ingest; stored in `chat-media`; renders via `/api/media/...` after app + worker restart; oversize/failed download shows placeholder/reason               | Manual + SQL                                    |
| S9  | Receipts                             | `sent → delivered → read` updates for messages and broadcast recipients; out-of-order receipts never downgrade                                                                                              | Manual + SQL                                    |
| S10 | Reactions                            | Add/remove reaction from UI; inbound reaction adds/removes in CRM; target resolves after reload; inbound reaction that arrives before its target reconciles once the target message lands (S38)            | Manual + Auto (tests)                           |
| S11 | Replies / quotes                     | Reply to inbound and outbound message renders a quote in WhatsApp; inbound quotes show reply context in CRM                                                                                                 | Manual                                          |
| S12 | Interactive messages                 | Buttons (≤3) and lists (≤10 rows) send natively or fall back to numbered text; inbound button/list/numeric replies populate `interactive_payload` and resume flows/automations; validation limits unchanged | Manual                                          |
| S13 | Local templates                      | Create/edit/delete a local template (text + media header, variables, footer, quick-reply/URL/phone buttons); send from picker, broadcast, automation, flow, API v1 and MCP; variables substitute            | Manual + Auto (tests)                           |
| S14 | Worker restart                       | `docker compose restart worker` (or `stop`/`start`): session reconnects automatically, no re-scan; queued sends drain                                                                                       | Manual                                          |
| S15 | App restart                          | `docker compose restart app`: session stays connected; worker→app event delivery resumes without loss                                                                                                       | Manual                                          |
| S16 | Full deploy / recreate               | `docker compose up -d --build` (recreate both): session reconnects without re-scan; no duplicate sends                                                                                                      | Manual                                          |
| S17 | Phone unlink (`401 loggedOut`)       | Unlink the linked device on the phone: session becomes `logged_out`, auth state cleared, no reconnect loop, UI prompts a new QR; re-pair works                                                              | Manual                                          |
| S18 | Duplicate socket (`440 conflict`)    | Start a second worker/embedded instance for the same account: one stops with `conflict`; no message loss; single-owner restored                                                                             | Manual                                          |
| S19 | Banned/forbidden (`403`)             | Sandbox/blocked number: session stops reconnecting, shows `banned` with guidance; alert fires                                                                                                               | Manual (if sandbox)                             |
| S20 | Restart required (`515`)             | Observed during pairing/init: socket restarts once with backoff and connects                                                                                                                                | Manual / logs                                   |
| S21 | Broadcast pacing                     | Create a broadcast to a small test list; recipients send via worker queue at configured rate; statuses/counts/retry/resume (incl. force-resume) work; queue pauses on disconnect; browser does not drive batches; cancellation works (S40) | Manual + SQL                                    |
| S22 | Automations & flows                  | Inbound trigger → `send_message`/`send_buttons`/`send_list`/`send_template`; `wait_for_reply` resumes; `collect_input`; cron drains waits; loop guard intact                                                | Manual                                          |
| S23 | AI auto-reply                        | Enable auto-reply on a test conversation; typing indicator + reply; max per conversation; handoff; opt-out respected; no duplicate replies                                                                  | Manual                                          |
| S24 | Identity (PN/LID)                    | Phone-only contact, legacy BSUID/username contact, LID-based inbound resolves/dedupes; send to existing conversation works; duplicate contacts merge without losing conversations/messages/CRM/deals/automations (S37) | Manual + Auto (tests)                           |
| S25 | Public API v1                        | `/me`, contacts CRUD, conversations list/get/messages, send (text/media/template/interactive), broadcasts create/get, webhooks CRUD; error shapes; rate limit headers                                       | Auto (tests) + Manual smoke                     |
| S26 | Outbound webhooks                    | `message.received`, `message.status_updated`, `conversation.created` delivered with signature for Baileys events                                                                                            | Manual + Auto (tests)                           |
| S27 | MCP                                  | `send_message` (text/template/media), read tools, `send_broadcast` against the Baileys-backed account                                                                                                       | Manual                                          |
| S28 | Dashboard & notifications            | Setup checklist, health chip shows Baileys session state, failed-messages dialog, unread counts, browser notifications, Realtime                                                                            | Manual                                          |
| S29 | Security                             | Session/auth/queue/event tables invisible to anon/authenticated; secrets hidden; internal endpoints reject unauthenticated calls; legacy Meta routes guarded for Baileys accounts (S42); QR never in logs; admin-only session actions | Auto (CI SQL + route tests + harness `app.guards`) + Manual spot-check |
| S30 | 24h guardrail                        | Free-form sends outside the window are rejected server-side (`403 window_expired`) via dashboard composer, API v1, flows and automations; templates still send; per-account (`enforce_24h_window`) and global (`WHATSAPP_ENFORCE_24H_WINDOW`) off switches work; UI timer/template gate behaves as before on a Baileys account | Auto (tests + harness `db.provider_columns`/`db.feature_schema`) + Manual |
| S31 | Embedded fallback                    | Single-replica app with `ENABLE_EMBEDDED_WHATSAPP_WORKER=true` pairs, sends and receives; startup logs the single-replica warning                                                                           | Manual                                          |
| S32 | Backup/restore drill                 | Restore auth state into a staging copy per §8 and confirm reconnect without re-pair                                                                                                                         | Manual (staging)                                |
| S33 | Rollback drill                       | Removal branch: Cloud API rollback is gone — roll back the previous build + data-migration rollback SQL before Step 5 (removal runbook §5); the historical `cloud_api` flip drill in §6 applies only pre-removal | Manual (removal runbook)                        |
| S34 | Removed Meta surface                 | Removal branch: deleted Meta routes return 404, legacy media proxy stays guarded until `095`, templates are local-only, and `cloud_api` rows fail closed with the migration hint                                                                 | Auto (tests + harness `app.guards`) + Manual    |
| S35 | Durable inbound events               | Worker → app events persist in the database outbox; stop the app during an inbound burst and restart it: events replay in order, no duplicates, no loss; a poison event is dead-lettered without blocking valid events; retention/cleanup runs | Auto (tests + harness `db.feature_schema`/`db.recovery`) + Manual |
| S36 | Persistent message keys across restart | After a worker restart, reactions, quotes and retries for messages sent/received before the restart still resolve (persisted message key/proto store); rows are protected/encrypted; retention/cleanup runs | Auto (tests + harness `db.feature_schema`) + Manual |
| S37 | Contact identity mapping             | Phone/JID/LID/BSUID lifecycle: inbound LID/phone identity resolves to one contact; legacy Cloud API contacts link to Baileys; duplicate contacts merge without data loss (conversations, messages, CRM, deals, automations preserved); account-scoped | Auto (tests + harness `db.feature_schema`) + Manual |
| S38 | Reaction reconciliation              | An inbound reaction that arrives before its target message is stored pending and applied when the target arrives (also across worker restart); duplicates deduped; expired pending reactions cleaned up | Auto (tests + harness `db.recovery`) + Manual |
| S39 | Bounded parallel media               | A burst of inbound media downloads runs with bounded concurrency (`WHATSAPP_MEDIA_CONCURRENCY`, 1–4), retries transient failures with a per-attempt timeout, preserves original message order, and records failed/oversized media without aborting the batch | Auto (tests + env template) + Manual |
| S40 | Broadcast cancellation               | Cancel an active/queued broadcast from the UI and API v1: pending recipients and queued/in-flight queue rows become `cancelled`, the worker stops sending, the broadcast is terminal (`cancelled`), resume is rejected, repeat cancel is idempotent, sent history is preserved, counts/analytics update | Auto (tests + harness `db.feature_schema`/`db.recovery`) + Manual |
| S41 | Server-side 24h guardrail            | Covered by S30: free-form sends outside the window fail server-side (`window_expired`) on every send path; templates exempt; guardrail off switches behave | Auto (tests) + Manual |
| S42 | Legacy Meta route guards             | Removal branch: `verify-registration`, Meta webhook and template webhook routes are deleted (404); `GET /api/whatsapp/media/<id>` returns 404 without a Meta token and `410 legacy_media_unsupported` on decrypt failure; harness `app.guards` covers 6 probes on removal (5 on schema-drop, where the media route is deleted) | Auto (tests + harness `app.guards`) + Manual |
| S43 | Provider-aware health & settings     | Health chip reports Baileys session state (not Meta phone health); `GET /api/whatsapp/health` and `/api/whatsapp/provider` are auth-guarded and return session/provider/guardrail data; Settings shows the WhatsApp Web session panel + guardrail toggle (local templates only; legacy `cloud_api` rows show the removal alert) | Auto (route tests + harness `app.guards`) + Manual UI |
| S44 | Recovery after ungraceful stop       | Kill the worker (SIGKILL) and restart: reconcile resumes the session after the lease expires without manual action; a stale processing session command is reclaimed; an expired outbound-queue lease is reclaimed/renewed/deferred; durable inbound events replay; harness `db.recovery` reports no stale backlog | Auto (DB drills + tests + harness `db.recovery`) + Manual |
| S45 | Worker diagnostics contract          | Worker `GET /health` reports `{ ok, workerId, authStore, embedded, sessions, sessionSummaries, queue, uptimeSeconds }`; `sessionSummaries` lists per-account status/phone/push name/last disconnect code/error (no secrets) and `queue` reports queued/processing/failed/oldest queued age or `null`; harness `worker.health` renders them and the 401/secret-mismatch path is checked | Auto (worker tests + harness `worker.health`) |

**Soak durations**

- **Stage 1 test number:** ≥ 72 hours, including at least one idle day
  followed by successful send/receive, ≥ 2 worker restarts, ≥ 1 app
  restart, ≥ 1 full redeploy, and 2 rollback drills.
- **Stage 2 pilots:** ≥ 14 days each.
- **Stability window before Meta sunset:** 30–60 days after the last
  account is migrated (§10).

### 5.1 Local verification status (Phase 10 + Phase 19)

Every row was executed as far as this VPS allows without a Docker daemon
or a real WhatsApp number. Full evidence, local findings and the exact
remaining blockers are in
[whatsapp-web-baileys-verification.md § Local verification status (Phase 19)](whatsapp-web-baileys-verification.md#local-verification-status-phase-19)
(and the Phase 10 section for the earlier run).

| ID  | Status                     | Local evidence / live blocker (short)                                                                                                                                                               |
| --- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | Verified locally           | Standalone app `/api/health` 200, real worker `/health` 200/401, local PG 001–089 plus 092–094 on removal (all 90; 91 including 095 on schema-drop), harness read-only checks (app/worker/guards/schema/recovery) pass.                     |
| S2  | Blocked-live               | Needs a paired WhatsApp session and a real recipient.                                                                                                                                               |
| S3  | Partially verified locally | Harness `--smoke` against a simulated API v1 app + local PG + real worker passed send/receipt/receive/persistence.                                                                                  |
| S4  | Blocked-live               | Worker→app event delivery verified with a status event; real inbound needs the phone.                                                                                                               |
| S5  | Partially verified locally | Pipeline idempotency + event sink retry verified; live burst requires the deployed stack.                                                                                                           |
| S6  | Blocked-live               | `fromMe` handling unit-tested; real echo needs the linked phone.                                                                                                                                    |
| S7  | Blocked-live               | Media/SSRF tests pass; real send needs a paired session.                                                                                                                                            |
| S8  | Blocked-live               | Media download/storage unit-tested; live WhatsApp download needs a paired session.                                                                                                                  |
| S9  | Partially verified locally | Status pipeline + harness receipt wait exercised; real receipts need the recipient phone.                                                                                                           |
| S10 | Blocked-live               | Reaction tests pass; live round-trip needed.                                                                                                                                                        |
| S11 | Blocked-live               | Quote/message-key tests pass; live quote rendering needed.                                                                                                                                          |
| S12 | Blocked-live               | Interactive tests pass; live native/fallback delivery needed.                                                                                                                                       |
| S13 | Partially verified locally | Migration 079 + render/CRUD tests; live template sends needed.                                                                                                                                      |
| S14 | Partially verified locally | Worker SIGTERM graceful stop + lease release verified; **finding:** stale lease after a crash makes `resumeAll` skip the session with no retry until manual Restart/Connect. Live reconnect needed. |
| S15 | Partially verified locally | App restart + events route verified; embedded mode has no SIGTERM stop hook (finding). Live session continuity needed.                                                                              |
| S16 | Blocked-live               | No Docker daemon; image recipes + healthchecks step-simulated; worker is in the `whatsapp-web` profile.                                                                                             |
| S17 | Blocked-live               | Disconnect matrix unit-tested; real unlink needs a paired session.                                                                                                                                  |
| S18 | Partially verified locally | DB lease semantics + stale-lease rejection verified; real `440` needs two live sockets.                                                                                                             |
| S19 | Blocked-live               | Unit tests only; needs a sandbox/blocked number.                                                                                                                                                    |
| S20 | Blocked-live               | Unit tests only; needs live pairing.                                                                                                                                                                |
| S21 | Partially verified locally | Queue schema/RPCs + queue tests; live pacing/delivery needed.                                                                                                                                       |
| S22 | Partially verified locally | Automation/flow tests + migration replay; live inbound trigger needed.                                                                                                                              |
| S23 | Blocked-live               | Unit tests only; needs live inbound.                                                                                                                                                                |
| S24 | Partially verified locally | Migration 081 + identity tests; real LID inbound needed.                                                                                                                                            |
| S25 | Partially verified locally | Harness smoke against simulated API v1 app + local PG; real instance/API key needed.                                                                                                                |
| S26 | Partially verified locally | Webhook tests; live delivery needs the deployed stack.                                                                                                                                              |
| S27 | Partially verified locally | `mcp-server` typecheck + API tests in CI; live Baileys-backed account needed.                                                                                                                       |
| S28 | Blocked-live               | Build/typecheck/health verified; UI/Realtime/browser needs a deployed instance.                                                                                                                     |
| S29 | Partially verified locally | All 7 CI SQL suites pass on local replay; internal auth/401/413 verified; authenticated cannot update provider; no secrets in logs. Live spot-check pending.                                        |
| S30 | Partially verified locally | Migration 079 + guardrail + server-side enforcement tests; UI timer/template gate needs a browser + deployed instance.                                                                             |
| S31 | Partially verified locally | Real standalone app embedded run: warning logged, `embedded: true`, 127.0.0.1-only bind, 401 without secret, failure modes handled, stale lease skipped. Pairing/send/receive blocked-live.         |
| S32 | Partially verified locally | DB-level dump/restore/clear-lease/claim drill passed; real credentials + staging reconnect blocked-live.                                                                                            |
| S33 | Partially verified locally | Removal branch: rollback verified via data-migration rollback SQL (restores exact pre-migration values) + previous-build rollback; live rollback drill blocked-live.                                   |
| S34 | Partially verified locally | Removal branch: deleted Meta routes, guarded legacy media proxy, local-only templates and fail-closed `cloud_api` rows covered by unit/route tests + harness `app.guards`; live spot-check blocked-live. |
| S35 | Partially verified locally | Phase 19: `whatsapp_inbound_events` schema/RPC probes (`db.feature_schema`) and recovery counts (`db.recovery`); local PG drill verified per-chat head ordering, lease exclusion, wrong-worker rejection, processed/dead-letter transitions, retry backoff, expired-lease reclaim and retention cleanup (2 old rows pruned); unit tests cover the worker outbox/durable sink and app events route. App-down event replay during a live burst needs the deployed stack. |
| S36 | Partially verified locally | Phase 19: `whatsapp_message_cache` table + `cleanup_whatsapp_message_cache` RPC probes, recovery counts (rows/expired/bytes); local PG drill verified expired-row pruning, row-cap and byte-cap eviction order; unit tests cover encrypted persistence/fallback; restart-time reaction/quote/retry resolution on a paired session needs the deployed stack. |
| S37 | Partially verified locally | Phase 19: `contact_identities` / `contact_lid_mappings` tables + `canonical_contact_identity` / `record_contact_lid_mapping` / `merge_contacts` RPC probes; local PG drill verified canonical forms, trigger-synced aliases, LID↔PN mapping upsert, and a no-loss merge (loser deleted, conversation/message kept, BSUID alias moved to survivor); unit tests cover inbound/worker auto-merge; live LID/phone inbound and merge UI checks need the deployed stack. |
| S38 | Partially verified locally | Phase 19: `whatsapp_pending_reactions` table probe + recovery counts (active/expired, expired → warning); local PG drill verified the target/message/contact upsert dedupe and expiry query; unit tests cover park/reconcile inline and sweep; live out-of-order reaction round-trip needs a paired session. |
| S39 | Partially verified locally | Phase 19: bounded-parallel-media unit tests (`worker/concurrency.test.ts`, `worker/media.test.ts`, `worker/session.test.ts`) + `WHATSAPP_MEDIA_CONCURRENCY` documented in `.env.example` and validated at boot; live media burst needs a paired session. |
| S40 | Partially verified locally | Phase 19: `cancel_broadcast` RPC + `cancelled` constraints in `db.feature_schema`; local PG drill verified cancel result counts, broadcast/recipient/queue row states, sent-row preservation, idempotent repeat cancel, cross-account `not_found`, sent-broadcast `not_cancellable`; route/worker/UI tests cover the cancel path; live cancellation during a paced broadcast needs a paired session. |
| S41 | Partially verified locally | Covered by S30: server-side guardrail tests + harness schema/guard checks; live UI timer/gate needs a browser + deployed instance. |
| S42 | Partially verified locally | Phase 19/WACR-24: harness `app.guards` (6/6 on removal, 5/5 on schema-drop against the real standalone app) + route/guard unit tests; live Baileys-account spot-check needs the deployed stack. |
| S43 | Partially verified locally | Phase 19/WACR-24: harness `app.guards` confirms auth guards; route tests cover provider-aware health/provider view and the legacy `cloud_api` removal alert; live UI health chip/settings needs a browser + deployed instance. |
| S44 | Partially verified locally | Phase 19/WACR-24: local PG drills cover session leases (8/8), command lease/retry (084), queue claim/renew/defer/complete (084), durable inbound event lease reclaim/retry/dead-letter/cleanup (088), message cache cleanup (088), broadcast cancellation (085), contact merge (086), queue kinds/same-account links (087), provider default flip (094) and data-migration rollback; real SIGKILL/reconnect needs a paired session. |
| S45 | Partially verified locally | Phase 19: real worker `/health` verified locally against the worker bundle (Bearer secret, 401 without/wrong secret, `worker started` log without secrets, SIGTERM exit 0) and rendered by the harness (`sessions`/`sessionSummaries`/`queue`); live worker diagnostics need the deployed worker. |

## 6. Rollback drill

> **Removal branch:** the Meta adapter, webhook route and credentials
> are deleted, so the flip-to-`cloud_api` rollback below is historical
> (pre-removal only). On the removal branch roll back the app/worker to
> the previous build and use the data-migration rollback SQL before
> Step 5; see the
> [removal runbook §5](./whatsapp-web-baileys-cloud-api-removal.md#step-5--rollback).

Pre-removal rollback was a configuration change, not a code deploy: the
Meta adapter, webhook route and credentials were retained while any
account could still use `cloud_api`.

### 6.1 Procedure

1. **Flip the provider back to `cloud_api`.** Preferred: Settings →
   WhatsApp → provider selector → **Cloud API (Meta)**, or the
   admin-only `PATCH /api/whatsapp/config` with
   `{ "provider": "cloud_api" }`. This requires the account's stored
   Meta credentials and best-effort disconnects the worker session (if
   the worker is down it marks the session row `disconnected`).
   Service-role SQL fallback (when the UI/API is unavailable — then do
   step 2 explicitly):

   ```sql
   update whatsapp_config
   set provider = 'cloud_api'
   where account_id = '<account-uuid>';
   ```

2. **Stop/ignore the Baileys session** for that account so it does not
   stay connected as a stray socket (skip when the UI/PATCH switch
   already disconnected it): in Settings → WhatsApp click **Disconnect**
   (keeps credentials for a later retry) or **Log out** (clears
   credentials — only if you do not plan to re-enable Baileys without a
   new QR). If the worker is unreachable, stop the worker service or
   remove its lease once it is down:

   ```sql
   -- only when the worker is stopped: release a stale single-socket lease
   update whatsapp_sessions
   set lock_owner = null, locked_until = null
   where account_id = '<account-uuid>';
   ```

3. **Restart the worker if needed** (`docker compose restart worker`)
   so it drops any in-memory socket and re-reads state. If you use the
   embedded fallback, restart the app instead.
4. **Confirm the Meta path is intact:** the account's Meta credentials
   and webhook are still configured and valid. Inbound messages now
   arrive via `/api/whatsapp/webhook` (HMAC), and sends go through the
   Meta adapter.
5. **Verify:** run the harness in Compose
   (`docker compose exec app node scripts/verify-whatsapp-web.mjs --app-url http://localhost:3000`)
   — `accounts.sessions` should show the account on `cloud_api`; send
   and receive a test message through the dashboard and API v1. Check
   that no new rows are written with `messages.provider = 'baileys'`
   for the account after the flip.

### 6.2 Drill steps (run on the test number)

| Step | Action                                                               | Expected                                 | Record         |
| ---- | -------------------------------------------------------------------- | ---------------------------------------- | -------------- |
| R1   | Note start time; send a Baileys message and confirm receipt          | Baseline works                           | message id     |
| R2   | Flip provider to `cloud_api`, disconnect the session, restart worker | < 5 minutes total                        | elapsed time   |
| R3   | Send + receive a message via Cloud API (dashboard + API v1)          | Works; `messages.provider = 'cloud_api'` | message ids    |
| R4   | Flip back to `baileys`; connect/restart session                      | Reconnects (or re-pair if logged out)    | status         |
| R5   | Send + receive again; run harness                                    | All checks pass                          | harness output |

Record the elapsed time of R2 in the rollout log. If rollback takes
longer than 5 minutes, find out why before Stage 2 (usually: Meta
credentials missing/expired, or the worker lease/socket not stopped).

**Local DB-level verification (Phase 10):** on local PostgreSQL 16 with
the full migration set, the SQL steps were exercised: `authenticated`
cannot update `whatsapp_config.provider` (permission denied),
`service_role` flips `baileys → cloud_api` while keeping
`phone_number_id` / encrypted `access_token` / `verify_token`, an invalid
provider is rejected by the CHECK constraint, the session row can be
marked `disconnected` with its lease cleared, and the provider flips
back to `baileys`. Steps R1/R3/R4/R5 that send or receive real messages
remain blocked-live.

### 6.3 What rollback does and does not do

- **Does:** route new outbound sends and inbound processing back to the
  Meta Cloud API for the account; keeps all history, contacts,
  conversations and message rows.
- **Does not:** migrate or re-import message history; delete the
  Baileys auth state (unless you log out); fix an invalid Meta
  configuration (verify credentials and webhook before flipping back);
  un-ban a number that WhatsApp blocked.

### 6.4 Rolling forward again

Flip the provider back to `baileys` and connect/restart the session. If
credentials were kept (Disconnect), the session reconnects without a QR;
after Log out, pair again with a new QR.

## 7. Monitoring and metrics

### 7.1 Signals

| Signal                 | Source                                                                            | Healthy                                                          | Alert when                                                                      |
| ---------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Session status         | `whatsapp_sessions.status`                                                        | `connected` (or idle `disconnected` for accounts not yet paired) | any account `banned`, `logged_out`, `conflict`, `error`; `reconnecting` > 5 min |
| Disconnect codes       | `whatsapp_sessions.last_disconnect_code`, worker logs                             | occasional `515` after pairing only                              | `401`/`403`/`411`/`440` repeated; `408/428/500/503` reconnect storm             |
| Reconnect attempts     | `whatsapp_sessions.reconnect_attempts`                                            | 0–2 after a transient blip                                       | > 5 within 15 min for one account                                               |
| Worker health          | `GET {WHATSAPP_WORKER_URL}/health`                                                | `ok: true`                                                       | non-200 or unreachable for 3 consecutive checks                                 |
| Outbound queue depth   | `whatsapp_outbound_queue`                                                         | 0 queued, processing transient                                   | queued > 50 or oldest queued > 5 min                                            |
| Failed sends           | `messages.status = 'failed'`, `error_code` / `error_title`                        | < 1% of outbound                                                 | > 5% over 15 min, or any `whatsapp_provider_unavailable` spike                  |
| Send latency           | `whatsapp_outbound_queue.sent_at - created_at` (broadcast) / message `created_at` | seconds                                                          | p95 > 60 s                                                                      |
| Receipts               | `messages.status` delivered/read                                                  | most sends reach delivered/read                                  | delivered rate drops sharply vs baseline                                        |
| Broadcast progress     | `broadcast_recipients` status counts                                              | progressing                                                      | stalled > 10 min with pending recipients                                        |
| Rate limits / timelock | worker logs, session diagnostics, failed sends with rate errors                   | none                                                             | reachout timelock / new-chat cap warnings                                       |
| Worker resources       | container metrics                                                                 | stable memory/CPU                                                | restarts, OOM, event-loop stalls                                                |
| DB connections         | Supabase dashboard                                                                | within pool limits                                               | auth-store pool errors (`SUPABASE_DB_URL`)                                      |
| Internal auth failures | worker logs / app logs                                                            | none                                                             | repeated 401 on `/internal/*` or `/api/internal/whatsapp/events`                |

### 7.2 Useful queries

```sql
-- Session overview (one row per configured account)
select c.account_id,
       c.provider,
       s.status,
       s.phone_e164,
       s.push_name,
       s.last_connected_at,
       s.last_disconnect_code,
       s.last_error,
       s.reconnect_attempts,
       s.lock_owner,
       s.locked_until
from whatsapp_config c
left join whatsapp_sessions s on s.account_id = c.account_id
order by c.account_id;

-- Sessions needing attention
select account_id, status, last_disconnect_code, last_error,
       reconnect_attempts, updated_at
from whatsapp_sessions
where status in ('logged_out', 'banned', 'conflict', 'error', 'reconnecting')
order by updated_at desc;

-- Outbound queue health
select account_id, status, count(*) as rows,
       min(created_at) as oldest_created_at,
       max(attempts) as max_attempts
from whatsapp_outbound_queue
group by account_id, status
order by account_id, status;

-- Stuck / failing queue rows
select id, account_id, kind, status, attempts, max_attempts,
       next_attempt_at, error, created_at
from whatsapp_outbound_queue
where status in ('queued', 'processing')
  and (next_attempt_at < now() - interval '5 minutes'
       or (lease_until is not null and lease_until < now()))
order by created_at
limit 50;

-- Failed sends in the last 24h, grouped by error
select provider, error_code, error_title, count(*) as failures
from messages
where status = 'failed'
  and created_at > now() - interval '24 hours'
group by provider, error_code, error_title
order by failures desc;

-- Provider split of recent outbound messages
select provider, status, count(*) as messages
from messages
where sender_type <> 'customer'
  and created_at > now() - interval '24 hours'
group by provider, status
order by provider, status;

-- Pending session commands (should drain within seconds)
select id, account_id, type, status, error, created_at, processed_at
from whatsapp_session_commands
where status in ('pending', 'processing', 'failed')
order by created_at desc
limit 50;

-- Durable inbound event outbox: backlog, retries and dead letters
select account_id, status, count(*) as rows,
       min(created_at) as oldest_created_at,
       max(attempts) as max_attempts
from whatsapp_inbound_events
where status in ('pending', 'processing', 'dead_letter')
group by account_id, status
order by account_id, status;

-- Dead-lettered inbound events needing operator follow-up
select id, account_id, event_type, chat_key, attempts, last_error,
       processed_at
from whatsapp_inbound_events
where status = 'dead_letter'
order by processed_at desc
limit 50;

-- Persistent message cache and pending reactions
select account_id, count(*) as rows,
       count(*) filter (where expires_at < now()) as expired,
       coalesce(sum(payload_bytes), 0) as bytes
from whatsapp_message_cache
group by account_id
order by account_id;

select account_id, count(*) as pending,
       count(*) filter (where expires_at < now()) as expired,
       min(created_at) as oldest_created_at
from whatsapp_pending_reactions
group by account_id
order by account_id;

-- Contact identity aliases and learned LID mappings
select kind, count(*) as aliases from contact_identities group by kind;
select account_id, count(*) as mappings from contact_lid_mappings group by account_id;
```

### 7.3 Logs

Worker logs are structured JSON lines with a redaction layer — QR
strings, auth credentials, keys, tokens and secrets must never appear.
Useful events to watch: startup/config, session state transitions,
disconnect codes, reconnect attempts, command handling, queue
claim/retry/fail, event delivery retries, auth-store errors. Set
`WHATSAPP_WORKER_LOG_LEVEL=debug` temporarily for diagnosis (never leave
debug on in production).

### 7.4 Suggested alerts

- Any account in `banned`, `conflict`, or `error`.
- `logged_out` on a production account (needs re-pairing).
- Worker `/health` failing or container restarting repeatedly.
- Outbound queue: `queued > 50` or oldest queued older than 5 minutes.
- Failed send rate > 5% over 15 minutes.
- Reconnect attempts > 5 per account in 15 minutes.
- Internal endpoint 401/403 spike (secret mismatch or misconfigured proxy).
- Database/auth-store connection errors in worker logs.

## 8. Backup and restore of auth state

### 8.1 What is stored where

| Store                           | Location                                                                                                      | Contents                                                 | Backup                                                                                       | Encryption                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `postgres` auth store           | `whatsapp_auth` schema (tables created by Baileys `openPostgresAuthStore`, e.g. whatsmeow-style account/keys) | `creds`, Signal keys, LID mappings, app-state keys       | Database backup / PITR; `pg_dump -n whatsapp_auth`                                           | At rest in the database; schema not exposed via PostgREST; access restricted to `wacrm_worker` / service role |
| `supabase-encrypted` auth store | `public.whatsapp_auth_creds`, `public.whatsapp_auth_keys`                                                     | Encrypted BufferJSON creds + keys                        | Database backup / PITR; `pg_dump -t public.whatsapp_auth_creds -t public.whatsapp_auth_keys` | AES-256-GCM with `ENCRYPTION_KEY` / `ENCRYPTION_KEYS`                                                         |
| Session state                   | `public.whatsapp_sessions`                                                                                    | Status, identity, lease, diagnostics (no QR, no secrets) | Database backup                                                                              | Not secret, still service-role only                                                                           |
| Inbound/outbound media          | `chat-media` storage bucket                                                                                   | Attachments                                              | Supabase storage backups                                                                     | Private bucket                                                                                                |

### 8.2 Backup procedure

- Keep Supabase automated backups / PITR enabled; confirm the restore
  point before each stage.
- On-demand copy before a risky change (run from a host with `pg_dump`
  and a read-only/service connection; store encrypted, access
  restricted):

  ```bash
  # postgres auth store
  pg_dump "$SUPABASE_DB_URL" --schema=whatsapp_auth --format=custom \
    --file=whatsapp-auth-$(date -u +%Y%m%dT%H%M%SZ).dump

  # encrypted fallback store + session state
  pg_dump "$SUPABASE_DB_URL" \
    --table=public.whatsapp_auth_creds \
    --table=public.whatsapp_auth_keys \
    --table=public.whatsapp_sessions \
    --format=custom --file=whatsapp-auth-fallback-$(date -u +%Y%m%dT%H%M%SZ).dump
  ```

- For the encrypted store, also keep the matching `ENCRYPTION_KEY` /
  `ENCRYPTION_KEYS` in your secret manager — a backup without the key
  cannot be decrypted.

### 8.3 Restore procedure

Use this for disaster recovery or for the S32 staging drill — not as a
routine rollback (use §6 for provider rollback).

1. **Stop the worker** (or the app if embedded) so no socket writes auth
   state while you restore.
2. Restore the database backup (PITR or dump restore into the target
   database). For the `postgres` store, ensure the `whatsapp_auth`
   schema and its tables are owned/accessible by the worker role.
3. **Clear stale leases** so the restarted worker can claim sessions:

   ```sql
   update whatsapp_sessions
   set lock_owner = null, locked_until = null
   where lock_owner is not null;
   ```

4. Start the worker. Sessions whose credentials were restored should
   reconnect without a QR. Verify with the harness (`accounts.sessions`,
   `worker.health`).
5. If a session lands in `logged_out` (`401`), the restored credentials
   were revoked or too old — re-pair with a new QR (§4.2). Never try to
   restore the same credentials repeatedly.

**Local DB-level drill (Phase 10):** `pg_dump --schema=whatsapp_auth
--format=custom`, the fallback-table dump
(`whatsapp_auth_creds`/`whatsapp_auth_keys`/`whatsapp_sessions`) and a
full dump all completed; the full dump restored into a fresh database
with the `whatsapp_auth` schema (18 tables created by the Baileys store
at runtime) and session rows intact; after clearing leases the restored
`claim_whatsapp_session` returned true; the schema-only dump restored
into a separate database with the account/device rows intact. The
staging reconnect-without-re-pair step (S32) still requires a real
paired session.

### 8.4 Security rules for auth state

- **Treat backups as credentials.** Auth state lets whoever holds it
  impersonate the WhatsApp session. Encrypt backups at rest, restrict
  access, and delete old copies after the retention window.
- **Restoring old auth can revive a revoked session** — log out (which
  clears auth rows) before retiring a number or handing a phone to
  someone else, and do not restore backups that predate a logout.
- **Never restore auth rows across accounts or numbers.** The
  account id is the identity boundary.
- **Key rotation (encrypted store):** follow
  [encryption-key-rotation.md](encryption-key-rotation.md). Rotating
  `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` without re-encrypting first makes
  the stored auth state unreadable (sessions need a new QR).
- **Storage quota:** inbound media is persisted for Baileys accounts
  (mandatory). Monitor the `chat-media` bucket; attachments over the
  16 MB bucket cap are stored as placeholders with a reason.

## 9. Incident playbook

Use the harness first (`npm run verify:whatsapp-web --json`) and the
queries in §7.2 to classify. When in doubt, roll back the affected
account to `cloud_api` (§6) — it is fast and non-destructive.

### 9.1 Worker down / crashloop

- **Detect:** `worker.health` unreachable; container restarting; sends
  fail with `whatsapp_provider_unavailable` / `worker_unavailable`.
- **Act:** `docker compose logs --tail=200 worker` — look for config
  validation errors (missing `WHATSAPP_WORKER_SECRET`, `WHATSAPP_APP_URL`,
  neither `SUPABASE_DB_URL` nor encryption key), DB connection errors,
  or port conflicts. Fix env/DB and restart the worker.
- **Recovery:** worker resumes sessions in `connected`/`reconnecting`
  state automatically; queued outbound rows drain. Confirm with the
  harness.

### 9.2 App down / degraded

- **Detect:** `/api/health` 503 or unreachable; worker event delivery
  retries in logs.
- **Act:** check app logs and Supabase connectivity. The worker keeps
  sessions alive and buffers normalized events for retry
  (`WHATSAPP_EVENT_MAX_ATTEMPTS`); inbound DB writes happen when the app
  is back. Sends via API/UI fail until the app is up.
- **Recovery:** once the app is healthy, verify event delivery drained
  and no duplicate messages appeared (idempotent inserts).

### 9.3 Session `logged_out` (`401`)

- **Detect:** `accounts.sessions` fails with `logged_out`; UI shows the
  phone unlinked the device.
- **Act:** this is terminal by design — do not restart in a loop. Open
  Settings → WhatsApp → **Connect WhatsApp** and scan a new QR (§4.2).
  Check whether the phone was reset/updated or another admin unlinked
  the device.
- **Recovery:** re-pair; confirm send/receive.

### 9.4 Session `banned` (`403 forbidden`)

- **Detect:** status `banned`, `last_disconnect_code = 403`; sends fail.
- **Act:** stop automation on the number immediately. Roll the account
  back to `cloud_api` if the Meta configuration is valid (§6), or pause
  the account. Review pacing settings and recent send patterns
  (bulk/identical messages, new-chat bursts). Do not reconnect in a
  loop.
- **Escalation:** notify Captain with timeline, send volume and
  disconnect logs.

### 9.5 Session `conflict` (`440 connectionReplaced`)

- **Detect:** status `conflict`; two sockets used the same session.
- **Act:** find the duplicate owner — usually embedded mode running
  alongside the worker service, or a second worker replica. Stop the
  extra process; check `whatsapp_sessions.lock_owner` / `locked_until`.
  Restart the surviving worker; use **Restart** (or **Connect**) to
  reopen the socket. If another physical device took over the session,
  re-pair from the intended phone.
- **Prevention:** one worker/embedded instance per account (§3.3).

### 9.6 Reconnect loop (`408` / `428` / `500` / `503` / `515`)

- **Detect:** status flapping `reconnecting ↔ connected`; high
  `reconnect_attempts`; log churn.
- **Act:** a single `515` right after pairing is normal (restart once).
  For loops: check worker network/DNS egress to WhatsApp, worker clock
  skew, proxy interference, and Baileys version. Pause the account
  (Disconnect) if the loop is hammering; consider rolling back to
  `cloud_api`.
- **Escalation:** if the loop persists across restarts, check Baileys
  release notes/advisories for protocol changes (see the upgrade cadence
  in [whatsapp-web-baileys.md](whatsapp-web-baileys.md)).

### 9.7 QR not appearing / expired / login failure

- **Detect:** `pairing` with no QR, or repeated expiry; `passkeyRequired`
  / `loginFailure` shown.
- **Act:** confirm the worker is running and reachable and that
  `WHATSAPP_WORKER_SECRET` matches (the app fetches status/QR from the
  worker over the authenticated internal API). Refresh/connect again.
  For passkey/login failures resolve on the phone first.
- **Check:** no QR string appears in logs (it must not).

### 9.8 Sends stuck / queue backlog

- **Detect:** `whatsapp_outbound_queue` queued rows growing or oldest
  queued > 5 min; UI shows messages stuck in `sending`.
- **Act:** check worker health, session status, pacing env
  (`WHATSAPP_SEND_RATE_PER_SEC`, `WHATSAPP_SEND_BURST`), and rate-limit
  errors in queue rows (`error`). If the session is disconnected, fix
  the session; queued rows resume. To stop a campaign, use Cancel
  broadcast on the detail page (`POST /api/whatsapp/broadcast/{id}/cancel`)
  — pending recipients and active queue rows are cancelled and the
  broadcast becomes terminal `cancelled`. To clear a stuck delivery pass
  without cancelling, use force-resume on the broadcast detail page
  (`/resume` with `force: true`).
- **Inspect:** `select id, status, attempts, error, next_attempt_at from
whatsapp_outbound_queue where status in ('queued','processing') order
by created_at limit 50;`

### 9.9 Sends fail (`whatsapp_provider_unavailable`, `worker_unavailable`)

- **Detect:** API/composer returns 503 with that code.
- **Act:** for `worker_unavailable` check `WHATSAPP_WORKER_URL` and
  worker health; for `whatsapp_provider_unavailable` check the worker
  is running the Baileys transport and the account is on `baileys` (or
  flip back to `cloud_api` to restore service immediately).

### 9.10 Inbound messages not arriving

- **Detect:** partner sends a message; nothing in the inbox.
- **Act:** check session status (`connected`?), worker logs for
  `messages.upsert`/event delivery retries, and whether
  `POST {WHATSAPP_APP_URL}/api/internal/whatsapp/events` returns 2xx
  (secret mismatch gives 401). Check the app's inbound pipeline logs and
  the `messages` table for the account. Confirm the account is not
  still on `cloud_api` (legacy rows fail closed — run
  `npm run migrate:cloud-api-data -- --apply` and re-pair via QR).
- **Recovery:** fix the hop that fails; worker retries buffered events
  up to `WHATSAPP_EVENT_MAX_ATTEMPTS`.

### 9.11 Media failures / storage full

- **Detect:** inbound media placeholder with reason; worker log media
  download/upload errors; storage quota alerts.
- **Act:** check `chat-media` quota and Supabase storage credentials;
  check the 16 MB bucket cap (oversize media is expected to be stored as
  a placeholder). Retry by re-sending the media if needed.
- **Note:** Baileys media keys are tied to the message; if the download
  failed at ingest, a later lazy download may not be possible.

### 9.12 Rate-limit / timelock warnings

- **Detect:** worker logs rate errors, reachout timelock or new-chat
  cap diagnostics; failed sends with rate error codes.
- **Act:** reduce `WHATSAPP_SEND_RATE_PER_SEC` / `WHATSAPP_SEND_BURST`,
  pause broadcasts, wait out the timelock. Review recent message volume
  and broadcast pacing.

### 9.13 Database / auth-store errors

- **Detect:** worker logs auth pool errors, `SUPABASE_DB_URL` connection
  failures, `whatsapp_auth` permission errors.
- **Act:** check database availability, connection limits, and that the
  connection role can use `whatsapp_auth` (migration 077 creates
  `wacrm_worker` as `NOLOGIN`; grant login/credentials or use a role
  with `USAGE, CREATE`). For the encrypted fallback, confirm
  `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` matches the data.
- **Recovery:** restart the worker; sessions reconnect from persisted
  auth state.

### 9.14 Duplicate sends

- **Detect:** contact receives the same message twice.
- **Act:** check whether the same account ran on two sockets (conflict),
  whether the browser broadcast path was used instead of the worker
  queue, and whether retries reused the same idempotency key. Preserve
  logs; roll back the account to `cloud_api` if duplicates continue.

### 9.15 Emergency rollback (any P1)

1. Flip the affected account(s) back to `cloud_api` (§6.1).
2. Disconnect/log out the Baileys session and restart the worker.
3. Verify Meta send/receive works; run the harness.
4. Notify Captain with the timeline and evidence; pause further
   migrations until resolved.

## 10. Meta sunset criteria and checklist

> **Gate:** retiring Meta-only code/docs/env requires **Captain
> approval** and a dedicated cleanup PR. Nothing in this section is
> executed by the rollout itself.

### 10.1 Criteria (all must be true)

1. **All active accounts migrated:** every `whatsapp_config` row with
   active usage has `provider = 'baileys'`; any remaining `cloud_api`
   rows are explicitly retired/inactive and documented.
2. **Every account passes the audit §8.1 checklist** (mapped in
   [whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md)):
   no open P1/P2 issues.
3. **Stability window:** 30–60 days since the last migration with:
   - zero unplanned rollbacks to `cloud_api` in the final 30 days;
   - no `banned` incidents attributable to the migration;
   - failed-send rate and reconnect rates within §7 thresholds;
   - no open P1, no open P2 older than one business day.
     Recommended: **60 days**; Captain may accept 30 days with documented
     evidence.
4. **Operational readiness verified:** backup/restore drill (§8) and
   rollback drill (§6) completed on the final deployment; monitoring
   and alerts active.
5. **Docs updated:** operator docs describe the Baileys-only world;
   changelog/migration notes preserved.
6. **Captain approval recorded** in the rollout log.

### 10.2 Retirement checklist (audit §6.3)

The removal wave is prepared on `feat/wacr-16-cloud-api-removal-prep`
(draft PR, **do not merge** until §10.1 is satisfied) with the
destructive schema drop on the separate
`feat/wacr-16-cloud-api-schema-drop` branch. Items covered by the
prepared removal branch:

- [x] Meta connection/registration helpers deleted (`waba-pairing.ts`,
      `registration-from-inbound.ts`, `app-binding.ts`, `verify-token.ts`,
      `meta-version.ts`, `meta-media-url.ts`, `template-header-handle.ts`,
      `template-webhook.ts`, `template-category-edit.ts`,
      `template-status-meta.ts`, `meta-phone-retry.ts`).
- [x] Meta webhook route + HMAC/body verification deleted
      (`src/app/api/whatsapp/webhook/*`, `webhook-signature.ts`,
      `webhook-body.ts`).
- [x] Meta template submit/sync/webhook behavior and Meta phone-health
      removed; templates are local-only and the health chip/route are
      session-based (`src/lib/health/whatsapp-health.ts`).
- [x] `src/lib/whatsapp/meta-api.ts`, `transport-meta.ts`, Meta error
      explain/media/mirror modules and Meta tests deleted; Meta env
      validation removed.
- [x] Legacy Meta media proxy kept **only** as a guarded read-only compat
      window (`src/lib/whatsapp/legacy-meta-media.ts` + media route;
      404 without a Meta token) and backfilled by
      `npm run migrate:legacy-media`; delete it in the schema-drop wave.
- [x] `whatsapp_config.provider` and `messages.provider` defaults flipped
      to `baileys` in migration `094_whatsapp_provider_default.sql`
      (existing rows converted by `npm run migrate:cloud-api-data`).
- [x] `META_APP_SECRET`, `META_APP_ID`, `META_API_VERSION`,
      `WHATSAPP_TEMPLATES_DRY_RUN` removed from `.env.example`, CI and
      vitest; `ENCRYPTION_KEY`/`ENCRYPTION_KEYS`, `SUPABASE_DB_URL` and
      worker vars kept.
- [x] Docs pass: `multi-waba.md` retired, troubleshooting is
      WhatsApp Web-only, `public-api.md` / `mcp.md` / README /
      `docker.md` / Baileys docs updated, CHANGELOG entry added,
      `docs/whatsapp-web-baileys-cloud-api-removal.md` runbook added.
- [x] Data-preservation scripts: `scripts/migrate-cloud-api-data.mjs`
      (templates convert/archive, provider flip, `flow_run_events`
      `provider_message_id` backfill, BSUID-only contact report, legacy
      media report) and `scripts/backfill-legacy-media.mts` (chat-media
      backfill within Meta retention) — dry-run first, idempotent,
      `--rollback-file`.

Prepared on the separate Step 5 schema-drop branch
(`feat/wacr-16-cloud-api-schema-drop`, migration
`091_whatsapp_cloud_api_schema_drop.sql`) — **do not apply or merge
until the removal gate is satisfied**:

- [x] Drop `whatsapp_config` Meta columns: `phone_number_id`, `waba_id`,
      `access_token`, `verify_token`, `app_secret_binding`,
      `registered_at`, `subscribed_apps_at`, `last_registration_error`,
      `connected_at`, `mirror_inbound_media`.
- [x] Drop `message_templates` Meta columns: `meta_template_id`,
      `quality_score`, `rejection_reason`, `submission_error`,
      `header_handle`, `sample_values`, `last_submitted_at`; drop the
      Meta status check; set `status` default `APPROVED`; drop
      `idx_message_templates_meta_template_id`.
- [x] Delete `legacy-meta-media.ts` + the media compat route; update
      `secret-rotation.ts`, `supabase/ci/{verify-schema,secret-columns-checks,tenant-write-checks}.sql`
      and `docs/encryption-key-rotation.md`.
- [ ] Optional: rename `pending_message_statuses.wamid` with a
      compatibility migration.

**What is kept (and why)**

- Provider/history columns: `whatsapp_config.provider` and
  `messages.provider` (historical values; drop only in a later,
  separately approved migration), `messages.whatsapp_message_key` for
  Baileys rows, `whatsapp_config.enforce_24h_window` (product
  guardrail), `whatsapp_config.status` (shared status flag used by the
  worker mirror, inbox banner and `dashboard_overview` RPC).
- Message identifiers: `messages.message_id` is the opaque provider id
  for both providers (`messages.whatsapp_message_id` does **not** exist);
  `broadcast_recipients.whatsapp_message_id` is the per-recipient
  provider id. Keep both.
- Other historical/dual-provider data: `messages.error_code` /
  `error_title` / `error_details` (also written by Baileys),
  `pending_message_statuses.wamid` (provider ids for both providers;
  rename only with a compatibility migration), `contacts.wa_user_id` /
  `wa_parent_user_id` / `wa_username` (legacy BSUID identity),
  `contacts.referral_source` / `referral_received_at` (Click-to-WhatsApp
  history), flow/automation JSON `meta_message_id` idempotency keys
  (dual-read or backfill before renaming), and `message_templates.source`
  (`meta` / `local`).
- Meta-only columns to drop only in the separate Step 5 migration after
  code removal: `whatsapp_config.{phone_number_id,waba_id,access_token,verify_token,app_secret_binding,registered_at,subscribed_apps_at,last_registration_error,connected_at,mirror_inbound_media}`;
  `message_templates.{meta_template_id,quality_score,rejection_reason,submission_error,header_handle,sample_values,last_submitted_at}`
  and its Meta status check/index.
- Local template contract (table/UI/API/MCP), server-side 24h guardrail
  (shared send paths + inbox UI), inbound media persistence, broadcast
  queue/pacing, API v1 and webhook contracts, auth-state
  encryption/rotation (`whatsapp_auth_creds` / `whatsapp_auth_keys`).
- Existing Meta legacy message rows and stored media pointers (read
  paths stay until data is migrated/expired — legacy media compat window
  documented in `docs/whatsapp-web-baileys-cloud-api-removal.md`).

### 10.3 Sunset PR process

1. Draft the cleanup PR against fork main; keep it separate from
   feature work.
2. Run the full CI (Lint, typecheck, test, build; Dependency audit;
   Migrations) and update `supabase/ci/*.sql` assertions if any
   Meta-only objects are removed.
3. Tag the last dual-provider release before merging (the final
   rollback point: restoring that release + keeping Meta credentials
   would be the only way back after the code is gone).
4. Captain reviews and approves the PR; merge only with that approval.
5. Update the rollout log and announce the sunset to operators.

## 11. Verification references

- **Harness:** `npm run verify:whatsapp-web` (read-only) and `--smoke`
  (guarded API v1 send/receive). Details, flags, env vars and sample
  output: [whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md).
- **Audit §8.1 mapping:** every "do not break" item mapped to automated
  vs manual verification in the same document.
- **CI:** lint, typecheck, tests, build, production dependency audit,
  clean-database migration replay + SQL checks run on every PR.

## 12. Phase 10 reconciliation status

The runbook and harness were reconciled against fork main after Phases
1–6 and the post-merge wiring landed (`bce53ab`), then exercised locally
in Phase 10 as far as the VPS allows (no Docker daemon, no real WhatsApp
number). Status of the earlier reconciliation items:

1. **Docker Compose / Dockerfile** — aligned and statically verified
   (`scripts/deploy-config.test.ts`, 6 test groups):
   `worker` target `worker`, `CMD node
dist/worker/index.mjs`, no published port, `WHATSAPP_WORKER_HOST=0.0.0.0`,
   `WHATSAPP_WORKER_PORT=3100`, `WHATSAPP_APP_URL=http://app:3000`, app
   `WHATSAPP_WORKER_URL=http://worker:3100`, `depends_on:
service_healthy`, Bearer-secret healthchecks, no volumes (state is
   in the database). The worker service is now in the opt-in Compose
   profile `whatsapp-web`: start it with `docker compose --env-file
.env.local up -d --build app worker` (plain `up` starts only the app).
   Both image recipes were step-simulated locally (prod-only worker tree
   boots and serves `/health`; standalone app runner boots and answers
   `/api/health`); actual `docker build`/`compose up` remains blocked
   (no Docker daemon).
2. **Session API routes and UI labels** — verified against the merged
   routes and Settings → WhatsApp UI labels; the harness reads
   `whatsapp_sessions`, `whatsapp_config`, the worker tables/feature
   schema and worker `/health` only.
3. **Worker `/health` shape and auth** — verified live against the real
   worker bundle: `{ ok, workerId, authStore, embedded, sessions,
sessionSummaries, queue, uptimeSeconds }`, Bearer or
   `x-worker-secret`, 401 without/wrong secret, 405/400/413 handling.
   The harness renders the session count, per-account session
   summaries (with attention states) and queue counts/oldest age. `authStore` is an allow-listed
   non-secret log key (`worker/logger.ts` `SAFE_KEYS`), so the
   `worker started` line shows the backend while credentials and QR
   values stay redacted.
4. **Migrations 075–089, 092–093** — all filenames verified:
   `075_whatsapp_provider.sql`, `076_whatsapp_sessions.sql`,
   `077_whatsapp_auth_state.sql`, `078_whatsapp_commands_queue.sql`,
   `079_whatsapp_templates_local.sql`, `080_messages_provider_key.sql`,
   `081_contacts_jid_lid.sql`, `082_hide_api_key_hashes.sql`,
   `083_phase8_contact_and_reply_fixes.sql`,
   `084_whatsapp_worker_reliability.sql`,
   `085_broadcast_cancellation.sql`,
   `086_contact_identity_map.sql`,
   `087_whatsapp_outbound_queue_links_kinds.sql`,
   `088_whatsapp_inbound_reliability.sql`,
   `089_whatsapp_message_parts.sql`,
   `092_dashboard_overview_cancelled_and_setup.sql`,
   `093_message_template_header_text.sql`,
   `094_whatsapp_provider_default.sql` (Cloud API removal branch),
   `095_whatsapp_cloud_api_schema_drop.sql` (schema-drop branch). All 90
   migrations replay from a clean baseline on PostgreSQL 16 on the removal
   branch (91 on schema-drop); all seven `supabase/ci/*.sql` suites pass;
   the WhatsApp migrations (including `094`/`095`) re-run idempotently;
   columns/RPC signatures match code.
5. **Internal events route** — verified end to end locally: worker
   `createHttpEventSink` → standalone app `POST
/api/internal/whatsapp/events` → shared pipeline (200 `{ ok: true,
processed: 1 }`; 401 without/wrong secret; 400 malformed). Confirm
   the route stays unreachable publicly through the reverse proxy on the
   deployed instance.
6. **Auth store** — verified against local PostgreSQL 16: migration 077
   schema/role, official `openPostgresAuthStore` round-trip (save creds
   - keys, reopen, clear; 18 Baileys/whatsmeow tables created at
     runtime), worker `/health` reports `authStore: postgres`. The
     encrypted fallback tables exist and are covered by the CI SQL checks;
     the encrypted store itself is covered by unit tests.
7. **Queue and worker env names** — `WHATSAPP_SEND_RATE_PER_SEC`
   (default 1) and `WHATSAPP_SEND_BURST` (default 3) unchanged; all
   worker tuning variables (`WHATSAPP_AUTH_SCHEMA`,
   `WHATSAPP_SESSION_LEASE_SECONDS`, `WHATSAPP_COMMAND_POLL_MS`,
   `WHATSAPP_QUEUE_POLL_MS`, `WHATSAPP_EVENT_MAX_ATTEMPTS`,
   `WHATSAPP_MESSAGE_CACHE_TTL_HOURS`, `WHATSAPP_MESSAGE_CACHE_MAX_ROWS`,
   `WHATSAPP_MESSAGE_CACHE_MAX_BYTES`, `WHATSAPP_MESSAGE_CACHE_CLEANUP_MS`,
   `WHATSAPP_MEDIA_CONCURRENCY`, `WHATSAPP_PENDING_REACTION_SWEEP_MS`)
   are listed in `.env.example` and validated in `worker/config.ts`.
8. **Embedded fallback** — verified in the real standalone app:
   single-replica warning logged, `/health` reports `embedded: true`,
   binds `127.0.0.1:${WHATSAPP_WORKER_PORT}` only, 401 without secret;
   missing secret and port conflict log a startup error while the app
   stays healthy. The Phase 10 findings are fixed on main: embedded
   mode installs SIGTERM/SIGINT shutdown hooks (`stopEmbeddedWorker`
   flushes events and releases leases) and `SessionManager.reconcile()`
   retries a session skipped because of a stale lease every 15 s until
   the lease expires. In Compose embedded mode (app only) set
   `WHATSAPP_WORKER_URL=http://127.0.0.1:3100` because the Compose app
   service pins it to `http://worker:3100`.
9. **Monitoring** — worker structured logs + `/health` fields verified
   (`sessions`, `sessionSummaries`, `queue`); no extra diagnostics
   endpoint landed in Phases 3–5, so §7.2–§7.4 queries remain valid and
   now also cover the inbound-event outbox, message cache, pending
   reactions and identity aliases.
10. **Docs** — `docs/whatsapp-web-baileys.md` updated for the merged
    wiring (media/template/interactive sends, inbound media, template
    queue dispatch) and its verification/ops sections link to the Phase
    10 status in the verification doc. Phase 5's provider-neutral docs
    (`public-api.md`, `mcp.md`, troubleshooting, rotation, multi-WABA,
    README, CHANGELOG) remain as merged.
11. **Meta sunset file list** — §10.2 still follows audit §6.3; confirm
    the final file inventory before opening the sunset PR (after the
    30–60 day stability window and Captain approval).

Remaining live-only work is unchanged: build/run the containers on a
Docker host, deploy with a hosted Supabase project, pair a real test
number and run S1–S45 plus the 30–60 day soak. See the verification
doc's [remaining blockers](whatsapp-web-baileys-verification.md#remaining-blockers-for-live-verification).
