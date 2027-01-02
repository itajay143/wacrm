# WhatsApp Web (Baileys) provider

> **Status — WhatsApp Web is the only WhatsApp transport.** The Meta
> Cloud API provider, its schema, tooling and compatibility routes have
> been removed. The worker service, session manager, auth-state store,
> QR pairing, admin session API/UI, shared inbound pipeline, identity
> helpers, media persistence, local templates, interactive messages,
> the 24-hour guardrail, the broadcast queue and worker-side template
> dispatch are connected end to end. See the
> [Cloud API removal notes](./whatsapp-web-baileys-cloud-api-removal.md)
> for what was removed and the final schema.

wacrm runs a WhatsApp number through **WhatsApp Web via
[Baileys](https://github.com/WhiskeySockets/Baileys)**. Every account
uses the Baileys transport; there is no provider selection and no Cloud
API fallback.

## Risk: Baileys is unofficial

Baileys is a reverse-engineered WhatsApp Web multi-device client. It is
**not** an official WhatsApp/Meta API. WhatsApp can change the protocol,
rate-limit, or ban a number that uses it. The risks and the mitigations
are accepted product decisions:

- **Conservative pacing** — no browser-driven bulk fan-out over a Web
  session; queued sends go through the worker's token-bucket pacer.
- **Stop on terminal errors** — `401 loggedOut`, `403 forbidden`,
  `411 multideviceMismatch` and `440 connectionReplaced` stop the
  session instead of retrying.
- **Single socket per account** — a database lease guarantees only one
  worker holds a session at a time.

Read the [WhatsApp Business Terms](https://business.whatsapp.com/policy)
before enabling the provider on a production number.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Settings / Inbox / Broadcasts]
  end
  subgraph Next["Next.js app (port 3000)"]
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
  and the published `mcp-server` package. The worker is bundled with
  `esbuild` (`npm run worker:build` → `dist/worker/index.mjs`, npm
  packages external).
- **Schema** — final Baileys-only schema (migrations `001`–`089` plus
  `092`–`099`, 95 files). The WhatsApp-specific migrations are:
  - `075`–`081` — sessions, auth-state stores, command/outbound queues,
    local template guardrail, Baileys message keys and contact
    `wa_jid`/`wa_lid`.
  - `082`–`089` — API-key hash hiding, contact/reply fixes, worker
    reliability, broadcast cancellation, contact identity map, queue
    links/kinds, durable inbound events/message cache/pending reactions,
    and message parts.
  - `092` — dashboard cancelled KPIs; `093` — resolved template text
    header on messages.
  - `094_whatsapp_cloud_api_removal.sql` — final consolidation: drops
    all Meta-only columns, the `provider` discriminators
    (`whatsapp_config`, `messages`, `whatsapp_sessions`) and
    `message_templates.source` plus Meta lifecycle columns/indexes/
    checks; sets `message_templates.status` DEFAULT `APPROVED`; and
    recreates `dashboard_overview` so `setup.whatsappConnected` reads
    `whatsapp_sessions.status = 'connected'`. Idempotent; fresh
    databases replay `001` → `099`.
  - `095_broadcast_inbox_messages.sql` — broadcast messages in the
    Inbox: `messages.broadcast_id` / `broadcast_recipient_id` links
    (unique per recipient), a same-account link trigger, and the
    `record_broadcast_message` security-definer RPC (service_role only)
    that finds or creates the recipient's conversation, inserts the
    message row idempotently, updates the preview and applies parked
    status receipts. Idempotent.
  - `096_message_cache_retention.sql` — protocol-cache retention:
    `whatsapp_message_cache.from_me` / `participant` key metadata and
    the `put_whatsapp_message_cache` security-definer RPC (service_role
    only) that upserts one row and prunes that account's expired rows
    and rows beyond the row/byte caps in the same call. Idempotent.
  - `097_remove_legacy_bsuid.sql` — Phase 22.3 contact identity: drops
    the obsolete Meta BSUID columns/index, alias kind and helper
    branches. Idempotent.
  - `098_performance_indexes.sql` — Phase 23.4: ordered-pagination
    composite indexes for messages, conversations, contacts and
    broadcasts, and drops three superseded indexes. Idempotent; see
    [performance.md](./performance.md).
  - `099_outbound_queue_legacy_kinds_cleanup.sql` — Phase 30: removes
    historical terminal `media`/`interactive` queue rows and validates
    the narrowed `whatsapp_outbound_queue_kind_check` on every database.
    Idempotent.
  All migrations are verified by replaying every file on a clean
  Postgres 16 database and by the `supabase/ci/*.sql` checks.
- **Shared inbound pipeline** — `src/lib/whatsapp/inbound-pipeline.ts`
  owns contact/conversation resolution, reactions, idempotent message
  insert, unread bump, broadcast-reply flagging, flows, automations, AI
  auto-reply and public webhooks. `src/lib/whatsapp/events.ts` defines
  the provider-neutral `NormalizedInboundEvent` shapes. The worker's
  `POST /api/internal/whatsapp/events` route authenticates with the
  shared secret and feeds the pipeline.
- **Transport abstraction** — `src/lib/whatsapp/transport.ts` defines
  `WhatsAppTransport` and `getTransport(accountId, options)`.
  `transport-baileys.ts` sends text, media, templates, interactive
  buttons/lists, reactions and typing through the worker's internal RPC
  (with quoted-message keys for replies). A worker `unsupported` error
  maps to `baileys_unsupported` (501); the only remaining `unsupported`
  path is a queued broadcast row of kind `media` or `interactive` (the
  app only enqueues template/text rows today).
- **Identity** — `src/lib/whatsapp/jid.ts` (PN/LID parsing,
  `areJidsSameUser`, target resolution), `wa-identity.ts` (contact
  send-target resolution: phone → PN JID → stored LID), `phone-utils.ts`
  JID helpers, and `src/lib/contacts/identity.ts` (canonical phone /
  PN JID / LID identities, account-scoped alias resolution
  through `contact_identities`, persisted LID ↔ PN mappings, and
  transactional auto-merge of distinct matched contacts via
  `merge_contacts`). Inbound deliveries enrich from known LID mappings,
  record new mappings, fill only blank identity columns, register
  aliases, and merge a legacy phone contact with a LID contact without
  losing conversations, messages, notes, tags, deals, automations or
  aliases.
- **Message keys, status and interactive helpers** — `message-keys.ts`
  (Baileys key lookup for replies/reactions/quotes), `baileys-status.ts`
  (message status + receipt normalization onto the existing status
  ladder), `baileys-interactive.ts` (native reply-buttons/list payloads,
  localized numbered-text fallback, inbound button/list/numeric reply
  normalization), `baileys-errors.ts` (send/disconnect/rate-limit errors
  → `error_code`/`error_title`/`error_details` + actionable
  explanation), `interactive-limits.ts` (product limits).
- **Media helpers** — `baileys-media.ts` (MIME allow-list, 16 MB cap,
  deterministic object names, placeholders) and `worker/media.ts`
  (download + decrypt via `downloadMediaMessage`, upload to private
  `chat-media/account-<id>/inbound/`, placeholder with reason on
  failure). Media is served through `/api/media/...`; the legacy
  `/api/whatsapp/media/[mediaId]` route is gone.
- **Local templates** — `template-render.ts` renders a
  `message_templates` row + params into media/text/buttons parts
  (quick-reply buttons native when they fit the limits, otherwise a
  localized numbered-text fallback; URL/phone/copy buttons appended as
  text lines). Template routes save local rows as `APPROVED` with no
  Meta calls; the manager, picker and broadcast wizard use local-mode
  copy. There is no Meta submission, sync or approval lifecycle.
- **24-hour guardrail** — `session-window.ts` centralizes the
  customer-service window; enforced by default, with a per-account off
  switch `whatsapp_config.enforce_24h_window` (admin
  `PATCH /api/whatsapp/config`) and global kill switch
  `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off`. The inbox timer/template
  gate and composer honour it.
- **Broadcast queue** — `broadcast-queue.ts` builds queue payloads
  (rendered template snapshot, sanitized params, idempotency key) and
  writes `whatsapp_outbound_queue` rows.
  `POST /api/whatsapp/broadcast` and `/resume` enqueue recipients and
  return `202` (`/resume` accepts `scope: 'pending' | 'failed' | 'all'`
  and rejects any other value with 400 `invalid_scope`; `force: true`
  cancels active queue rows for the broadcast before re-queuing);
  `POST /api/whatsapp/broadcast/{id}/queue` enqueues the broadcast's
  pending recipients (idempotent, at most 5,000 per call; the wizard
  hook keeps paging `POST /queue` while the response reports
  `remaining > 0`, up to 200 pages, and the detail page's resume action
  repeats the call) and `GET` reports queue depth and recipient counts.
  Both enqueue paths resolve each recipient through
  `resolveBaileysSendTarget`, so LID-only contacts (`wa_lid`) are
  accepted as well as phone numbers; a recipient with neither a valid
  phone nor a WhatsApp address is stamped `failed`. The wizard hook and
  broadcast detail page poll the queue instead of driving browser
  batches.
  `POST /api/whatsapp/broadcast/{id}/cancel` cancels an active or queued
  broadcast atomically (pending recipients and active queue rows become
  `cancelled`; idempotent; finished broadcasts return 409
  `not_cancellable`; cancelled broadcasts cannot be resumed or
  force-resumed).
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
  - `event-normalizer.ts` — delegates to the shared Baileys normalizers
    in `src/lib/whatsapp/baileys-events.ts` + `baileys-status.ts`:
    inbound text, media placeholders + download persistence, reactions,
    receipts/status ladder, interactive replies + numbered fallback,
    quotes, PN/LID identities; ignores `fromMe`, groups, broadcasts,
    newsletters.
  - `event-forwarder.ts` — shared `EventSink` contract and
    `parseFailedEntries` for partial acks. Production delivery lives in
    `durable-event-sink.ts`: write-ahead local spool +
    `whatsapp_inbound_events` outbox + authenticated HTTP delivery
    (`createHttpDeliverer`), or the direct pipeline deliverer
    (`createDirectDeliverer`) in embedded mode.
  - `command-consumer.ts` — claims `whatsapp_session_commands` rows
    atomically and executes them; also used by the internal RPC so a
    command runs at most once.
  - `outbound-queue.ts` + `pacer.ts` — claims `whatsapp_outbound_queue`
    rows with a lease, paces per account (token bucket), sends text,
    reaction and template rows (template rows render via
    `template-render.ts`, record the broadcast message row in the
    contact's conversation via `broadcast-message.ts`, update
    `broadcast_recipients` and finalize the broadcast), fails any
    unexpected kind as unsupported (migrations 087/099 restrict the
    column to `text`/`template`/`reaction`), requeues
    retryable failures with exponential backoff, penalizes the pacer on
    rate limits and fails terminal errors/exhausted attempts. A row that
    cannot send because the session is disconnected (`not_connected`) is
    deferred with backoff without consuming an attempt or failing the
    recipient; it stays pending until the session reconnects (or the
    broadcast is force-resumed/cancelled). After 15 minutes of deferral
    the worker logs `outbound queue row stalled while session is
    disconnected` (one warning per retry backoff) so a long disconnect
    is visible in the logs; the broadcast detail page's force-resume and
    cancel actions remain the operator controls.
  - `internal-server.ts` — authenticated internal HTTP server.
  - `runtime.ts`, `index.ts`, `embedded.ts` — shared runtime assembly,
    standalone entry with graceful shutdown (releases leases), embedded
    fallback.
- **App-side session API/UI** — admin-only routes
  `POST /api/whatsapp/session/{connect,disconnect,logout,restart}` and
  `GET /api/whatsapp/session/status`; `GET/PATCH/DELETE
  /api/whatsapp/config` reports session state and toggles the 24-hour
  guardrail (`PATCH` accepts only `{ enforce_24h_window: boolean }`);
  `src/hooks/use-whatsapp-session.ts` polls status (2 s while active,
  5 s idle); `whatsapp-connect.tsx` renders the QR with a countdown,
  status, actions and diagnostics; `whatsapp-config.tsx` shows the
  session panel plus the guardrail toggle. Translations exist in `en`,
  `es`, `ko`, `pt`.
- **Docs** — this page and `docs/docker.md`.

### Migrations for existing deployments

Apply every pending file in `supabase/migrations/` in numeric order
before restarting on this version (the full set is `001`–`089` plus
`092`–`099`; see the [quick-start](./whatsapp-web-baileys-quickstart.md)
for the checklist). All files are idempotent. A fresh database can
replay `001` → `099` directly; there are no Cloud API data-migration or
media-backfill scripts.

## Worker deployment

The dedicated worker is a second container from the same repository
(`Dockerfile` target `worker`, `CMD node dist/worker/index.mjs`,
`EXPOSE 3100`). `docker-compose.yml` runs it as the `worker` service on
the internal Compose network with **no published ports**, depending on
the app's healthcheck. The app and worker talk over the internal network
only:

- App → worker (`{WHATSAPP_WORKER_URL}`):
  - `GET /health` — worker id, auth-store backend, embedded flag,
    in-memory session count, per-account `sessionSummaries` (status,
    phone, push name, last disconnect code/error — no secrets), `queue`
    counts (`queued`, `processing`, `failed`, `oldestQueuedAgeMs` or
    `null` when unavailable) and uptime.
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
| `WHATSAPP_MESSAGE_CACHE_TTL_HOURS` | Persistent message-cache row TTL in hours (default 168, 1–8760) |
| `WHATSAPP_MESSAGE_CACHE_MAX_ROWS` | Per-account message-cache row cap (default 2000, 10–100000) |
| `WHATSAPP_MESSAGE_CACHE_MAX_BYTES` | Per-account message-cache byte cap (default 26214400 = 25 MiB) |
| `WHATSAPP_MESSAGE_CACHE_MEMORY_MAX` | In-memory `getMessage` cache entries per session (default 500, 50–10000) |
| `WHATSAPP_MESSAGE_CACHE_CLEANUP_MS` | Message-cache cleanup interval in ms (default 300000) |
| `WHATSAPP_MEDIA_CONCURRENCY` | Bounded parallel inbound media downloads (default 3, 1–4) |
| `WHATSAPP_PENDING_REACTION_SWEEP_MS` | Pending-reaction reconcile/cleanup sweep interval in ms (default 60000) |
| `WHATSAPP_SEND_RATE_PER_SEC`, `WHATSAPP_SEND_BURST` | Per-account pacing for the outbound queue (default 1/s, burst 3) |
| `WHATSAPP_ENFORCE_24H_WINDOW` | Global kill switch for the 24-hour guardrail (`false`/`0`/`off` disables it for every account; default enforced) |

Cloud API environment variables were removed from `.env.example`, CI
and the test suite; the Baileys-only stack needs none of them.

### Embedded single-process mode

For hosts that cannot run a second container, set
`ENABLE_EMBEDDED_WHATSAPP_WORKER=true` on the app. `instrumentation.ts`
(edge-safe) imports `instrumentation-node.ts`, which starts the same
runtime inside the Next.js server with the durable inbound-event sink
(`whatsapp_inbound_events` outbox + in-process delivery, no HTTP
callback) and listens on `127.0.0.1:WHATSAPP_WORKER_PORT`. The app's
worker client defaults to that URL when `WHATSAPP_WORKER_URL` is unset.
Use it with **one app replica only**: the DB lease still prevents
double sockets, but a second replica would only add contention. Prefer
the dedicated worker service in production. On SIGTERM/SIGINT,
`instrumentation-node.ts` installs shutdown hooks that call
`stopEmbeddedWorker()`: sockets are closed without logging out, queued
events flush (bounded to 10 s) and session leases are released, so the
next start reconnects without a new QR. Compose gives the app 30 s
(`stop_grace_period`) for this. In Compose embedded mode (app only, no
`worker` service) set `WHATSAPP_WORKER_URL=http://127.0.0.1:3100`
because the Compose app service pins the internal worker URL to
`http://worker:3100`, which does not resolve without the worker
container.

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
- `PATCH /api/whatsapp/config` is admin-only and accepts only
  `{ enforce_24h_window: boolean }`; it creates the config row if needed.
  `DELETE /api/whatsapp/config` removes the row and stops the session.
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

- **Local templates.** The template library is local:
  `POST /api/whatsapp/templates/submit` validates against the product
  limits and inserts `status = 'APPROVED'`; `PATCH`/`DELETE` edit the
  local row. The table, picker, broadcast/automation/flow/API/MCP
  contracts and `UNIQUE(account_id, name, language)` are unchanged.
  Migration 094 drops the Meta lifecycle columns and `source`
  discriminator; local templates are active immediately.
- **Renderer.** `template-render.ts` turns a template row + params into
  media/text/buttons parts: header text/media, substituted body,
  footer, quick-reply buttons native when they fit the interactive
  limits (≤3, ≤20-char labels, body ≤1024, no media header) and a
  localized numbered-text fallback otherwise; URL/phone/copy-code
  buttons become text lines. Broadcast queue payloads carry a rendered
  template snapshot; both `transport-baileys.sendTemplate` and the
  worker's template queue dispatch use the same renderer.
- **Interactive messages.** The stored `InteractiveMessagePayload` and
  its limits are unchanged (`interactive-limits.ts`). Native Baileys
  reply-buttons/list content, numbered-text fallback and inbound
  response normalization (`buttonsResponseMessage`,
  `listResponseMessage`, `templateButtonReplyMessage`, numeric replies)
  live in `baileys-interactive.ts`, producing the same
  `interactive_reply_id` / `content_text` flows `collect_input`,
  automations `wait_for_reply` and the inbox render.
- **24-hour guardrail.** WhatsApp Web has no Meta-enforced
  customer-service window; wacrm keeps its 24-hour timer and template
  gate as a configurable product guardrail (default enforced).
  `whatsapp_config.enforce_24h_window` (admin
  `PATCH /api/whatsapp/config`) and the global
  `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off` can turn it off per account
  or deployment. The inbox shows a guardrail-off badge and
  provider-aware copy.
- **Inbound media.** Baileys media is encrypted inside the message and
  downloadable only with its keys, so persistence at ingest is mandatory
  (`worker/media.ts` → private `chat-media/account-<id>/inbound/`,
  deterministic names, 16 MB cap and MIME allow-list, readable
  placeholder + `error_*` columns on failure). Media is served through
  the existing `/api/media/...` proxy.

## Broadcasts over the queue

The browser never drives broadcast batches:

- `POST /api/whatsapp/broadcast` and
  `POST /api/whatsapp/broadcast/{id}/resume` enqueue the recipients into
  `whatsapp_outbound_queue` (idempotency key
  `broadcast:<broadcastId>:<recipientId>`) and return `202` with queued
  counts. `POST /api/whatsapp/broadcast/{id}/queue` enqueues the
  broadcast's pending recipients (idempotent, capped per call;
  un-sendable phones are stamped failed); `GET` returns queue depth and
  recipient counts. Re-queuing failed recipients goes through `/resume`
  with `scope: 'failed'` (`pending` and `all` are also accepted; unknown
  scopes return 400 `invalid_scope`). To clear a stuck in-flight pass
  without cancelling, resume with `force: true`, which cancels the
  broadcast's active queue rows and re-queues the selected recipients.
- **Broadcast messages in the inbox.** After a successful broadcast
  template send the worker calls `recordBroadcastMessage`
  (`src/lib/whatsapp/broadcast-message.ts`), which renders the message
  content and calls the `record_broadcast_message` RPC (migration 095).
  The RPC finds or creates the recipient's conversation and inserts one
  `messages` row per recipient (`sender_type: 'agent'`,
  `content_type: 'template'`, rendered body/header/interactive payload,
  provider `message_id`, `whatsapp_message_key` and
  `whatsapp_message_parts` for multi-part sends) linked by
  `messages.broadcast_id` / `broadcast_recipient_id`.
  The row is written after the send and before the queue row completes;
  retries/replays reuse the existing row through the unique
  `(conversation_id, message_id)` and unique partial
  `broadcast_recipient_id` indexes, and a same-account trigger rejects
  cross-account or mismatched broadcast links. The insert never runs
  the inbound pipeline, so broadcasts do not trigger automations, AI
  auto-replies, flows or unread bumps; it only updates the conversation
  preview when the conversation was newly created and applies any early
  status receipts parked for the provider ids. Status receipts, quotes
  and reactions resolve against the stored row/keys like any other
  outbound message, and an explicit quoted reply to a broadcast message
  marks that specific recipient `replied` (no 7-day window; the
  latest-recipient heuristic remains only as a fallback for replies
  without a resolvable quote).
- Cancellation goes through `POST /api/whatsapp/broadcast/{id}/cancel`
  (also the detail page's Cancel broadcast control, the public API
  `POST /api/v1/broadcasts/{id}/cancel` with `broadcasts:send`, and MCP
  `cancel_broadcast`). One atomic database call (migration 085) locks
  the account-scoped broadcast, marks pending recipients `cancelled`,
  cancels queued/in-flight queue rows and flips the broadcast to the
  terminal `cancelled` status. It is idempotent (`already_cancelled`),
  refuses finished broadcasts with 409 `not_cancellable`, and a
  cancelled broadcast cannot be resumed or force-resumed (409
  `broadcast_cancelled`). Sent/delivered/read/replied/failed recipients
  are untouched; an in-flight row may still complete as `sent` if the
  message actually left the device, otherwise it stays cancelled — it is
  never double-sent.
- The worker's outbound queue claims rows with a lease (skipping rows
  whose broadcast is `cancelled`), paces per account
  (`WHATSAPP_SEND_RATE_PER_SEC` / `WHATSAPP_SEND_BURST`), retries
  retryable failures with exponential backoff and fails terminal
  errors. It executes text, reaction and template rows (template rows
  render via `template-render.ts`, update `broadcast_recipients` and
  finalize the broadcast status — never overwriting `cancelled`);
  `media`/`interactive` queue rows remain terminal `unsupported` because
  the app does not enqueue them today.
- The wizard hook and broadcast detail page poll queue progress and stop
  on cancellation; the broadcast tables, wizard, statuses, resume and
  cancel endpoints, and public API/MCP contracts support `cancelled`.

## Durability, reactions, media and identity

- **Durable inbound events.** The worker writes every normalized inbound
  event to a local durable spool first (`worker/event-spool.ts`: append +
  fsync to `<WHATSAPP_EVENT_SPOOL_DIR>/inbound-events.ndjson`, encrypted
  with the `ENCRYPTION_KEY` keyring when configured, 0600 file in a 0700
  directory, plaintext fallback logged once when no key is set), then
  persists rows into `whatsapp_inbound_events` (`worker/inbound-outbox.ts`,
  `worker/durable-event-sink.ts`) and removes the batch from the spool
  only after the database write succeeds. `enqueue()` resolves after the
  batch is durable on disk, so a database outage or a crash before the
  retry no longer loses it: on start the spool is replayed in append
  order ahead of new events, and the database `dedupe_key` unique
  constraint plus the app's processed receipts make replay idempotent.
  The spool is bounded (`WHATSAPP_EVENT_SPOOL_MAX_EVENTS` default 10000,
  `WHATSAPP_EVENT_SPOOL_MAX_BYTES` default 64 MiB); when full, `enqueue`
  waits up to `WHATSAPP_EVENT_SPOOL_FULL_WAIT_MS` (default 30 s) for
  space and then rejects the batch (logged) instead of growing memory
  without bound. Records older than `WHATSAPP_EVENT_SPOOL_MAX_AGE_HOURS`
  (default 168) are dropped on load so a very late replay cannot re-run
  side effects whose receipts were pruned. Worker `/health` reports the
  spool depth in `eventSpool` (`unpersisted`, `spoolEvents`,
  `spoolBytes`, `spoolMaxEvents`, `spoolMaxBytes`). Events are deduped
  by a deterministic `dedupe_key` shared with the app route and ordered
  per account/chat by `seq`/`chat_key`; claim/complete/release RPCs
  lease batches with retry backoff, dead-letter poison events without
  blocking the chat, and `cleanup_whatsapp_inbound_events` prunes
  processed rows after 7 days and dead-letter rows after 30 days.
  Embedded mode uses the same durable sink and spool with an in-process
  deliverer. Ordering is per account/chat (not global): a retrying head
  event holds back later events in the same chat until it is delivered or
  dead-lettered; a single event rejected with 400/413 is dead-lettered
  immediately while a rejected batch is released and retried one event at
  a time so poison never blocks valid events. The app-side processed
  receipt lookup/record fails open on database errors (logged): the
  pipeline's unique message key/upsert boundary keeps side effects
  idempotent in that degraded case. Unavoidable limits: the spool lives
  on local disk (mount a persistent volume in containers to survive
  container re-creation), a crash between the WhatsApp socket frame and
  the session calling the sink is upstream of the spool, and a batch
  rejected after a full-spool wait is logged and not retried.
- **Persistent message retrieval and its bounded-retrieval contract.**
  `whatsapp_message_cache` stores encrypted Baileys protocol payloads
  (AES-256-GCM with the existing `ENCRYPTION_KEY` keyring) keyed by
  `(account_id, message_id)` so `getMessage` (retry receipts, poll
  decryption, message-secret/addon lookups) still resolves after a
  worker restart or memory eviction. The contract:
  - **Sliding TTL** — `WHATSAPP_MESSAGE_CACHE_TTL_HOURS` (default 168 =
    7 days, 1–8760). A row read while less than half its TTL remains
    gets `expires_at` extended by a full TTL, so a message still being
    retried or decrypted is not evicted mid-use; rows past `expires_at`
    return a miss. `created_at` stays the write time, so the caps below
    still evict the oldest-written rows first under pressure.
  - **Write-time caps** — `put_whatsapp_message_cache` (migration 096)
    upserts the row and, in the same call, deletes that account's
    expired rows and then its oldest rows beyond
    `WHATSAPP_MESSAGE_CACHE_MAX_ROWS` (default 2000, 10–100000) /
    `WHATSAPP_MESSAGE_CACHE_MAX_BYTES` (default 25 MiB). A burst cannot
    exceed the caps until the next cleanup.
    `cleanup_whatsapp_message_cache` (every
    `WHATSAPP_MESSAGE_CACHE_CLEANUP_MS`, default 300 s, and at worker
    start) remains the cross-account backstop. Logout clears the
    account's rows.
  - **Key metadata** — rows keep `remote_jid`, `from_me` and
    `participant`, so a cache hit rebuilds the full Baileys key even
    when the `getMessage` request only carries the message id (rows
    written before migration 096 fall back to the request key).
  - **Memory cache** — each session keeps a FIFO map of
    `WHATSAPP_MESSAGE_CACHE_MEMORY_MAX` entries (default 500, range
    50–10000) that is lost on stop, logout or restart; memory misses
    fall through to the persistent store.
  - **Encryption requirement** — persistent retrieval needs
    `ENCRYPTION_KEY` (or the `ENCRYPTION_KEYS` keyring). Without it the
    worker warns once and keeps protocol data in memory only, so a
    restart loses it.
  - **Misses are expected and safe** — `getMessage` returns `undefined`
    when a message is expired, evicted, was never cached (for example
    older history or messages received while the worker was down),
    cannot be decrypted, or the store errors. A WhatsApp retry receipt
    for a message past retention can then not be re-served; that is
    unavoidable once retention expires. CRM-side quotes, reactions and
    replies resolve from `messages` rows/keys, not this cache, so they
    keep working regardless.
  - **Metrics** — `/health` exposes `messageCache` counters
    (`memoryHits`, `memoryMisses`, `persistedHits`, `persistedMisses`,
    `prunedOnWrite`, `cleanupDeleted`).
- **Pending reactions and bounded media.** Customer reactions whose
  target message is not stored yet are parked in
  `whatsapp_pending_reactions` (unique per
  account/conversation/target/contact) and reconciled inline when the
  target arrives or by the worker's periodic sweep (every
  `WHATSAPP_PENDING_REACTION_SWEEP_MS`, default 60 s). Parked rows
  expire after 7 days (`PENDING_REACTION_TTL_MS`, matching the cache
  TTL: a target that has not appeared in a week is treated as
  unavailable); the sweep reconciles resolvable rows, deletes expired
  ones and reports `{ reconciled, expired, remaining }`, and `/health`
  exposes the last sweep as `pendingReactions`. Inbound media downloads
  run with bounded concurrency (`WHATSAPP_MEDIA_CONCURRENCY`, 1–4),
  per-attempt timeout and retry, merging results in original message
  order.
- **Numbered-reply prompt tracking.** When the CRM sends an interactive
  prompt (buttons/list, or a template rendered as a numbered list),
  the session remembers the prompt so a customer's bare numeric reply
  ("2") maps back to the button id. Tracking is bounded in memory
  (1,000 chats / 500 message ids, FIFO) with a 24-hour prompt window
  (`promptTtlMs`), and is cleared on stop/logout. After a restart or
  once the window has passed, an unquoted numeric reply falls back to
  the latest outbound message in the conversation with a stored
  `interactive_payload` within 24 hours — covering templates, flows,
  automations, broadcasts and manual interactive sends — and a bare
  number older than that stays plain text.
- **All-part template persistence.** `sendTemplate` returns every
  rendered part in `parts`; `messages.whatsapp_message_parts` and
  `broadcast_recipients.whatsapp_message_ids` store the ordered part
  ids (GIN-indexed) so quotes, reactions, status receipts and recipient
  updates resolve for later parts too. Single-part sends keep the
  existing primary columns only. Broadcast template sends persist the
  same part ids on the `messages` row they create (see "Broadcast
  messages in the inbox"), so customer quote/reaction bubbles and
  status receipts resolve for broadcast targets too. Replying to a
  message that has no provider `message_id` (for example a legacy row
  created before provider ids were stored) still logs a warning and
  sends the reply without quote context.
- **Contact identity map.** See `src/lib/contacts/identity.ts` and
  migration 086: canonical phone/JID/LID forms, account-scoped aliases,
  persisted LID ↔ PN mappings, transactional `merge_contacts` (no data
  loss), placeholder-name sanitization and alias-aware search. Migration
  097 removed the obsolete Meta BSUID columns, alias kind and helper
  branches (see "Contact identity: Baileys-only rules" below).
- **Queue schema hardening.** Outbound queue kinds are narrowed to the
  dispatched `text`/`template`/`reaction` set (historical terminal
  `media`/`interactive` rows stay readable and are never re-sent), and
  `whatsapp_outbound_queue` links are account-scoped by a composite FK
  plus a same-account trigger so cross-account broadcast/recipient
  references are rejected and deleting a broadcast clears the queue link
  without deleting the row.

### Contact identity: Baileys-only rules (Phase 22.3)

WhatsApp Web identity is the phone number, the phone-number JID
(`wa_jid`) and the privacy LID (`wa_lid`); `wa_username` is display and
search metadata only. Meta's business-scoped user ID (BSUID) is gone:
migration 094 removed the Cloud API and migration 097 dropped
`contacts.wa_user_id` / `contacts.wa_parent_user_id`, the
`idx_contacts_account_wa_user_id` index, the `'bsuid'` alias kind and
the `bsuid` branches in `canonical_contact_identity`,
`is_placeholder_contact_name`, `sync_contact_identity_rows`,
`merge_contacts` and `filter_contacts_by_tags`. `wa-identity.ts` no
longer parses BSUID payloads or maps a BSUID to a JID on send.

- **Protocol limitation (LIM-021 / LIM-046).** A legacy Meta contact
  identified only by a BSUID and a LID-only Baileys contact share no
  identifier that WhatsApp exposes, so nothing links them automatically;
  they link only after WhatsApp discloses a phone number / PN JID on a
  later delivery, or by a manual merge. BSUID-only contacts no longer
  exist in the schema, and a contact with no phone, JID or LID is not
  addressable on WhatsApp Web (sends fail with a clear "no WhatsApp
  address" error).
- **Alias-table fallback is observable (LIM-022).** Alias lookups stay
  best-effort: when `contact_identities` / `contact_lid_mappings` is
  unavailable the lookup falls back to the contact columns and inbound
  processing continues. Every failure increments
  `aliasTableFailures` and records `lastFailure` in
  `getContactIdentityHealth()`, the first failure per operation logs a
  warning, and the counters are exposed as `contactIdentity` on
  `GET /api/whatsapp/health`. The next successful delivery re-registers
  the aliases (the contacts trigger also syncs them), so a transient
  failure converges.
- **Auto-merge survivor rule and fail-open (LIM-023 / LIM-024).** When
  one delivery matches several contacts they are merged into the oldest
  one (`created_at`, then id — `pickMergeSurvivor`). Each loser merge
  runs through the transactional `merge_contacts` RPC, which re-points
  conversations, messages, notes, tags, deals, automations, flow runs,
  notifications and aliases to the survivor and keeps the loser's
  identifiers as aliases; there is no undo beyond the RPC transaction,
  and each successful auto-merge logs a structured
  `[identity] contact auto-merge: survivor=<id> loser=<id>` line. A
  failed merge is retried once; if it still fails the merge fails open
  to the survivor, the duplicate stays for a later delivery to merge,
  and `mergeFailures` is incremented.
- **Alias-aware search cap (LIM-025).** `searchContactIdsByIdentity`
  returns up to 100 alias-matched contact ids by default (clamped to
  200), escapes LIKE metacharacters so `_`/`%` match literally, and
  orders by contact id so a truncated result set is stable across
  requests. Alias matches are appended to the primary-column filter as
  `id.in.(...)`; the search surfaces' own page limit still applies.

## Wiring status (complete)

All paths are wired and covered by `worker/integration.test.ts`:

1. **Worker inbound normalizer** — `worker/event-normalizer.ts`
   delegates to `src/lib/whatsapp/baileys-events.ts` +
   `baileys-status.ts`; `worker/session.ts` persists inbound media with
   `worker/media.ts`, records disconnect failures and resolves quoted
   interactive payloads.
2. **Worker outbound queue** — template rows render with
   `template-render.ts`, dispatch text/media/interactive parts, update
   `broadcast_recipients` and call `finalizeBroadcastStatus`;
   text/reaction rows work; `media`/`interactive` queue rows remain
   terminal `unsupported` (not enqueued by the app today).
3. **`transport-baileys.ts`** — `sendText`, `sendMedia`, `sendTemplate`
   (via `template-render.ts`), `sendInteractiveButtons`/
   `sendInteractiveList` (via `baileys-interactive.ts`),
   `sendReaction` and `sendTyping` all go through the worker RPC.
4. **Worker session** — exposes `sendMedia`, `sendTemplate` and
   `sendInteractive` with native buttons/lists + numbered-text fallback
   and `explainBaileysError` failure classification.

Pairing, text/media/template/interactive send and receive, reactions,
typing, identity write-back, local template CRUD/UI, the 24-hour
guardrail, the app-side broadcast enqueue/polling + worker template
dispatch are all wired. Live verification on a deployed instance with a
real number is tracked in the
[verification doc](whatsapp-web-baileys-verification.md).

## Known limitations and accepted scope

WhatsApp Web (Baileys) is an unofficial client, and the app deliberately
keeps a smaller product scope than the old Cloud API integration. The
limitations below are accepted product decisions (audited against the
limitations register in Phase 22.5); each names the concrete behavior
and the tests that lock it in. BSUID addressing (`LIM-046`) is covered
under [Contact identity: Baileys-only rules](#contact-identity-baileys-only-rules-phase-223)
above.

| Ref | Limitation | Behavior and coverage |
| --- | --- | --- |
| LIM-040 | Baileys is an unofficial WhatsApp Web client | ToS/ban/protocol-change risk is accepted (see [Risk: Baileys is unofficial](#risk-baileys-is-unofficial)); mitigations are conservative token-bucket pacing, stop-on-terminal errors (`401`/`403`/`411`/`440`), a single-socket lease per account and a pinned `baileys` 7.4.0 with CI audit. Covered by the disconnect-matrix tests in `worker/session.test.ts`. |
| LIM-041 | Meta template approval, quality and category review are unsupported | Templates are local: `POST /api/whatsapp/templates/submit` inserts `status = 'APPROVED'` immediately with no Meta template id, review, quality rating or approval lifecycle; product limits (body ≤1024, ≤3 buttons, media header URL, etc.) still apply and `PATCH`/`DELETE` edit local rows. Covered by `src/app/api/whatsapp/templates/local-mode.test.ts`, `src/app/api/whatsapp/templates/submit/route.test.ts` and `src/app/api/whatsapp/templates/[id]/route.test.ts`. |
| LIM-042 | WABA registration/subscription and Meta phone health, quality rating or messaging tier are unsupported | The dashboard health chip is derived from the worker session row (`whatsapp_sessions`: status, phone, push name, last disconnect code, last error, reconnect attempts) through `baileysHealthFromRow`; there is no Meta health API call. Covered by `src/lib/health/whatsapp-health.test.ts` and `src/app/api/whatsapp/health/route.test.ts`. |
| LIM-043 | The 24-hour customer-service window is not server-enforced | WhatsApp Web has no Meta-enforced window; the app keeps its 24-hour timer and template gate as a configurable guardrail — per account `whatsapp_config.enforce_24h_window` (`PATCH /api/whatsapp/config`) and global `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off` — checked on every send path and shown as a guardrail-off badge in the inbox. Covered by `src/lib/whatsapp/session-window.test.ts`, `src/lib/whatsapp/send-message.test.ts`, `src/lib/flows/engine-send.baileys.test.ts`, `src/lib/automations/engine-send.baileys.test.ts`, `src/hooks/use-window-guardrail.test.tsx` and `src/components/settings/whatsapp-config.test.tsx`. |
| LIM-045 | Meta template lifecycle webhooks are removed | There is no template sync or webhook route (`src/app/api/whatsapp/templates/` contains only `submit` and `[id]`); local templates are active immediately and never wait for an approval event. Covered by `src/app/api/whatsapp/templates/local-mode.test.ts`. |
| LIM-047 | Groups, status broadcasts, newsletters and bots are out of scope | `isIgnoredInboundChatJid` drops every chat that is not a phone-number JID or LID, so group, broadcast, newsletter and bot traffic is never ingested; group/status/newsletter media is not downloaded and the UI offers no group features. Covered by `src/lib/whatsapp/baileys-events.test.ts`, `worker/event-normalizer.test.ts` and `worker/media.test.ts`. |
| LIM-048 | Full history sync is disabled | The socket runs with `syncFullHistory: false` and `shouldSyncHistoryMessage: () => false`; `messaging-history.set` batches are ignored. Only live `notify` stanzas and offline `append` stanzas (customer messages sent while the worker was down) are processed; own echoes are filtered. Covered by `worker/session.test.ts` (offline append batch), `src/lib/whatsapp/baileys-events.test.ts` (`append` skipped unless `includeAppend`) and `worker/event-normalizer.test.ts`. |
| LIM-049 | Protocol edits and revokes are ignored | `protocolMessage` content is filtered by the inbound normalizer, so a customer edit or delete never rewrites CRM history — stored messages are append-only and keep their original text. Covered by `src/lib/whatsapp/baileys-events.test.ts` ("ignores fromMe echoes, non-person chats, missing keys and edits/revokes"). |
| LIM-050 | One WhatsApp number per account; embedded worker is single-replica | `whatsapp_config.account_id` is unique (migration 075) and the worker lease allows one socket per account; `ENABLE_EMBEDDED_WHATSAPP_WORKER=true` is a single-replica fallback that logs a warning at startup. Covered by `worker/embedded.test.ts` and the lease/session tests in `worker/session.test.ts`. |
| LIM-051 | Unsupported inbound message types become placeholders | Message types the normalizer does not render (polls, contacts, location cards, etc.) are stored as `[Unsupported message type: <contentKey>]` so agents still see a readable row and automation triggers fire; the covered list lives in `src/lib/whatsapp/baileys-media.ts`. Covered by `src/lib/whatsapp/baileys-events.test.ts` and `worker/event-normalizer.test.ts`. |
| LIM-052 | Media size caps and bounded inbound downloads | Inbound media is capped at 16 MB with a MIME allow-list (oversize/unsupported media is stored as a readable placeholder with `error_*` columns); outbound media is capped at 5 MB for images and 16 MB for video/audio/document; inbound downloads run with bounded concurrency (`WHATSAPP_MEDIA_CONCURRENCY`, 1–4, default 3), a 60 s per-attempt timeout and 2 attempts. Covered by `src/lib/whatsapp/baileys-media.test.ts`, `worker/media.test.ts` and `worker/session.test.ts` (bounded concurrency and hung-download placeholder). |
| LIM-053 | Pairing QR lives in memory only with a 60 s TTL | The QR string is held in the worker's `QrStore` (60 s TTL), never logged and never persisted; a worker restart during pairing loses the QR and the admin reconnects to get a fresh one. Covered by `worker/qr.test.ts` and `worker/session.test.ts`. |
| LIM-054 | Worker logs, audit rows and unknown error codes stay English-only | Worker logs, stored audit rows and pre-localization queue error strings remain English; the app localizes known worker error codes/failures and unknown provider codes pass through verbatim. Covered by `src/lib/whatsapp/worker-error-messages.test.ts`. |

## Manual verification checklist (live deployment)

These require a deployed worker, a Supabase project with migrations
applied and a real WhatsApp number; they are not covered by CI. The
[verification guide](whatsapp-web-baileys-verification.md#4-exact-manual-steps-for-a-live-deployment)
lists the exact prerequisites, commands and expected harness output.

1. **Boot** — `docker compose --env-file .env.local up --build -d app
   worker` (the worker is in the opt-in `whatsapp-web` profile; plain
   `up` starts only the app); `docker compose ps` shows `app` and
   `worker` healthy; the worker logs `worker started` with the
   auth-store backend (`authStore` is an allow-listed non-secret key;
   secrets and QR values stay redacted); no secret or QR appears in
   logs.
2. **Internal auth** — from inside the network,
   `curl -H "Authorization: Bearer $WHATSAPP_WORKER_SECRET"
   http://worker:3100/health` returns 200; without the header it returns
   401. Port 3100 is not reachable from the host/public network.
3. **Config/guardrail** — as an admin, Settings → WhatsApp shows the
   connect panel and guardrail toggle; `PATCH /api/whatsapp/config
   {"enforce_24h_window": false}` toggles the guardrail; a non-admin gets
   403.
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
   phone, the row stores `whatsapp_message_key`. Reactions and typing
   indicators work from the inbox.
7. **Media, templates and interactive sends** — send an
   image/document/audio, a local template and a buttons/list message;
   they go through the worker RPC (native interactive or the
   numbered-text fallback). A queued broadcast row of kind
   `media`/`interactive` still fails as `unsupported` (the app does not
   enqueue them); run the S7/S12/S13 checks in the rollout checklist.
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
12. **Local templates** — create a template in Settings → Templates
    (text/image header, variables, quick replies): it is saved active
    immediately, appears in the picker, and the template manager shows
    local-mode copy.
13. **24-hour guardrail** — the inbox timer/template gate is enforced by
    default; an admin can turn it off for the account
    (`PATCH /api/whatsapp/config {"enforce_24h_window": false}`) or the
    deployment with `WHATSAPP_ENFORCE_24H_WINDOW=false`, after which the
    composer stays enabled and shows the guardrail-off badge.
14. **Broadcast enqueue + dispatch** — start a broadcast; the API
    returns `202` with queued counts, the recipients land in
    `whatsapp_outbound_queue`, the detail page polls queue status, and
    the worker renders/dispatches the template rows, updates
    `broadcast_recipients` and finalizes the broadcast status.
15. **Local verification status** — see
    [whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md)
    for the automated checks, harness options and live-deployment
    checklist.

## Verification and rollout

- **Automated:** `npm test` (unit/route/SQL-adjacent tests), `npm run
  typecheck`, `npm run lint`, `npm run build`, `npm run worker:build`
  (the esbuild worker bundle), the CI **Dependency audit (production)**
  job (root app + `mcp-server`), and the `supabase/ci/*.sql` checks run
  by the Migrations workflow. Local performance benchmarks (worker
  bundle/startup/memory, worker microbenchmarks, Postgres plans, route
  payloads) are documented in [performance.md](./performance.md) and run
  with `npm run bench` / `npm run bench:db`.
- **Live verification harness:** `npm run verify:whatsapp-web` checks
  app/worker health, endpoint guards, final schema facts for migrations
  `075`–`099` (39 feature schema probes, including the `095` broadcast
  inbox links, `096` cache metadata/caps, `097` BSUID removal and `098`
  pagination indexes), recovery state, per-account session status and an
  optional guarded API v1 smoke send. See
  [docs/whatsapp-web-baileys-verification.md](./whatsapp-web-baileys-verification.md)
  for the harness options and coverage. The project-wide feature
  integration audit (every feature traced UI → API → DB → worker →
  Baileys, with the unsupported-capability alternatives) is in
  [docs/whatsapp-web-baileys-integration-audit.md](./whatsapp-web-baileys-integration-audit.md).
- **Rollout and operations:** staged rollout, soak checklist,
  monitoring and incident playbook live in
  [docs/whatsapp-web-baileys-rollout.md](./whatsapp-web-baileys-rollout.md);
  setup and first-run steps are in the
  [quick-start](./whatsapp-web-baileys-quickstart.md). The short
  [Cloud API removal notes](./whatsapp-web-baileys-cloud-api-removal.md)
  describe the final schema and removed surfaces.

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
- **`baileys_unsupported` (501)** — a worker `unsupported` rejection.
  Text, media, template and interactive sends are wired; the remaining
  `unsupported` path is a queued broadcast row of kind `media` or
  `interactive` (the app does not enqueue those kinds today).
- **Session did not auto-resume after a restart** — if the previous
  process stopped ungracefully (crash, SIGKILL, or a container killed
  before `stop_grace_period`), the `whatsapp_sessions` lease can still
  be held by the old worker: `resumeAll` logs `session resume skipped`
  (`Another worker instance holds this session lease`) and the
  reconcile loop retries every 15 s, claiming and resuming the session
  as soon as the lease expires (`WHATSAPP_SESSION_LEASE_SECONDS`,
  default 90 s) — no manual Restart/Connect is needed unless the
  session ends in a terminal state. Graceful stops
  (`docker compose restart`/`stop`) release the lease immediately for
  both the dedicated worker and the embedded runtime (shutdown hooks
  in `src/instrumentation-node.ts`).
- **`baileys_error` (400/409/502)** — the worker rejected the send; 409
  means another worker holds the session lease, 400 a bad request. The
  error details and `baileys-errors.ts` explain the provider code.
