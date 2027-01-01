# Running with Docker

The repo ships a multi-stage `Dockerfile` (Next.js standalone output,
runs as a non-root user) and a `docker-compose.yml` with an `app`
service plus an internal `worker` service for the WhatsApp Web (Baileys)
provider. Cloud API accounts need only `app`; the `worker` service is
internal-only and can be left running unused. Supabase is external —
point the app at your hosted (or self-hosted) Supabase project via env
vars; no database container is included.

## Quick start

1. Copy the env template and fill it in:

   ```bash
   cp .env.example .env.local
   ```

2. Build and start (the `--env-file` flag is required — Compose only
   reads `.env` by default for `${VAR}` substitution, and this project
   keeps its config in `.env.local`):

   ```bash
   docker compose --env-file .env.local up --build -d
   ```

   The `worker` service is in the opt-in Compose profile `whatsapp-web`,
   so plain `up` starts only `app` (accounts that do not use WhatsApp
   Web need only the app). Start the worker with the profile enabled,
   or name it explicitly:

   ```bash
   docker compose --env-file .env.local --profile whatsapp-web up --build -d
   # or
   docker compose --env-file .env.local up --build -d app worker
   ```

3. The app is served on [http://localhost:3000](http://localhost:3000)
   (publish it elsewhere with `HOST_PORT=8080` in `.env.local`).

> Use `HOST_PORT`, not `PORT`, to move the published port. `PORT` is
> what the server listens on _inside_ the container, and `env_file`
> would inject it there — leaving the app on a port the mapping and
> the healthcheck don't target. Compose pins it to 3000 for that
> reason.

## Health check

`GET /api/health` needs no sign-in and is never cached. It answers:

```json
{ "status": "ok", "version": "0.8.2", "checks": { "database": "ok" } }
```

- `version` is the release from `package.json`.
- **200** when the app can reach Supabase, **503** with
  `"status": "degraded"` and `"database": "unreachable"` when it
  can't. The response never includes error details.
- The database check is a single `HEAD` query with a 2-second timeout,
  and its result is reused for 5 seconds, so frequent polling costs
  at most one query every 5 seconds per container.
- The Compose healthcheck uses it, so `docker compose ps` shows the
  container as `unhealthy` while Supabase is unreachable. Compose does
  not restart an unhealthy container on its own.
- Point a reverse proxy health check (for example Caddy's
  `health_uri /api/health`) or an uptime monitor at the same path.
- The WhatsApp Web worker has its own internal `GET /health` endpoint
  (on `WHATSAPP_WORKER_PORT`, default 3100, never published). It
  requires the shared `WHATSAPP_WORKER_SECRET` and returns the worker
  id, auth-store backend, in-memory session count, per-account
  `sessionSummaries` (status, phone, push name, last disconnect/error —
  no secrets), `queue` counts (`queued`, `processing`, `failed`,
  `oldestQueuedAgeMs` or `null`) and uptime. The Compose healthcheck
  calls it with the secret; `docker compose ps` shows the `worker`
  container as `healthy` only when the worker can answer.

## Build-time vs runtime variables

- `NEXT_PUBLIC_*` variables are **inlined into the client bundle at
  build time**. They are passed as Docker build args by
  `docker-compose.yml`. If you change any of them, rebuild:
  `docker compose --env-file .env.local up --build -d`. This includes
  `NEXT_PUBLIC_APP_LOCALE` (`en | ko | pt | es`), so the UI language is
  fixed per image.
- Everything else (`SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`,
  `META_APP_SECRET`, …) is read at **runtime** from `.env.local` via
  `env_file` and is never baked into the image — safe to change with
  just a container restart. `META_*` variables are only needed while a
  Cloud API account exists; WhatsApp Web (Baileys) accounts use the
  worker variables documented below and in
  [docs/whatsapp-web-baileys.md](./whatsapp-web-baileys.md).

## WhatsApp Web (Baileys) worker service

`docker-compose.yml` also defines a `worker` service built from the same
repository (`Dockerfile` target `worker`, entrypoint
`node dist/worker/index.mjs`). It sits in the opt-in Compose profile
`whatsapp-web` — plain `docker compose up` starts only `app`; enable the
profile (`--profile whatsapp-web`) or name `worker` explicitly to start
it. It owns one long-lived Baileys socket per
account on the `baileys` provider, holds sessions across app deploys and
talks to the app over the internal Compose network only. See
[WhatsApp Web (Baileys) provider](./whatsapp-web-baileys.md) for the
full operator guide.

- **Internal only** — the service publishes no ports. It listens on
  `0.0.0.0:3100` inside the Compose network; the app reaches it at
  `http://worker:3100` (Compose sets `WHATSAPP_WORKER_URL` to that by
  default). Never add a `ports:` mapping for it.
- **Shared secret** — every call in both directions carries
  `WHATSAPP_WORKER_SECRET` (min 16 characters) as a Bearer token. Set it
  in `.env.local`; both services read the same file. The worker refuses
  to start without it and the app's internal endpoints reject calls
  that do not carry it.
- **Event callbacks** — the worker posts normalized inbound events to
  `WHATSAPP_APP_URL` (Compose defaults it to `http://app:3000`) at
  `/api/internal/whatsapp/events`. The `worker` service waits for the
  app healthcheck before starting.
- **Auth state** — set `SUPABASE_DB_URL` in `.env.local` to use
  Baileys' official Postgres auth store in the `whatsapp_auth` schema
  (migration 077 creates the schema and `wacrm_worker` role; override
  the schema name with `WHATSAPP_AUTH_SCHEMA`). Without a direct
  database URL the worker falls back to the encrypted Supabase tables
  `whatsapp_auth_creds` / `whatsapp_auth_keys` using `ENCRYPTION_KEY` /
  `ENCRYPTION_KEYS`. The worker refuses to boot when neither is
  configured.
- **Pacing and durability** — `WHATSAPP_SEND_RATE_PER_SEC` (default
  `1`) and `WHATSAPP_SEND_BURST` (default `3`) bound the per-account
  outbound queue. Broadcasts for Baileys accounts are queued and paced
  by the worker. Inbound events persist in `whatsapp_inbound_events`
  before delivery, message protocol data persists encrypted in
  `whatsapp_message_cache`, and unresolved reactions persist in
  `whatsapp_pending_reactions`; tune them with
  `WHATSAPP_MESSAGE_CACHE_TTL_HOURS`, `WHATSAPP_MESSAGE_CACHE_MAX_ROWS`,
  `WHATSAPP_MESSAGE_CACHE_MAX_BYTES`,
  `WHATSAPP_MESSAGE_CACHE_CLEANUP_MS`, `WHATSAPP_MEDIA_CONCURRENCY`
  (bounded parallel inbound media, default 3) and
  `WHATSAPP_PENDING_REACTION_SWEEP_MS` (see `.env.example`).
- **Healthcheck** — Compose calls `GET /health` on `127.0.0.1:3100`
  with the shared secret; `docker compose ps` shows the worker
  unhealthy if it cannot answer. The endpoint returns the worker id,
  auth-store backend, session count, per-account session summaries and
  queue counts — never credentials or the pairing QR.
- **Single instance** — run one worker replica. A database lease in
  `whatsapp_sessions` (`WHATSAPP_SESSION_LEASE_SECONDS`, default `90`)
  stops two workers from owning the same account (the loser logs a
  conflict warning), but replicas only add contention. On SIGTERM the
  worker closes sockets without logging out, flushes queued events (up
  to 10 s) and releases its leases, so the next start reconnects
  without a new QR. Both Compose services set `stop_grace_period: 30s`
  so Docker does not SIGKILL mid-shutdown; after an ungraceful stop the
  session reconcile loop retries once the lease expires.
- **Logs** — `docker compose logs -f worker`. Logs are structured JSON;
  the logger redacts credential-like keys and never prints the pairing
  QR or message bodies. Use `WHATSAPP_WORKER_LOG_LEVEL=debug` only
  while troubleshooting.

### Embedded mode (single-process hosts)

Hosts that cannot run a second container can set
`ENABLE_EMBEDDED_WHATSAPP_WORKER=true` on the app instead. It starts the
same runtime inside the Next.js server process via `instrumentation.ts`:

- **Single replica only.** The embedded worker logs a loud warning on
  startup; a second app instance would race for the same account lease
  (and keep retrying), so scale-out deployments must use the dedicated
  `worker` service instead.
- **No `WHATSAPP_APP_URL` needed.** Inbound events still persist to the
  durable `whatsapp_inbound_events` outbox and are delivered in-process
  to the shared inbound pipeline; the app calls the embedded internal
  server at `http://127.0.0.1:${WHATSAPP_WORKER_PORT:-3100}` unless
  `WHATSAPP_WORKER_URL` is set.
- **Same requirements:** `WHATSAPP_WORKER_SECRET` and an auth store
  (`SUPABASE_DB_URL` or `ENCRYPTION_KEY`) are still required.
- **Do not combine** with the `worker` service for the same account.
- **Compose:** the app service pins `WHATSAPP_WORKER_URL` to
  `http://worker:3100`. For embedded mode on a single Compose service
  (no `worker`), override it to `http://127.0.0.1:3100` (for example
  with a `docker-compose.override.yml` or `docker compose run -e
  WHATSAPP_WORKER_URL=http://127.0.0.1:3100`). On SIGTERM/SIGINT the
  embedded runtime's shutdown hooks close sockets, flush events and
  release session leases; the app service keeps a 30 s grace period
  for this.

Apply every pending migration in `supabase/migrations/` (the WhatsApp
Web set is `075`–`089`) before starting this version; see
`docs/whatsapp-web-baileys.md` for the full deployment, wiring status
and manual verification checklist.

The app image also contains the live-verification harness
(`scripts/verify-whatsapp-web.mjs`), so it can be run from inside the
running app container against the internal worker network:

```bash
docker compose exec app node scripts/verify-whatsapp-web.mjs --app-url http://localhost:3000
```

## Plain Docker (no Compose)

```bash
docker build \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key \
  -t wacrm .

docker run -d --env-file .env.local -e PORT=3000 -p 3000:3000 wacrm
```

To run the worker without Compose, build the `worker` target and put it
on the same private Docker network as the app (never publish its port):

```bash
docker build --target worker -t wacrm-worker .
docker run -d --name wacrm-worker --network wacrm-net \
  --env-file .env.local \
  -e WHATSAPP_WORKER_HOST=0.0.0.0 \
  -e WHATSAPP_APP_URL=http://wacrm-app:3000 \
  wacrm-worker
```

Set `WHATSAPP_WORKER_URL=http://wacrm-worker:3100` on the app and the
same `WHATSAPP_WORKER_SECRET` on both.
## Client IP behind a reverse proxy

Per-IP rate limits (for example on invitation links) need the caller's
real IP. A Next.js route handler can't see the socket address, so the
app reads it from a header your proxy sets. Choose that header with
`TRUSTED_CLIENT_IP_HEADER` in `.env.local`:

| Your setup | Setting |
|---|---|
| Behind Cloudflare (proxied DNS) | `TRUSTED_CLIENT_IP_HEADER=cf-connecting-ip` |
| nginx or Caddy that overwrites `X-Real-IP` | `TRUSTED_CLIENT_IP_HEADER=x-real-ip` |
| A proxy that appends to `X-Forwarded-For` | `TRUSTED_CLIENT_IP_HEADER=x-forwarded-for` |

- When it is set, only that header is read. If a request arrives
  without it, every such request shares one `unknown` bucket rather
  than trusting another header.
- For `x-forwarded-for` the right-most entry is used: the one your
  proxy appended. Entries to its left come from the client and can be
  forged.
- Only trust a header that your proxy always overwrites, and only when
  the app can't be reached except through that proxy. With Cloudflare,
  that means the origin accepts traffic from Cloudflare's IP ranges
  only; otherwise anyone can send their own `CF-Connecting-IP`.
- When it is unset, `X-Real-IP` and `X-Forwarded-For` are ignored
  because a client that reaches the app directly can set them itself
  and dodge per-IP limits; every request shares one `unknown` bucket
  instead. Set the variable on any public deployment so per-IP limits
  (invitation links and the `/api/v1` pre-auth bucket) apply per caller.

## Notes

- Database migrations under `supabase/` are **not** run by the
  container — apply them with the Supabase CLI as described in the
  README.
- Received attachments are copied into the `chat-media` Supabase
  Storage bucket. For Cloud API accounts this is optional (Settings →
  WhatsApp → Attachment Storage) because Meta deletes media roughly 30
  days after it arrives and the copy is the only thing that outlives
  that; attachments received while it's off become unviewable once Meta
  drops them. For WhatsApp Web (Baileys) accounts persistence is
  **mandatory** — the message keys needed to decrypt the media are only
  available at ingest — so the copy always happens regardless of the
  toggle. It grows with inbound volume, so it's worth watching your
  project's storage quota. Files over 16 MB (the bucket's limit) are
  never copied.
- The `avatars`, `flow-media` and `chat-media` buckets are private
  (migration 069). The app serves their files through
  `GET /api/media/<bucket>/<path>`, which checks that the signed-in user
  belongs to the account that owns the file and redirects to a signed
  URL valid for 15 minutes. Media sent to WhatsApp gets a signed URL
  valid for 24 hours, created when the message is sent, so
  `SUPABASE_SERVICE_ROLE_KEY` must be set. Don't switch these buckets
  back to public in the Supabase dashboard: anyone with a link could
  then read every customer attachment.
- Nothing inside the container is scheduled. If you use automation
  Wait steps or flows, point an external scheduler at
  `GET /api/automations/cron` and `GET /api/flows/cron` on this
  deployment, sending the shared secret in the `x-cron-secret` header
  (`AUTOMATION_CRON_SECRET`, see `.env.example`). Both return
  503 until that variable is set.
