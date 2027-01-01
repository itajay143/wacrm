# WhatsApp Web (Baileys) provider

> **Status — WhatsApp Web is the only provider (Cloud API removal
> prepared, gated).** The worker service, session manager, auth-state
> store, QR pairing, admin session API/UI, shared inbound pipeline,
> identity helpers, media persistence, local templates, interactive
> messages, the provider-aware 24-hour guardrail, the app-side broadcast
> queue and the worker-side template dispatch are connected end to end
> (see [Wiring status](#wiring-status-phases-16-complete)). The Meta
> Cloud API provider is removed on the gated removal branch — see the
> [Cloud API removal runbook](./whatsapp-web-baileys-cloud-api-removal.md)
> for data migration and the merge/deploy gate. Where this page still
> describes the dual-provider rollout (Cloud API fallback / provider
> switching back to `cloud_api`), the removal runbook supersedes it.
>
> **Verification status:** Phases 1–6 and the Phase 15 features are
> verified by CI tests, the migration/SQL replay and local Phase 19
> checks (image recipe simulation, worker/auth-store/protocol, embedded
> fallback, DB drills, harness runs). Live verification (Docker host,
> real WhatsApp number/QR scan, soak S1–S45) is still outstanding —
> per-item status in
> [whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md#local-verification-status-phase-19).

wacrm runs a WhatsApp number through **WhatsApp Web via
[Baileys](https://github.com/WhiskeySockets/Baileys)** (`provider =
'baileys'`), the only supported provider and the schema default since
migration 086. The Meta Cloud API provider was removed on the gated
removal branch; an explicit legacy `cloud_api` row fails closed with an
actionable error until the data migration runs and the account is
paired by QR in Settings → WhatsApp. See the
[Cloud API removal runbook](./whatsapp-web-baileys-cloud-api-removal.md).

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
- **Gated removal** — the Cloud API provider is removed only after live
  verification, a production data audit and a 30–60 day Baileys-only
  stability window; the data migration is dry-run first and reversible
  from backup (see the
  [removal runbook](./whatsapp-web-baileys-cloud-api-removal.md)).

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
    default until `094_whatsapp_provider_default.sql` flips it to
    `baileys`; CHECK still allows both), Meta-only columns nullable,
    partial unique index on `phone_number_id` (the Meta-only columns and
    index are dropped by `095_whatsapp_cloud_api_schema_drop.sql` on the
    Step 5 schema-drop branch), member `SELECT (provider)` grant.
  - `094_whatsapp_provider_default.sql` — flips the defaults of
    `whatsapp_config.provider` and `messages.provider` to `baileys`
    (existing rows are converted by `npm run migrate:cloud-api-data`).
  - `091_whatsapp_cloud_api_schema_drop.sql` (schema-drop branch only) —
    drops the Meta-only columns/indexes/status CHECK and sets
    `message_templates.status` DEFAULT `APPROVED` and `source` DEFAULT
    `local`.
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
  - `082_hide_api_key_hashes.sql` — revokes `api_keys.key_hash` from
    PostgREST roles.
  - `083_phase8_contact_and_reply_fixes.sql` — tag search over identity
    columns, bot-reply timestamps, one pending reply wait per contact,
    AI chunking fixes.
  - `084_whatsapp_worker_reliability.sql` — command lease/attempts,
    outbound-queue lease renewal + defer + atomic broadcast finalize.
  - `085_broadcast_cancellation.sql` — `cancel_broadcast` RPC and
    `cancelled` statuses on broadcasts/recipients; claim/complete/
    dashboard RPCs updated.
  - `086_contact_identity_map.sql` — account-scoped `contact_identities`
    alias table (synced from contact columns by trigger), service-role
    `contact_lid_mappings` (persisted LID ↔ PN mappings), transactional
    `merge_contacts` RPC, identity-aware tag filtering and duplicate
    merging, a one-time alias/mapping backfill + cross-column duplicate
    merge, and an updated `redeem_invitation` guard.
  - `087_whatsapp_outbound_queue_links_kinds.sql` — outbound queue
    kinds narrowed to `text`/`template`/`reaction`, account-scoped
    broadcast FK + same-account link trigger, unique
    `broadcasts(id, account_id)` index.
  - `088_whatsapp_inbound_reliability.sql` — durable
    `whatsapp_inbound_events` outbox + sequence + claim/complete/
    release/cleanup RPCs, encrypted `whatsapp_message_cache` +
    cleanup RPC, `whatsapp_pending_reactions`, and an updated
    `redeem_invitation` guard.
  - `089_whatsapp_message_parts.sql` — `messages.whatsapp_message_parts`
    and `broadcast_recipients.whatsapp_message_ids` (GIN-indexed) plus
    an updated `complete_whatsapp_outbound_queue_broadcast` that stores
    every rendered template part while preserving cancellation.
  - `092_dashboard_overview_cancelled_and_setup.sql` — `dashboard_overview`
    includes `cancelled` broadcasts in the delivered/read KPIs and derives
    `setup.whatsappConnected` from the Baileys session or Cloud API config
    status per provider.
  - `093_message_template_header_text.sql` — `messages.template_header_text`
    stores the resolved text-header content of an outbound template send.
  All are covered by `supabase/ci/verify-schema.sql`,
  `secret-columns-checks.sql` and `new-project-grants-after.sql`.
- **Shared inbound pipeline** — `src/lib/whatsapp/inbound-pipeline.ts`
  owns contact/conversation resolution, reactions, idempotent message
  insert, unread bump, broadcast-reply flagging, flows, automations, AI
  auto-reply and public webhooks. `src/lib/whatsapp/events.ts` defines
  the provider-neutral `NormalizedInboundEvent` shapes. The Meta webhook
  route is removed on the Cloud API removal branch; the worker's
  `POST /api/internal/whatsapp/events` route authenticates with the
  shared secret and calls the same pipeline for Baileys events.
- **Transport abstraction** — `src/lib/whatsapp/transport.ts` defines
  `WhatsAppTransport` and `getTransport(accountId, options)` reading
  `whatsapp_config.provider` (legacy `cloud_api` rows fail closed with
  the removal error). `transport-meta.ts` is deleted on the removal
  branch; `transport-baileys.ts` sends text, media, templates,
  interactive buttons/lists, reactions and typing through the worker's
  internal RPC (with quoted-message keys for replies). A worker
  `unsupported` error still maps to `baileys_unsupported` (501) — never
  a silent Meta fallback; the only remaining `unsupported` path is a
  queued broadcast row of kind `media` or `interactive` (the app only
  enqueues template/text rows today).
- **Identity (Phase 3 + 15.3)** — `src/lib/whatsapp/jid.ts` (PN/LID
  parsing, `areJidsSameUser`, target resolution), `wa-identity.ts`
  (contact send-target resolution: phone → PN JID → stored LID),
  `phone-utils.ts` JID helpers, and `src/lib/contacts/identity.ts`
  (canonical BSUID / phone / PN JID / LID identities, account-scoped
  alias resolution through `contact_identities` plus legacy columns,
  persisted LID ↔ PN mappings, and transactional auto-merge of distinct
  matched contacts via `merge_contacts`). Inbound deliveries enrich
  from known LID mappings, record new mappings, fill only blank identity
  columns, register aliases, and merge a legacy phone/Meta contact with
  a Baileys LID contact without losing conversations, messages, notes,
  tags, deals, automations or aliases. A pure BSUID-only Meta contact
  and a LID-only Baileys delivery share no identifier WhatsApp exposes
  to the app, so they link only after a phone/PN disclosure or a manual
  merge; once merged, both identities resolve to the survivor.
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
  `APPROVED` with no Meta calls, and the manager / picker / broadcast
  wizard use local-mode copy. The legacy Meta submit/sync lifecycle is
  gone; all accounts use local templates.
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
  return `202` (`/resume` accepts `scope: 'pending' | 'failed' | 'all'`
  and rejects any other value with 400 `invalid_scope`; `force: true`
  cancels active queue rows for the broadcast before re-queuing);
  `POST /api/whatsapp/broadcast/{id}/queue` enqueues
  the broadcast's pending recipients (idempotent, capped per call) and
  `GET` reports queue depth and recipient counts; the wizard hook and
  broadcast detail page poll the queue instead of driving browser
  batches. `POST /api/whatsapp/broadcast/{id}/cancel` cancels an active
  or queued broadcast atomically (pending recipients and active queue
  rows become `cancelled`; idempotent; finished broadcasts return 409
  `not_cancellable`; cancelled broadcasts cannot be resumed or
  force-resumed); the legacy browser/Meta path is gone.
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
  - `event-normalizer.ts` — delegates to the shared Baileys normalizers
    in `src/lib/whatsapp/baileys-events.ts` + `baileys-status.ts`:
    inbound text, media placeholders + download persistence, reactions,
    receipts/status ladder, interactive replies + numbered fallback,
    quotes, PN/LID identities; ignores `fromMe`, groups, broadcasts,
    newsletters.
  - `event-forwarder.ts` — retrying HTTP sink to the app; embedded mode
    uses a direct pipeline sink.
  - `command-consumer.ts` — claims `whatsapp_session_commands` rows
    atomically and executes them; also used by the internal RPC so a
    command runs at most once.
  - `outbound-queue.ts` + `pacer.ts` — claims `whatsapp_outbound_queue`
    rows with a lease, paces per account (token bucket), sends text,
    reaction and template rows (template rows render via
    `template-render.ts`, update `broadcast_recipients` and finalize the
    broadcast), marks `media`/`interactive` queue rows failed as
    unsupported (the app only enqueues template/text rows today),
    requeues retryable failures with exponential backoff, penalizes the
    pacer on rate limits and fails terminal errors/exhausted attempts.
  - `internal-server.ts` — authenticated internal HTTP server.
  - `runtime.ts`, `index.ts`, `embedded.ts` — shared runtime assembly,
    standalone entry with graceful shutdown (releases leases), embedded
    fallback.
- **App-side session API/UI** — admin-only routes
  `POST /api/whatsapp/session/{connect,disconnect,logout,restart}`,
  `GET /api/whatsapp/session/status`, and
  `PATCH /api/whatsapp/config` (accepts only `{ provider: 'baileys' }`);
  `src/hooks/use-whatsapp-session.ts` polls status (2 s while active,
  5 s idle); `whatsapp-connect.tsx` renders the QR with a countdown,
  status, actions, diagnostics and the legacy `cloud_api` removal alert;
  `whatsapp-config.tsx` shows the session panel plus the 24-hour
  guardrail toggle (provider selector removed). Translations exist in
  `en`, `es`, `ko`, `pt`.
- **Docs** — this page and `docs/docker.md`.

### Migrations for existing deployments

Apply, in order, before restarting on this version:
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
`093_message_template_header_text.sql` and
`094_whatsapp_provider_default.sql` (plus every later
migration in `supabase/migrations/` — see the rollout runbook §3.1 for
the full list). All are additive and idempotent. The new code reads/writes the
new tables and columns, so they must exist first. The migrations are
verified by replaying every migration on a clean Postgres 16 database
and by the CI SQL checks.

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
| `WHATSAPP_MESSAGE_CACHE_CLEANUP_MS` | Message-cache cleanup interval in ms (default 300000) |
| `WHATSAPP_MEDIA_CONCURRENCY` | Bounded parallel inbound media downloads (default 3, 1–4) |
| `WHATSAPP_PENDING_REACTION_SWEEP_MS` | Pending-reaction reconcile/cleanup sweep interval in ms (default 60000) |
| `WHATSAPP_SEND_RATE_PER_SEC`, `WHATSAPP_SEND_BURST` | Per-account pacing for the outbound queue (default 1/s, burst 3) |
| `WHATSAPP_ENFORCE_24H_WINDOW` | Global kill switch for the 24-hour customer-service guardrail (`false`/`0`/`off` disables it for every account; default enforced) |

The retired Meta variables (`META_APP_SECRET`, `META_APP_ID`,
`META_API_VERSION`, `WHATSAPP_TEMPLATES_DRY_RUN`) are no longer used;
the removal branch drops them from `.env.example`, CI and vitest.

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
- `PATCH /api/whatsapp/config` is admin-only and accepts
  `{ provider: 'baileys' }`: it creates the config row if needed, and
  rejects the removed `cloud_api` value with 400 and an actionable
  "Cloud API is no longer supported" error.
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
  `source = 'local'`, `status = 'APPROVED'` and never calls Meta;
  `PATCH`/`DELETE` edit the local row. The table, picker,
  broadcast/automation/flow/API/MCP contracts and
  `UNIQUE(account_id, name, language)` are unchanged. The Meta
  submit/sync/approval lifecycle is removed (and `091` on the schema-drop
  branch drops the Meta lifecycle columns and defaults `source` to
  `local`).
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
  `interactive_reply_id` / `content_text` the legacy Cloud API webhook
  produced so flows `collect_input`, automations `wait_for_reply` and
  the inbox render unchanged — wired into the worker normalizer and
  `transport-baileys.ts` (see
  [Wiring status](#wiring-status-phases-16-complete)).
- **24-hour guardrail.** WhatsApp Web has no Meta-enforced
  customer-service window; wacrm keeps its existing 24-hour timer and
  template gate as a configurable product guardrail (default enforced). `whatsapp_config.enforce_24h_window` (admin
  `PATCH /api/whatsapp/provider`) and the global
  `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off` can turn it off per account
  or deployment. The inbox shows a guardrail-off badge and
  provider-aware copy.
- **Inbound media.** Baileys media is encrypted inside the message and
  downloadable only with its keys, so persistence at ingest is
  mandatory for Baileys accounts (`worker/media.ts` → private
  `chat-media/account-<id>/inbound/`, deterministic names, 16 MB cap and
  MIME allow-list, readable placeholder + `error_*` columns on failure).
  The legacy `mirror_inbound_media` column is no longer read; the
  Baileys path always stores the file and serves it through the existing
  `/api/media/...` proxy. The worker's inbound path downloads and stores
  the media at ingest (see
  [Wiring status](#wiring-status-phases-16-complete)).

## Broadcasts over the queue

For `baileys` accounts the browser no longer drives batches:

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
  All broadcasts are enqueued for the worker; the legacy Cloud API
  browser-batch / `after()` fan-out is gone.

## Durability, reactions, media and identity (Phase 15)

- **Durable inbound events (15.1).** The worker writes every
  normalized inbound event to `whatsapp_inbound_events` before
  delivery (`worker/inbound-outbox.ts`, `worker/durable-event-sink.ts`),
  deduped by a deterministic `dedupe_key` shared with the app route and
  ordered per account/chat by `seq`/`chat_key`. A failed persist is
  kept in memory and retried, but `enqueue()` resolves after the attempt
  (not only after rows are stored), so a crash before the retry can lose
  that in-memory batch. The app events route
  records processed/dead-letter receipts so retries and crash replays
  are idempotent; claim/complete/release RPCs lease batches with retry
  backoff, dead-letter poison events without blocking the chat, and
  `cleanup_whatsapp_inbound_events` prunes processed rows after 7 days
  and dead-letter rows after 30 days. Embedded mode uses the same
  durable outbox with an in-process deliverer.
- **Persistent message retrieval (15.2).** `whatsapp_message_cache`
  stores encrypted Baileys protocol payloads (AES-256-GCM with the
  existing `ENCRYPTION_KEY` keyring) keyed by `(account_id, message_id)`
  so `getMessage`/quotes/reactions/retries still resolve after a worker
  restart or cache eviction. TTL and per-account row/byte caps bound
  storage; `cleanup_whatsapp_message_cache` prunes expired rows first,
  then oldest rows beyond the caps; logout clears the account's rows.
- **Pending reactions and bounded media (15.4).** Customer reactions
  whose target message is not stored yet are parked in
  `whatsapp_pending_reactions` (unique per account/conversation/target/
  contact) and reconciled inline when the target arrives or by the
  worker's periodic sweep; expired rows are deleted. Inbound media
  downloads run with bounded concurrency
  (`WHATSAPP_MEDIA_CONCURRENCY`, 1–4), per-attempt timeout and retry,
  merging results in original message order.
- **All-part template persistence (GAP-25).** `sendTemplate` returns
  every rendered part in `parts`; `messages.whatsapp_message_parts` and
  `broadcast_recipients.whatsapp_message_ids` store the ordered part
  ids (GIN-indexed) so quotes, reactions, status receipts and recipient
  updates resolve for later parts too. Single-part sends keep the
  existing primary columns only. Broadcast sends still do not create
  `messages` rows (pre-existing design), so customer quote/reaction
  bubbles for broadcast messages remain unmapped.
- **Contact identity map (15.3).** See
  [Identity (Phase 3 + 15.3)](#what-is-implemented) and migration 086:
  canonical phone/BSUID/JID/LID forms, account-scoped aliases,
  persisted LID ↔ PN mappings, transactional `merge_contacts` (no data
  loss), placeholder-name sanitization and alias-aware search.
- **Queue schema hardening (15.7).** Outbound queue kinds are narrowed
  to the dispatched `text`/`template`/`reaction` set (historical
  terminal `media`/`interactive` rows stay readable and are never
  re-sent), and `whatsapp_outbound_queue` links are account-scoped by a
  composite FK plus a same-account trigger so cross-account broadcast/
  recipient references are rejected and deleting a broadcast clears the
  queue link without deleting the row.

## Wiring status (Phases 1–6 complete)

The post-merge wiring landed in `bce53ab` and is covered by
`worker/integration.test.ts`:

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
dispatch, and the Cloud API paths are all wired. What remains is live
verification on a deployed instance with a real number (see
[verification doc](whatsapp-web-baileys-verification.md#local-verification-status-phase-19)).

## Manual verification checklist (live deployment)

These require a deployed worker, a Supabase project with migrations
applied and a real WhatsApp number; they are not covered by CI.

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
7. **Media, templates and interactive sends** — from a Baileys account
   send an image/document/audio, a local template and a buttons/list
   message; they go through the worker RPC (native interactive or the
   numbered-text fallback), not Meta. A queued broadcast row of kind
   `media`/`interactive` still fails as `unsupported` (the app does not
   enqueue them); run the S7/S12/S13 checks in the rollout soak
   checklist.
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
14. **Broadcast enqueue + dispatch** — start a broadcast on a Baileys
    account; the API returns `202` with queued counts, the recipients
    land in `whatsapp_outbound_queue`, the detail page polls queue
    status, and the worker renders/dispatches the template rows, updates
    `broadcast_recipients` and finalizes the broadcast status.
15. **Local Phase 19 status** — what was verified on the VPS without
    Docker or a real number (image recipe simulation, 90-migration
    replay, worker/auth-store/protocol, embedded fallback, harness runs,
    DB drills for durable events/message cache/reactions/identity/parts/
    queue links) and the per-item S1–S45 status are in
    [whatsapp-web-baileys-verification.md](whatsapp-web-baileys-verification.md#local-verification-status-phase-19).

## Verification and rollout

- **Automated:** `npm test` (unit/route/SQL-adjacent tests), `npm run
  typecheck`, `npm run lint`, `npm run build`, `npm run worker:build`
  (the esbuild worker bundle), the CI **Dependency audit (production)**
  job (root app + `mcp-server`), and the `supabase/ci/*.sql` checks run
  by the Migrations workflow.
- **Live verification harness:** `npm run verify:whatsapp-web` checks
  app/worker health, endpoint guards, schema facts for migrations
  `075`–`094`, recovery state, per-account session status and an
  optional guarded API v1 smoke send. See
  [docs/whatsapp-web-baileys-verification.md](./whatsapp-web-baileys-verification.md)
  for the audit §8.1 coverage matrix and the harness options.
- **Rollout, removal and rollback:** staged rollout stages, the soak
  checklist (S1–S45), the rollback drill and monitoring queries live in
  [docs/whatsapp-web-baileys-rollout.md](./whatsapp-web-baileys-rollout.md);
  the data migration, backup/rollback steps and the Cloud API removal
  gate live in
  [docs/whatsapp-web-baileys-cloud-api-removal.md](./whatsapp-web-baileys-cloud-api-removal.md)
  and the short
  [quick-start](./whatsapp-web-baileys-quickstart.md).
- **Phase 19 local verification:** image-recipe simulation (no Docker
  daemon on the VPS), 90-migration replay + all `supabase/ci/*.sql`
  checks, official Postgres auth-store round-trip, lease/queue/event/
  cache/reaction/identity/cancellation DB drills, rollback and
  backup-restore drills, worker + app↔worker protocol checks,
  embedded-mode run and harness runs (read-only against the real app +
  worker + local PG, simulated runner image, negative cases) are
  recorded with the S1–S45 status and remaining blockers in
  [docs/whatsapp-web-baileys-verification.md](./whatsapp-web-baileys-verification.md#local-verification-status-phase-19).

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
