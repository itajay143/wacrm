# WhatsApp Web (Baileys) operator quick-start

Shortest path to enable the worker service and pair your first number.
For the full staged rollout, soak checklist, rollback drill and incident
playbook see the [rollout runbook](whatsapp-web-baileys-rollout.md);
for architecture and disconnect codes see the
[provider guide](whatsapp-web-baileys.md).

> **Before you start:** Baileys is an unofficial WhatsApp Web client.
> WhatsApp can rate-limit or ban a number that uses it. WhatsApp Web is
> the only supported provider; the Meta Cloud API provider has been
> removed (see the
> [Cloud API removal runbook](whatsapp-web-baileys-cloud-api-removal.md)
> for migrating an existing Cloud API account). Read
> [whatsapp-web-baileys.md](whatsapp-web-baileys.md#risk-baileys-is-unofficial)
> first.

## What you need

- A deployed wacrm instance (app + Supabase) with the Phases 1–6 build
  that includes the `worker` service and the Baileys transport.
- A phone with WhatsApp (the number to link) and a second phone as a
  chat partner for verification.
- An admin/owner account in wacrm.
- Docker Compose (or the embedded single-process fallback — see below).

## 1. Apply migrations

Apply all pending migrations before restarting on the new build
(`supabase db push` or your migration pipeline). The WhatsApp Web
migrations are `075`–`089`, `090`, and `092`–`093` (provider columns, sessions,
auth state, commands/queue, local templates, messages key, contact
identity, broadcast cancellation, durable inbound events, message cache,
pending reactions, all-part template keys, queue links/kinds, dashboard
KPI/setup fixes, resolved template text header, and `090` flips the
provider defaults to `baileys`; the schema-drop branch adds `091` to drop
the Meta-only columns and set `source` default `local`) and any later
file in `supabase/migrations/` — see the
[runbook §3.1](whatsapp-web-baileys-rollout.md#31-migrations) for the
full list. If the database still has Cloud API accounts, run the data
migration first (`npm run migrate:cloud-api-data -- --apply`; see the
[removal runbook](whatsapp-web-baileys-cloud-api-removal.md)). Confirm
`whatsapp_config.provider`, `whatsapp_sessions`,
`whatsapp_session_commands`, `whatsapp_outbound_queue`,
`whatsapp_inbound_events`, `whatsapp_message_cache`,
`whatsapp_pending_reactions`, `contact_identities` and the
`whatsapp_auth` schema exist (queries in the runbook); the
verification harness checks them too once the app and worker are up.

## 2. Configure environment variables

Add these to `.env.local` (Compose loads it with `env_file`; names only
— never commit values):

```bash
# Shared by app and worker — generate with: openssl rand -hex 32
WHATSAPP_WORKER_SECRET=<long-random-secret>

# Worker auth state — choose one:
#  (a) official Postgres auth store (recommended): direct/pooler connection
#      whose role can use the whatsapp_auth schema
SUPABASE_DB_URL=postgresql://...
#  (b) fallback encrypted Supabase store (no direct DB URL): existing keyring
# ENCRYPTION_KEY=<64-hex-key>

# Existing vars stay as they are:
# NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY,
# SUPABASE_SERVICE_ROLE_KEY, ENCRYPTION_KEY
```

Docker Compose wires the internal URLs for you: the `app` service gets
`WHATSAPP_WORKER_URL=http://worker:3100` and the `worker` service gets
`WHATSAPP_APP_URL=http://app:3000`, `WHATSAPP_WORKER_HOST=0.0.0.0`,
`WHATSAPP_WORKER_PORT=3100`. Override `WHATSAPP_WORKER_URL` /
`WHATSAPP_APP_URL` in `.env.local` only if the services run elsewhere.

Optional tuning (defaults are conservative):
`WHATSAPP_SEND_RATE_PER_SEC=1`, `WHATSAPP_SEND_BURST=3`,
`WHATSAPP_SESSION_LEASE_SECONDS=90`, `WHATSAPP_WORKER_LOG_LEVEL=info`,
`WHATSAPP_AUTH_SCHEMA=whatsapp_auth`, `WHATSAPP_COMMAND_POLL_MS=2000`,
`WHATSAPP_QUEUE_POLL_MS=1000`, `WHATSAPP_EVENT_MAX_ATTEMPTS=5`,
`WHATSAPP_MESSAGE_CACHE_TTL_HOURS=168`,
`WHATSAPP_MESSAGE_CACHE_MAX_ROWS=2000`,
`WHATSAPP_MESSAGE_CACHE_MAX_BYTES=26214400`,
`WHATSAPP_MESSAGE_CACHE_CLEANUP_MS=300000`,
`WHATSAPP_MEDIA_CONCURRENCY=3`,
`WHATSAPP_PENDING_REACTION_SWEEP_MS=60000`.
The retired Meta variables (`META_APP_SECRET`, `META_APP_ID`,
`META_API_VERSION`, `WHATSAPP_TEMPLATES_DRY_RUN`) are no longer used.

## 3. Enable the worker service in Docker Compose

The worker runs as a second Compose service (`worker`, built from the
`worker` Dockerfile stage, entrypoint `dist/worker/index.mjs`) on the
internal network with **no published port**. It starts after the app is
healthy and uses `Authorization: Bearer $WHATSAPP_WORKER_SECRET` for its
healthcheck and all internal calls. The service is in the opt-in Compose
profile `whatsapp-web`, so plain `docker compose up` starts only the app;
bring up both services explicitly from the repository root:

```bash
docker compose --env-file .env.local up -d --build app worker
docker compose ps
docker compose logs --tail=100 worker
```

Verify from inside the app container (the worker port is not published
to the host):

```bash
docker compose exec app node scripts/verify-whatsapp-web.mjs --app-url http://localhost:3000
```

`worker.health` should report `200 ok`, the active auth store
(`postgres` or `supabase-encrypted`), the session count, per-account
session summaries and queue counts (queued/processing/failed/oldest
queued age). For local
(non-Docker) development the worker can be built and started with
`npm run worker:build && npm run worker:start` (or `npm run worker:dev`),
with `WHATSAPP_APP_URL=http://localhost:3000` and
`WHATSAPP_WORKER_HOST=127.0.0.1`; then the harness runs from the host
with `WHATSAPP_WORKER_URL=http://127.0.0.1:3100`.

> **Single-process hosting (no second container):** set
> `ENABLE_EMBEDDED_WHATSAPP_WORKER=true` on the app instead and leave
> `WHATSAPP_WORKER_URL` unset outside Compose — the app runs the same
> worker in-process on `127.0.0.1:3100`. In Compose (app service only)
> set `WHATSAPP_WORKER_URL=http://127.0.0.1:3100` because the Compose
> app service pins it to `http://worker:3100`. This is **single-replica
> only**: never run it alongside the worker service or a second app
> replica (duplicate sockets trigger `440 conflict`). Watch the startup
> warning in the app logs.

## 4. Pair the first number

1. As an admin, open **Settings → WhatsApp**. The page is the
   **WhatsApp Web session** panel (admin-only `PATCH /api/whatsapp/config`
   with `{ "provider": "baileys" }` creates the config row if needed).
2. Click **Connect WhatsApp** — a
   QR code appears with a 60-second expiry countdown (kept in worker
   memory only, never logged).
3. On the phone: **WhatsApp → Settings → Linked devices → Link a
   device**, scan the QR.
4. Wait for status **Connected** with the phone number and push name.
   If the QR expires, click **Refresh QR code** or **Connect WhatsApp**
   again.

**Disconnect** keeps credentials (Connect reconnects without a QR if the
device is still linked); **Log out** unlinks the device and clears auth
state (a new QR is needed); **Restart** reopens the socket without a QR.
All three are admin-only, recorded in `whatsapp_session_commands`, and
return `202 { queued: true }` if the worker is temporarily unreachable
(the command runs when the worker polls again).

## 5. Verify

```bash
# Read-only: app, worker, schema, account/session status
npm run verify:whatsapp-web

# Guarded smoke test: sends ONE tagged text to your test phone and waits
# for a receipt and a reply from it
WACRM_API_KEY=wacrm_live_xxx WACRM_SMOKE_TO=+14155550123 \
  npm run verify:whatsapp-web -- --smoke --wait-receipt 60 --wait-reply 90
```

The API key needs `messages:send`, `messages:read` and
`conversations:read` (Settings → API keys). Then send a message from
the dashboard composer and reply from the test phone to confirm the
inbox, and run the soak checklist in the
[rollout runbook §5](whatsapp-web-baileys-rollout.md#5-soak-test-checklist)
on the test number before switching any customer account.

Everything executable without a Docker daemon or a real phone — image
recipe simulation, 87-migration replay + DB drills,
worker/auth-store/protocol checks, embedded fallback, harness runs and
the per-item S1–S45 status — is recorded in
[whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md#local-verification-status-phase-19).

## 6. Rollback

The Cloud API provider is retired, so switching `provider` back to
`cloud_api` no longer works (`PATCH /api/whatsapp/config` rejects it).
Rollback depends on the phase:

- **Before deploying the removal build** (only the data migration ran):
  run the rollback SQL emitted by
  `npm run migrate:cloud-api-data -- --apply --rollback-file=...` (and
  the media rollback file if `migrate:legacy-media` ran), or restore the
  `pg_dump` backup. See the
  [Cloud API removal runbook](whatsapp-web-baileys-cloud-api-removal.md#step-5--rollback).
- **After deploying the removal build**: redeploy the previous build and
  restore the data rollback / backup.

## Next

- [Cloud API removal runbook](whatsapp-web-baileys-cloud-api-removal.md)
  — data migration, backup/rollback, removal gate.
- [Rollout runbook](whatsapp-web-baileys-rollout.md) — stages, soak
  checklist, monitoring, backups, incidents.
- [Live verification](whatsapp-web-baileys-verification.md) — harness
  flags, output, §8.1 automated/manual matrix.
- [Provider guide](whatsapp-web-baileys.md) — architecture, disconnect
  codes, templates/interactive/24h guardrail, upgrade cadence.
