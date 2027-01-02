# WhatsApp Web (Baileys) operator quick-start

Shortest path to enable the worker service and pair your first number.
For the staged rollout, soak checklist and incident playbook see the
[rollout guide](whatsapp-web-baileys-rollout.md); for architecture and
disconnect codes see the [provider guide](whatsapp-web-baileys.md).

> **Before you start:** Baileys is an unofficial WhatsApp Web client.
> WhatsApp can rate-limit or ban a number that uses it. WhatsApp Web is
> the only supported provider; the Meta Cloud API provider has been
> removed (see the
> [Cloud API removal notes](whatsapp-web-baileys-cloud-api-removal.md)).
> Read
> [whatsapp-web-baileys.md](whatsapp-web-baileys.md#risk-baileys-is-unofficial)
> first.

## What you need

- A deployed wacrm instance (app + Supabase) on the Baileys-only build.
- A phone with WhatsApp (the number to link) and a second phone as a
  chat partner for verification.
- An admin/owner account in wacrm.
- Docker Compose (or the embedded single-process fallback — see below).

## 1. Apply migrations

Apply all pending migrations before restarting on the new build
(`supabase db push` or your migration pipeline). The final schema is
migrations `001`–`089` plus `092`–`099` (95 files); `094` drops the
remaining Meta/provider/template-source columns and recreates
`dashboard_overview` for the Baileys session, `095`–`098` add
broadcast inbox messages, protocol-cache retention, BSUID removal and
performance indexes, and `099` validates the outbound queue kind CHECK
after removing legacy terminal rows. There is no Cloud API data migration or media
backfill. Confirm the worker tables exist:
`whatsapp_sessions`, `whatsapp_session_commands`,
`whatsapp_outbound_queue`, `whatsapp_inbound_events`,
`whatsapp_message_cache`, `whatsapp_pending_reactions`,
`contact_identities` and the `whatsapp_auth` schema. The verification
harness checks them too once the app and worker are up.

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
`WHATSAPP_MESSAGE_CACHE_MEMORY_MAX=500`,
`WHATSAPP_MESSAGE_CACHE_CLEANUP_MS=300000`,
`WHATSAPP_MEDIA_CONCURRENCY=3`,
`WHATSAPP_PENDING_REACTION_SWEEP_MS=60000`,
`WHATSAPP_ENFORCE_24H_WINDOW=false` (global guardrail kill switch;
default enforced). Cloud API environment variables are no longer used.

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
queued age). For local (non-Docker) development the worker can be built
and started with `npm run worker:build && npm run worker:start` (or
`npm run worker:dev`), with `WHATSAPP_APP_URL=http://localhost:3000` and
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
   **WhatsApp Web session** panel; the guardrail toggle calls
   `PATCH /api/whatsapp/config` with `{ "enforce_24h_window": true|false }`.
2. Click **Connect WhatsApp** — a QR code appears with a 60-second expiry
   countdown (kept in worker memory only, never logged).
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
[rollout guide](whatsapp-web-baileys-rollout.md#soak-checklist)
on the test number before switching any customer account.

Automated/local verification details and the live-deployment checklist
are in [whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md).

## 6. Rollback

There is no provider switch back to Cloud API; the removed schema and
routes are gone. To undo a bad deployment, redeploy the previous build
and restore the database backup taken before the upgrade (or reverse
the pending migrations if you applied them separately). Keep backups of
`whatsapp_auth*` tables treated as secrets.

## Next

- [Cloud API removal notes](whatsapp-web-baileys-cloud-api-removal.md)
  — final schema and removed surfaces.
- [Rollout guide](whatsapp-web-baileys-rollout.md) — stages, soak
  checklist, monitoring, incidents.
- [Verification](whatsapp-web-baileys-verification.md) — harness flags,
  output, automated checks and live checklist.
- [Provider guide](whatsapp-web-baileys.md) — architecture, disconnect
  codes, templates/interactive/24h guardrail, upgrade cadence.
