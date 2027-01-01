# WhatsApp Web (Baileys) provider

> **Status — Phases 1–4 implemented.** The worker service, session
> manager, auth-state store, QR pairing, admin session API/UI, shared
> inbound pipeline, identity helpers, local templates, the provider-aware
> 24-hour guardrail and the app-side broadcast queue are in the
> repository. The Cloud API remains the default and every existing
> account keeps working unchanged.
>
> **Wiring status:** text send/receive, outbound reactions and typing
> work end to end over WhatsApp Web. Inbound reactions/receipts, media
> persistence, template rendering and interactive helpers are implemented
> and unit-tested, but the post-merge wiring pass still has to connect
> them to the worker's event normalizer / outbound queue and to
> `transport-baileys.ts` (see
> [Wiring status](#wiring-status-after-phases-14)). Until that lands,
> media, template and interactive sends over Baileys fail with a typed
> `baileys_unsupported` (501) error rather than silently falling back to
> Meta.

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
  separate **Dependency audit (production)** job for both the root app
  and the published `mcp-server` package. The worker is bundled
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
  - `079_whatsapp_templates_local.sql` — `message_templates.source`
    (`meta` default / `local`, CHECK) and
    `whatsapp_config.enforce_24h_window` (boolean, default true; member
    read grant, service-role write).
  - `080_messages_provider_key.sql` — `messages.provider` and
    `messages.whatsapp_message_key` (Baileys key JSONB) plus a partial
    expression index.
  - `081_contacts_jid_lid.sql` — `contacts.wa_jid` / `contacts.wa_lid`
    with per-account partial unique indexes.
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
  through the worker's internal RPC (with quoted-message keys for
  replies). Media, template and interactive methods currently throw
  `BaileysUnsupportedError` (HTTP 501, `baileys_unsupported`) — never a
  silent Meta fallback.
- **Identity (Phase 3)** — `src/lib/whatsapp/jid.ts` (PN/LID parsing,
  `areJidsSameUser`, target resolution), `wa-identity.ts` (contact
  send-target resolution: phone → PN JID → stored LID), `phone-utils.ts`
  JID helpers, and `inbound-pipeline.ts` contact resolution by
  `wa_jid` / `wa_lid` with write-back on match (Cloud API rows never
  write those columns).
- **Message keys, status and interactive helpers (Phase 3)** —
  `message-keys.ts` (Baileys key lookup for replies/reactions/quotes),
  `baileys-status.ts` (message status + receipt normalization onto the
  existing status ladder), `baileys-interactive.ts` (native
  reply-buttons/list payloads, localized numbered-text fallback, inbound
  button/list/numeric reply normalization), `baileys-errors.ts`
  (send/disconnect/rate-limit errors → `error_code`/`error_title`/
  `error_details` + actionable explanation), `interactive-limits.ts`
  (provider-neutral limits).
- **Media helpers (Phase 3)** — `baileys-media.ts` (MIME allow-list,
  16 MB cap, deterministic object names, placeholders) and
  `worker/media.ts` (download + decrypt via `downloadMediaMessage`,
  upload to private `chat-media/account-<id>/inbound/`, placeholder with
  reason on failure).
- **Local templates (Phase 4)** — `template-render.ts` renders a
  `message_templates` row + params into media/text/buttons parts
  (quick-reply buttons native when they fit the limits, otherwise a
  localized numbered-text fallback; URL/phone/copy buttons appended as
  text lines). Template routes are provider-aware: for `baileys`
  accounts submit/edit/delete store `source = 'local'` rows as
  `APPROVED` with no Meta calls, sync is a no-op, and the manager /
  picker / broadcast wizard switch to local-mode copy. Cloud API
  accounts keep the Meta lifecycle unchanged.
- **24-hour guardrail (Phase 4)** — `session-window.ts` centralizes the
  customer-service window; enforced by default for both providers,
  per-account off switch `whatsapp_config.enforce_24h_window` (admin
  `PATCH /api/whatsapp/provider`) and global kill switch
  `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off`. The inbox timer/template
  gate and composer honour it.
- **Broadcast queue (Phase 4)** — `broadcast-queue.ts` builds queue
  payloads (rendered template snapshot, sanitized params, idempotency
  key) and writes `whatsapp_outbound_queue` rows. For `baileys` accounts
  `POST /api/whatsapp/broadcast` and `/resume` enqueue recipients and
  return `202` (`/resume` with scope `failed` / `cancelled` re-queues
  those recipients); `POST /api/whatsapp/broadcast/{id}/queue` enqueues
  the broadcast's pending recipients (idempotent, capped per call) and
  `GET` reports queue depth and recipient counts; the wizard hook and
  broadcast detail page poll the queue instead of driving browser
  batches. Cloud API accounts keep the existing browser/Meta path.
  `src/app/api/whatsapp/provider` exposes `{provider, local_templates,
  enforce_24h_window}` (member read; admin PATCH).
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
    The full Baileys → normalized-event translation (media, reactions,
    receipts, interactive replies, quotes) lives in
    `src/lib/whatsapp/baileys-events.ts` + `baileys-status.ts` and is
    ready to replace this text-only path in the wiring pass.
  - `event-forwarder.ts` — retrying HTTP sink to the app; embedded mode
    uses a direct pipeline sink.
  - `command-consumer.ts` — claims `whatsapp_session_commands` rows
    atomically and executes them; also used by the internal RPC so a
    command runs at most once.
  - `outbound-queue.ts` + `pacer.ts` — claims `whatsapp_outbound_queue`
    rows with a lease, paces per account (token bucket), sends text and
    reactions, marks other kinds failed as unsupported, requeues
    retryable failures with exponential backoff and fails terminal
    errors/exhausted attempts. Template queue rows produced by the Phase
    4 broadcast enqueue are picked up once the wiring pass renders and
    dispatches them (`template-render.ts`).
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
`077_whatsapp_auth_state.sql`, `078_whatsapp_commands_queue.sql`,
`079_whatsapp_templates_local.sql`, `080_messages_provider_key.sql` and
`081_contacts_jid_lid.sql`. All are additive and idempotent. The new
code reads/writes the new tables and columns, so they must exist first.
The migrations are verified by replaying every migration on a clean
Postgres 16 database and by the CI SQL checks.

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
| `WHATSAPP_ENFORCE_24H_WINDOW` | Global kill switch for the 24-hour customer-service guardrail (`false`/`0`/`off` disables it for every account; default enforced) |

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
  dedicated `whatsapp_auth` schema, reached through `SUPABASE_DB_URL`.
  Migration 077 creates the schema, revokes it from `PUBLIC`, `anon`
  and `authenticated` (so PostgREST never exposes it), and grants
  `USAGE, CREATE` to a restricted `wacrm_worker` role — created
  `NOLOGIN`, so connect with a login role that is a member of it (or
  the role in `SUPABASE_DB_URL`). The worker connects with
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

## Templates, interactive messages and the 24-hour window

- **Local templates.** For `baileys` accounts the template library is
  local: `POST /api/whatsapp/templates/submit` validates against the
  product limits (no Meta review-only fields), inserts
  `source = 'local'`, `status = 'APPROVED'`, `meta_template_id = null`
  and never calls Meta; `PATCH`/`DELETE` edit the local row; `sync` is a
  200 no-op. The table, picker, broadcast/automation/flow/API/MCP
  contracts and `UNIQUE(account_id, name, language)` are unchanged.
  Cloud API accounts keep the Meta submit/sync/approval lifecycle.
- **Renderer.** `template-render.ts` turns a template row + params into
  media/text/buttons parts: header text/media, substituted body,
  footer, quick-reply buttons native when they fit the interactive
  limits (≤3, ≤20-char labels, body ≤1024, no media header) and a
  localized numbered-text fallback otherwise; URL/phone/copy-code
  buttons become text lines. Broadcast queue payloads carry a rendered
  template snapshot; `transport-baileys.sendTemplate` will use the same
  renderer in the wiring pass.
- **Interactive messages.** The stored `InteractiveMessagePayload` and
  its limits are unchanged (`interactive-limits.ts`). Native Baileys
  reply-buttons/list content, numbered-text fallback and inbound
  response normalization (`buttonsResponseMessage`,
  `listResponseMessage`, `templateButtonReplyMessage`, numeric replies)
  live in `baileys-interactive.ts`, producing the same
  `interactive_reply_id` / `content_text` the Cloud API webhook
  produces so flows `collect_input`, automations `wait_for_reply` and
  the inbox render unchanged once wired into the worker normalizer
  (see [Wiring status](#wiring-status-after-phases-14)).
- **24-hour guardrail.** WhatsApp Web has no Meta-enforced
  customer-service window; wacrm keeps its existing 24-hour timer and
  template gate as a configurable product guardrail for both providers
  (default enforced). `whatsapp_config.enforce_24h_window` (admin
  `PATCH /api/whatsapp/provider`) and the global
  `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off` can turn it off per account
  or deployment. The inbox shows a guardrail-off badge and
  provider-aware copy.
- **Inbound media.** Baileys media is encrypted inside the message and
  downloadable only with its keys, so persistence at ingest is
  mandatory for Baileys accounts (`worker/media.ts` → private
  `chat-media/account-<id>/inbound/`, deterministic names, 16 MB cap and
  MIME allow-list, readable placeholder + `error_*` columns on failure).
  `mirror_inbound_media` remains a Cloud API toggle; the Baileys path
  always stores the file and serves it through the existing
  `/api/media/...` proxy. The downloader is implemented and unit-tested;
  the worker's text-only event normalizer starts calling it in the
  wiring pass (see [Wiring status](#wiring-status-after-phases-14)).

## Broadcasts over the queue

For `baileys` accounts the browser no longer drives batches:

- `POST /api/whatsapp/broadcast` and
  `POST /api/whatsapp/broadcast/{id}/resume` enqueue the recipients into
  `whatsapp_outbound_queue` (idempotency key
  `broadcast:<broadcastId>:<recipientId>`) and return `202` with queued
  counts. `POST /api/whatsapp/broadcast/{id}/queue` enqueues the
  broadcast's pending recipients (idempotent, capped per call;
  un-sendable phones are stamped failed); `GET` returns queue depth and
  recipient counts. Re-queuing failed or cancelled recipients goes
  through `/resume` with `scope: 'failed' | 'cancelled'`.
- The worker's outbound queue claims rows with a lease, paces per
  account (`WHATSAPP_SEND_RATE_PER_SEC` / `WHATSAPP_SEND_BURST`),
  retries retryable failures with exponential backoff and fails
  terminal errors. The queue currently executes text and reaction rows;
  the wiring pass adds the template renderer and broadcast-recipient /
  aggregate count updates for template rows.
- The wizard hook and broadcast detail page poll queue progress; the
  broadcast tables, wizard, statuses, resume endpoint and public
  API/MCP contracts stay unchanged. Cloud API accounts keep the
  existing browser-batch / `after()` fan-out.

## Wiring status after Phases 1–4

The following pieces are implemented and unit-tested but need the
post-merge wiring pass before they work end to end on a live number:

1. **Worker inbound normalizer** — `worker/event-normalizer.ts` is
   text-only (non-text becomes a placeholder). Replace it with the full
   translation in `src/lib/whatsapp/baileys-events.ts` +
   `baileys-status.ts`, persisting media first with `worker/media.ts`.
2. **Worker outbound queue** — add template rows (render with
   `template-render.ts`, dispatch parts, update `broadcast_recipients`
   and call `finalizeBroadcastStatus`) and media/interactive kinds;
   text and reactions already work.
3. **`transport-baileys.ts`** — wire `sendMedia`, `sendTemplate`
   (via `template-render.ts`), `sendInteractiveButtons` and
   `sendInteractiveList` (via `baileys-interactive.ts`) through the
   worker RPC; today they throw `BaileysUnsupportedError` (501).
4. **Worker session** — expose the matching `sendMedia` / template /
   interactive primitives on `BaileysSession`.

Everything else — pairing, text send/receive, outbound reactions and
typing, identity write-back, local template CRUD/UI, the 24-hour
guardrail, the app-side broadcast enqueue/polling, and the Cloud API
paths — is wired today.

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
7. **Unsupported paths (before the wiring pass)** — sending media /
   template / interactive from a Baileys account returns a clear
   "not available yet" error (501), not a Meta call. After the wiring
   pass, run the media, template, interactive and broadcast checks in
   the [verification doc](./whatsapp-web-baileys-verification.md) and
   the rollout soak checklist instead.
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
12. **Local templates** — on a Baileys account create a template in
    Settings → Templates (text/image header, variables, quick replies):
    it is saved `Active` (`source = local`) with no Meta call, appears in
    the picker, and the template manager hides Meta-only fields and
    sync.
13. **24-hour guardrail** — the inbox timer/template gate is enforced by
    default; an admin can turn it off for the account
    (`PATCH /api/whatsapp/provider {"enforce_24h_window": false}`) or
    the deployment with `WHATSAPP_ENFORCE_24H_WINDOW=false`, after which
    the composer stays enabled and shows the guardrail-off badge.
14. **Broadcast enqueue** — start a broadcast on a Baileys account; the
    API returns `202` with queued counts, the recipients land in
    `whatsapp_outbound_queue`, and the detail page polls queue status.
    Template dispatch itself completes with the wiring pass (step 2
    above).

## Verification and rollout

- **Automated:** `npm test` (unit/route/SQL-adjacent tests), `npm run
  typecheck`, `npm run lint`, `npm run build`, `npm run worker:build`
  (the esbuild worker bundle), the CI **Dependency audit (production)**
  job (root app + `mcp-server`), and the `supabase/ci/*.sql` checks run
  by the Migrations workflow.
- **Live verification harness:** `npm run verify:whatsapp-web` checks
  app/worker health, schema facts for migrations `075`–`081`, per-account
  session status and an optional guarded API v1 smoke send. See
  [docs/whatsapp-web-baileys-verification.md](./whatsapp-web-baileys-verification.md)
  for the audit §8.1 coverage matrix and the harness options.
- **Rollout and rollback:** staged rollout stages, the soak checklist
  (S1–S34), the rollback drill (flip `provider` back to `cloud_api`),
  monitoring queries and the Meta-sunset criteria live in
  [docs/whatsapp-web-baileys-rollout.md](./whatsapp-web-baileys-rollout.md)
  and the short
  [quick-start](./whatsapp-web-baileys-quickstart.md).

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
  missing; check the worker service and the app's env.
- **`whatsapp_not_connected` (503)** — the session is not connected
  (disconnected, pairing, logged out, banned or in conflict); check the
  session status panel or `whatsapp_sessions`.
- **`baileys_unsupported` (501)** — media, template or interactive
  sends over Baileys before the wiring pass described above; use the
  Cloud API provider until then.
- **`baileys_error` (400/409/502)** — the worker rejected the send; 409
  means another worker holds the session lease, 400 a bad request. The
  error details and `baileys-errors.ts` explain the provider code.
