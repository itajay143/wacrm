# WhatsApp Web (Baileys) provider

> **Status — Phase 2 implemented.** The worker service, session manager,
> auth-state store, QR pairing, admin session API/UI and text
> send/receive path are in the repository. The Cloud API remains the
> default and every existing account keeps working unchanged. Media,
> local templates and interactive messages over Baileys, inbound media
> download and broadcast enqueueing land in later phases; until then
> those calls fail with a typed "not available yet" error rather than
> silently falling back to Meta.

wacrm can run a WhatsApp number through the **official Meta Cloud API**
(`provider = 'cloud_api'`, default) or through **WhatsApp Web via
[Baileys](https://github.com/WhiskeySockets/Baileys)** (`provider =
'baileys'`). The provider is a per-account column
(`whatsapp_config.provider`, migration 075), so both can coexist in one
deployment and an account can be rolled back by flipping the value back
to `cloud_api` (Settings → WhatsApp → provider, or
`PATCH /api/whatsapp/config`).

## Risk: Baileys is unofficial

Baileys is a reverse-engineered WhatsApp Web multi-device client. It is
**not** an official WhatsApp/Meta API. WhatsApp can change the protocol,
rate-limit, or ban a number that uses it. The risks and the mitigations
are accepted product decisions:

- **Opt-in per account** — existing Cloud API accounts are untouched.
- **Conservative pacing** — no browser-driven bulk fan-out over a Web
  session; queued sends go through the worker's token-bucket pacer.
- **Stop on terminal errors** — `401 loggedOut`, `403 forbidden`,
  `411 multideviceMismatch` and `440 connectionReplaced` stop the
  session instead of retrying.
- **Cloud API fallback** — keep the Meta credentials and webhook on file;
  flipping `provider` back to `cloud_api` is the rollback path.
- **Staged rollout** — internal test number first, then opt-in accounts,
  then default for new accounts. Meta-only code is retired only after all
  accounts have migrated and stayed stable for 30–60 days.

Read the [WhatsApp Business Terms](https://business.whatsapp.com/policy)
before enabling the provider on a production number.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Settings / Inbox / Broadcasts]
  end
  subgraph Next["Next.js app (existing, port 3000)"]
    API[WhatsApp APIs: config / send / templates / broadcast]
    SESSION[Session admin APIs + internal events route]
    PIPE[Shared inbound pipeline]
    SEND[Transport factory + send-message]
    DB[(Supabase Postgres / Storage / Realtime)]
    OUT[Public webhooks / AI / automations / flows]
  end
  subgraph Worker["Baileys worker (worker/)"]
    SM[SessionManager: one socket per account + DB lease]
    AUTH[Auth store: Postgres schema or encrypted Supabase tables]
    NORM[Event normalizer]
    QUEUE[Outbound queue consumer + pacer]
    CMD[Session command consumer]
  end
  WA[WhatsApp Web multi-device]

  UI -- HTTPS/session --> API
  UI -- poll status / connect --> SESSION
  API -- send command / enqueue --> Worker
  SESSION -- authenticated RPC --> Worker
  SM <-- WebSocket --> WA
  SM -- creds/keys --> AUTH
  SM -- connection state --> DB
  SM -- normalized events --> SESSION
  SESSION --> PIPE
  QUEUE --> SM
  CMD --> SM
  PIPE --> DB
  PIPE --> OUT
```

**Why a worker process.** A Baileys socket is a long-lived, stateful
WebSocket that must be the only socket for its account (WhatsApp kicks
duplicates with `440 connectionReplaced`) and must survive app deploys
and restarts. A Next.js route handler or `after()` callback cannot own
it. The primary deployment is a dedicated `worker` service next to the
app in Docker Compose; a single-process embedded mode
(`instrumentation.ts`, gated by `ENABLE_EMBEDDED_WHATSAPP_WORKER`) is a
fallback for hosts that cannot run a second container, and is **single
replica only** (with a startup warning and a DB lease).

## What is implemented

- **Pinned dependencies** — `baileys` `7.4.0`, `qrcode` `1.5.4`, `pg`
  `8.23.1` (plus `@types/qrcode`, `@types/pg`) are exact-pinned in
  `package.json`. CI runs `npm audit --omit=dev --audit-level=high` as a
  separate **Dependency audit (production)** job. The worker is bundled
  with `esbuild` (`npm run worker:build` → `dist/worker/index.mjs`,
  npm packages external).
- **Schema** — additive, idempotent migrations:
  - `075_whatsapp_provider.sql` — `whatsapp_config.provider` (`cloud_api`
    default, CHECK allows `cloud_api` / `baileys`), Meta-only columns
    nullable, partial unique index on `phone_number_id`, member
    `SELECT (provider)` grant.
  - `076_whatsapp_sessions.sql` — `whatsapp_sessions` (safe connection
    state, no QR/credentials) plus lease RPCs
    `claim_whatsapp_session`, `renew_whatsapp_session_lease`,
    `release_whatsapp_session_lock`.
  - `077_whatsapp_auth_state.sql` — schema `whatsapp_auth` + role
    `wacrm_worker` for the official Postgres auth store, plus encrypted
    fallback tables `whatsapp_auth_creds` / `whatsapp_auth_keys` (RLS
    on, service-role only).
  - `078_whatsapp_commands_queue.sql` — `whatsapp_session_commands`,
    `whatsapp_outbound_queue`, their claim/complete RPCs, and an updated
    `redeem_invitation` that also guards the new account-scoped tables.
  - `080_messages_provider_key.sql` — `messages.provider` and
    `messages.whatsapp_message_key` (Baileys key JSONB) plus a partial
    expression index.
  All are covered by `supabase/ci/verify-schema.sql`,
  `secret-columns-checks.sql` and `new-project-grants-after.sql`.
- **Shared inbound pipeline** — `src/lib/whatsapp/inbound-pipeline.ts`
  owns contact/conversation resolution, reactions, idempotent message
  insert, unread bump, broadcast-reply flagging, flows, automations, AI
  auto-reply and public webhooks. `src/lib/whatsapp/events.ts` defines
  the provider-neutral `NormalizedInboundEvent` shapes. The Meta webhook
  route keeps signature verification, app binding and media
  verification/mirroring and calls the same pipeline; the worker's
  `POST /api/internal/whatsapp/events` route authenticates with the
  shared secret and calls it for Baileys events.
- **Transport abstraction** — `src/lib/whatsapp/transport.ts` defines
  `WhatsAppTransport` and `getTransport(accountId, options)` reading
  `whatsapp_config.provider`. `transport-meta.ts` wraps the Meta calls
  unchanged; `transport-baileys.ts` sends text, reactions and typing
  through the worker's internal RPC. Media, template and interactive
  methods throw `BaileysUnsupportedError` (HTTP 501,
  `baileys_unsupported`) — never a silent Meta fallback.
- **Worker service** (`worker/`):
  - `session.ts` — `BaileysSession`: `makeWASocket` with
    `autoConnect: false`, `reconnect: false`, `syncFullHistory: false`,
    `markOnlineOnConnect: false`; QR kept in memory only; disconnect
    matrix; `sendText` / `sendReaction` / `sendTyping`; stored message
    key parsing and recipient JID resolution.
  - `session-manager.ts` — one session per account guarded by the DB
    lease, `connect` / `disconnect` / `logout` / `restart` / `send` /
    `status`, `resumeAll` on boot, lease heartbeat, mirrors
    `whatsapp_config.status`.
  - `auth-store.ts` — primary official `openPostgresAuthStore` over `pg`
    (`search_path` = `whatsapp_auth`), fallback encrypted Supabase store
    using `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` and `BufferJSON`.
  - `event-normalizer.ts` — text inbound (`conversation` /
    `extendedTextMessage`) plus placeholders for non-text; ignores
    `fromMe`, groups, broadcasts, newsletters; maps PN/LID identities.
  - `event-forwarder.ts` — retrying HTTP sink to the app; embedded mode
    uses a direct pipeline sink.
  - `command-consumer.ts` — claims `whatsapp_session_commands` rows
    atomically and executes them; also used by the internal RPC so a
    command runs at most once.
  - `outbound-queue.ts` + `pacer.ts` — claims `whatsapp_outbound_queue`
    rows with a lease, paces per account (token bucket), sends text and
    reactions, marks other kinds failed as unsupported, requeues
    retryable failures with exponential backoff and fails terminal
    errors/exhausted attempts.
  - `internal-server.ts` — authenticated internal HTTP server.
  - `runtime.ts`, `index.ts`, `embedded.ts` — shared runtime assembly,
    standalone entry with graceful shutdown, embedded fallback.
- **App-side session API/UI** — admin-only routes
  `POST /api/whatsapp/session/{connect,disconnect,logout,restart}`,
  `GET /api/whatsapp/session/status`, and
  `PATCH /api/whatsapp/config` provider switch; `src/hooks/use-whatsapp-session.ts`
  polls status (2 s while active, 5 s idle); `whatsapp-connect.tsx`
  renders the QR with a countdown, status, actions and diagnostics;
  `whatsapp-config.tsx` adds the provider selector. Translations exist
  in `en`, `es`, `ko`, `pt`.
- **Docs** — this page and `docs/docker.md`.

### Migrations for existing deployments

Apply, in order, before restarting on this version:
`075_whatsapp_provider.sql`, `076_whatsapp_sessions.sql`,
`077_whatsapp_auth_state.sql`, `078_whatsapp_commands_queue.sql` and
`080_messages_provider_key.sql`. All are additive and idempotent. The
new code reads/writes the new tables and the `messages` columns, so they
must exist first. `076`–`078` are verified by replaying every migration
on a clean Postgres 16 database and by the CI SQL checks.

## Worker deployment

The dedicated worker is a second container from the same repository
(`Dockerfile` target `worker`, `CMD node dist/worker/index.mjs`,
`EXPOSE 3100`). `docker-compose.yml` runs it as the `worker` service on
the internal Compose network with **no published ports**, depending on
the app's healthcheck. The app and worker talk over the internal network
only:

- App → worker (`{WHATSAPP_WORKER_URL}`):
  - `GET /health` — worker id, auth-store backend, embedded flag, active
    session count, uptime.
  - `GET /internal/session/status?accountId=...` — live snapshot
    including the short-lived QR while `pairing`.
  - `POST /internal/send` — `text` (`to`, `text`, optional
    `contextMessageId`), `reaction` (`to`, `targetMessageId`, `emoji`),
    `typing` (`messageId`).
  - `POST /internal/session/{connect,disconnect,logout,restart}` —
    `{ accountId, commandId? }`.
- Worker → app: `POST {WHATSAPP_APP_URL}/api/internal/whatsapp/events`
  carrying `{ events: [...] }` (max 200 per request). The route feeds
  `inbound-pipeline.ts`; idempotent inserts on
  `(conversation_id, message_id)` protect against retries. Non-2xx
  responses are retried with backoff.
- Every internal call carries `WHATSAPP_WORKER_SECRET` as
  `Authorization: Bearer …` (or `x-worker-secret`). Both sides compare
  SHA-256 digests with a constant-time compare; a missing/short secret
  (under 16 chars) refuses to boot the worker.
- Default bind address is `127.0.0.1`; Compose sets
  `WHATSAPP_WORKER_HOST=0.0.0.0` so the app container can reach it while
  the port stays unpublished. Never publish port 3100 publicly.

Environment variables (names only — never commit values):

| Variable | Purpose |
| --- | --- |
| `WHATSAPP_WORKER_SECRET` | Shared secret for Next ↔ worker internal calls (min 16 chars); set on both services |
| `WHATSAPP_WORKER_URL` | Internal worker URL (e.g. `http://worker:3100`); Compose defaults the app to it |
| `WHATSAPP_APP_URL` | Worker → app base URL for event callbacks (e.g. `http://app:3000`; Compose default) |
| `SUPABASE_DB_URL` | Direct Postgres/pooler connection for the official Baileys auth store; server/worker only, never exposed to the browser |
| `WHATSAPP_AUTH_SCHEMA` | Schema for the Postgres auth store (default `whatsapp_auth`) |
| `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` | Required when `SUPABASE_DB_URL` is not set (encrypted fallback auth store) |
| `ENABLE_EMBEDDED_WHATSAPP_WORKER` | Embedded single-process fallback (default `false`; single replica only) |
| `WHATSAPP_WORKER_PORT` | Internal listen port (default `3100`) |
| `WHATSAPP_WORKER_HOST` | Listen address (default `127.0.0.1`; Compose sets `0.0.0.0`) |
| `WHATSAPP_WORKER_ID` | Optional stable worker id (default hostname:pid:random) |
| `WHATSAPP_WORKER_LOG_LEVEL` | `debug` / `info` (default) / `warn` / `error` |
| `WHATSAPP_SESSION_LEASE_SECONDS` | Session lease TTL (default 90; heartbeat at TTL/3) |
| `WHATSAPP_COMMAND_POLL_MS` | Session-command poller interval (default 2000) |
| `WHATSAPP_QUEUE_POLL_MS` | Outbound-queue poller interval (default 1000) |
| `WHATSAPP_EVENT_MAX_ATTEMPTS` | Event-forward retry attempts (default 5) |
| `WHATSAPP_SEND_RATE_PER_SEC`, `WHATSAPP_SEND_BURST` | Per-account pacing for the outbound queue (default 1/s, burst 3) |

Meta variables (`META_APP_SECRET`, `META_APP_ID`, `META_API_VERSION`,
`WHATSAPP_TEMPLATES_DRY_RUN`) stay required while any Cloud API account
exists. They are removed only after the dual-provider sunset.

### Embedded single-process mode

For hosts that cannot run a second container, set
`ENABLE_EMBEDDED_WHATSAPP_WORKER=true` on the app. `instrumentation.ts`
(edge-safe) imports `instrumentation-node.ts`, which starts the same
runtime inside the Next.js server with a direct event sink (no HTTP
callback) and listens on `127.0.0.1:WHATSAPP_WORKER_PORT`. The app's
worker client defaults to that URL when `WHATSAPP_WORKER_URL` is unset.
Use it with **one app replica only**: the DB lease still prevents
double sockets, but a second replica would only add contention. Prefer
the dedicated worker service in production.

## Auth state

A Baileys session is only as durable as its auth state: `creds` (noise
keys, identity key pair, registration id, device list) plus the Signal
key store (pre-keys, sessions, identity keys, app-state sync keys, LID
mappings, message secrets). Losing it forces a new QR pairing; leaking it
lets someone impersonate the session.

- **Primary:** Baileys' official Postgres auth store (`pg`) in the
  dedicated `whatsapp_auth` schema and `wacrm_worker` role, reached
  through `SUPABASE_DB_URL`. The schema is not exposed through PostgREST;
  only the worker role can use it. The worker connects with
  `options: -c search_path=<schema>`.
- **Alternative** (when no direct Postgres role is available): a custom
  Supabase service-role store in `whatsapp_auth_creds` /
  `whatsapp_auth_keys` with values encrypted by the existing
  `ENCRYPTION_KEY` keyring (`BufferJSON` for Buffers), RLS enabled, no
  client grants.
- **Logout/401:** the session clears the account's auth rows and marks
  the session `logged_out`.
- **Backups:** auth tables are part of the database backup; restoring
  them can revive a session, so treat backups as secrets. Rotate keys
  with the existing `docs/encryption-key-rotation.md` procedure if the
  encrypted store is used.

## QR pairing

- Admin-only session endpoints under `/api/whatsapp/session/*`
  (`connect`, `status`, `disconnect`, `logout`, `restart`) using the
  existing role checks and rate limits (`whatsappAdmin` for actions,
  `whatsappSessionStatus` 120/min for polling).
- Session actions are durable: the route inserts a
  `whatsapp_session_commands` row and nudges the worker over the internal
  RPC. The worker claims the row atomically before executing, so a
  command runs at most once; if the worker is unreachable the row stays
  `pending` and the worker's poller executes it on the next tick (the
  API answers `202 { queued: true }`); if the worker refuses it, the row
  is marked `failed` and the error is returned.
- The worker holds the QR string in memory only (`QrStore`, TTL 60 s),
  never logs it and never persists it — `whatsapp_sessions` has no QR
  column. The settings UI renders it with `qrcode`, shows an expiry
  countdown and polls status while pairing.
- The status route returns the worker's live snapshot while the worker is
  reachable (including the QR only while `pairing`) and falls back to
  the safe `whatsapp_sessions` columns otherwise. It never returns
  credentials or auth keys.
- Switching provider is admin-only via `PATCH /api/whatsapp/config`
  `{ provider: 'baileys' | 'cloud_api' }`. Switching to `baileys`
  creates the config row if needed and keeps stored Meta credentials for
  rollback; switching back to `cloud_api` requires stored Meta
  credentials and best-effort disconnects the worker session (falling
  back to marking the session row `disconnected` if the worker is down).
- One session per account (`whatsapp_config.account_id` is unique);
  history sync, groups, status broadcasts and newsletters stay out of
  scope.

## Session lifecycle and disconnect codes

`disconnected → pairing → connecting → connected → reconnecting →
connected`, with terminal/attention states `logged_out`, `banned`,
`conflict`, `error`.

| Code | Meaning | Action (implemented in `worker/session.ts`) |
| --- | --- | --- |
| `401 loggedOut` | Session unlinked from the phone / creds invalid | Stop reconnect, clear auth state, mark `logged_out`, prompt a new QR |
| `403 forbidden` | Number banned/blocked | Stop reconnect, mark `banned`, show guidance |
| `411 multideviceMismatch` | Multi-device protocol mismatch | Stop, mark `error` with upgrade guidance; update the Baileys dependency/client version |
| `440 connectionReplaced` | Another socket connected with the same session | Stop this socket, mark `conflict`; check the single-socket lease |
| `515 restartRequired` | Server asks for a restart after pairing/init | Restart the socket once with backoff |
| `408` / `428` / `500` / `503` | Transient / timeout / rate / upstream | Reconnect with exponential backoff + jitter, capped attempts, then `error` |
| `passkeyRequired` | WhatsApp requires a passkey | Stop, mark `error` with guidance |

Manual disconnect keeps credentials and ignores the resulting close event;
logout clears auth state and identity. Sessions that were
`connected`/`reconnecting`/`connecting` are resumed on worker boot
(`resumeAll`); a missing auth state marks the row `logged_out` with a
"pair this number again" error. Leases are renewed by a heartbeat; a
lease lost to another worker stops the local session.

## Outbound queue (foundation)

`whatsapp_outbound_queue` (migration 078) is consumed by the worker:
claim with a lease, pace per account, send text and reactions through
the session manager, complete as `sent` with the provider result,
requeue retryable failures with exponential backoff, or fail terminal
errors / exhausted attempts. Media, template and interactive rows are
marked `failed` with an unsupported message until their phases land.
Broadcast enqueueing itself is Phase 4; the queue is ready.

## Manual verification checklist (live deployment)

These require a deployed worker, a Supabase project with migrations
applied and a real WhatsApp number; they are not covered by CI.

1. **Boot** — `docker compose --env-file .env.local up --build -d`;
   `docker compose ps` shows `app` and `worker` healthy; the worker logs
   `worker started` with the auth-store backend; no secret or QR appears
   in logs.
2. **Internal auth** — from inside the network,
   `curl -H "Authorization: Bearer $WHATSAPP_WORKER_SECRET"
   http://worker:3100/health` returns 200; without the header it returns
   401. Port 3100 is not reachable from the host/public network.
3. **Provider switch** — as an admin, Settings → WhatsApp → WhatsApp Web
   (or `PATCH /api/whatsapp/config {"provider":"baileys"}`) switches the
   account; a non-admin gets 403.
4. **QR pairing** — click Connect; a QR appears with a countdown; scan
   it on the phone (WhatsApp → Linked devices). Status moves
   `pairing → connecting → connected`, the phone number/name appear, and
   the row in `whatsapp_sessions` is `connected` with `me_jid` set. No
   `qr` value is stored in any table or log line.
5. **Inbound text** — send a WhatsApp message from another phone; it
   appears in the inbox (contact/conversation resolved, unread bumped),
   and the worker log shows the event forwarded without the message
   body.
6. **Outbound text** — reply from the composer (and via
   `POST /api/v1/messages` with an API key); the message arrives on the
   phone, the row stores `provider = 'baileys'` and
   `whatsapp_message_key`. Reactions and typing indicators work from
   the inbox.
7. **Unsupported paths** — sending media/template/interactive from a
   Baileys account returns a clear "not available yet" error (501),
   not a Meta call.
8. **Restart reconnect** — restart the worker container; the session
   resumes automatically from the auth store and status returns to
   `connected` without a new QR.
9. **Disconnect / logout** — Disconnect marks `disconnected` and keeps
   credentials (Connect pairs/connects again without QR if still linked);
   Logout clears auth state, marks `logged_out` and Connect shows a new
   QR.
10. **Conflict handling** — connect the same number with a second
    worker/session; one side receives `440` and stops as `conflict`
    instead of fighting for the socket. Unlink the device from the phone
    to see `401` clear auth state and prompt a new QR.
11. **Embedded fallback** (optional) — on a single replica with
    `ENABLE_EMBEDDED_WHATSAPP_WORKER=true` and no `WHATSAPP_WORKER_URL`,
    health reports `embedded: true` and pairing/send/receive work the
    same way.

## Planned for later phases

- **Inbound media, non-text content and contacts identity (Phase 3):**
  download inbound media to the private `chat-media` bucket at ingest
  (mandatory for Baileys, since message keys are the only way to decrypt
  later), map all message types, store full JID/LID identity on
  contacts. Phase 2 normalizes text and inserts placeholders for
  non-text; LID-only senders are keyed on their full LID JID in
  `wa_user_id`.
- **Templates and interactive messages (Phase 3/4):** local templates in
  `message_templates` without Meta approval, rendered to text/media/
  interactive content; native interactive payloads where supported,
  numbered-text fallback otherwise. The 24-hour timer/template gate
  stays as a product/compliance guardrail.
- **Broadcast enqueueing (Phase 4):** dashboard/API/resume broadcasts
  for Baileys accounts enqueue into `whatsapp_outbound_queue` and the
  browser polls status instead of driving batches. Existing broadcast
  tables, wizard, statuses, resume endpoint and public API/MCP contracts
  stay unchanged.

## Dependency pinning and upgrade cadence

- `baileys` is pinned to an exact version (currently `7.4.0`) — never a
  caret range. `qrcode` and `pg` are exact-pinned too.
- CI runs `npm audit --omit=dev --audit-level=high`; a high-severity
  production advisory fails the build.
- Review Baileys releases and security advisories regularly (six
  advisories were published in December 2026 alone). Upgrade cadence:
  1. Read the Baileys release notes and advisory list.
  2. Bump the exact pin and update `package-lock.json` (`npm ci` must stay
     clean and the audit job green).
  3. Run lint, typecheck, unit tests and build; then smoke-test pairing,
     text send/receive, receipts and reconnection on the test number.
  4. Deploy to the test account first; roll back by pinning the previous
     version (auth state schema changes, if any, must be handled before
     rolling back).

## Troubleshooting

- **QR expired / keeps refreshing** — restart the pairing from Settings →
  WhatsApp; make sure only one worker instance owns the account.
- **`logged_out` after a phone update** — the phone unlinked the device;
  connect again and scan a new QR.
- **`conflict` (440)** — another process or device is using the same
  session. Check that the embedded worker is not running alongside the
  worker service, and that only one replica holds the account lease.
- **`banned` (403)** — stop using the number for automation and review
  pacing; contact WhatsApp support if the number was blocked in error.
- **Worker cannot start** — verify `SUPABASE_DB_URL` (if the Postgres
  auth store is used) or `ENCRYPTION_KEY`/`ENCRYPTION_KEYS` (fallback),
  `WHATSAPP_WORKER_SECRET` (min 16 chars) on both services,
  `WHATSAPP_APP_URL` in dedicated mode, and the worker `/health`
  endpoint on the internal network.
- **Session action returns 202 `queued: true`** — the worker was
  unreachable; the command row stays pending and executes on the
  worker's next poll once it is back. Check worker logs and the Compose
  network.
- **Sends fail with `whatsapp_provider_unavailable`** — the app cannot
  reach the worker or `WHATSAPP_WORKER_URL`/`WHATSAPP_WORKER_SECRET` are
  missing; check the worker service and the app's env. Media/template/
  interactive sends over Baileys fail with `baileys_unsupported` (501)
  until their phases land — use the Cloud API provider for those.
