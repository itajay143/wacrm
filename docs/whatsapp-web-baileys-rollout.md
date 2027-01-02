# WhatsApp Web (Baileys) rollout and operations guide

WhatsApp Web (Baileys) is the only WhatsApp transport. The Meta Cloud
API provider and all dual-provider transition tooling have been removed.
This guide covers deployment stages, the soak checklist, monitoring
queries, backups and the incident playbook for the Baileys-only stack.

Related docs: [provider guide](whatsapp-web-baileys.md) ·
[quick-start](whatsapp-web-baileys-quickstart.md) ·
[verification](whatsapp-web-baileys-verification.md) ·
[connection troubleshooting](whatsapp-connection-troubleshooting.md) ·
[Cloud API removal notes](whatsapp-web-baileys-cloud-api-removal.md).

## 1. Current architecture

- One Baileys worker socket per account, guarded by a database lease in
  `whatsapp_sessions`. The dedicated Compose `worker` service is the
  primary deployment; `ENABLE_EMBEDDED_WHATSAPP_WORKER=true` is a
  single-replica fallback.
- Auth state lives in the official Postgres auth store (`whatsapp_auth`
  schema via `SUPABASE_DB_URL`) or the encrypted fallback tables
  `whatsapp_auth_creds` / `whatsapp_auth_keys`.
- Inbound events go through `whatsapp_inbound_events` and the shared
  pipeline; outbound sends go through `whatsapp_outbound_queue` with a
  token-bucket pacer.
- Templates are local (`message_templates`, always active); the 24-hour
  customer-service guardrail is a product control
  (`whatsapp_config.enforce_24h_window`, global
  `WHATSAPP_ENFORCE_24H_WINDOW`).
- There is no provider selection endpoint, no Cloud API fallback and no
  data-migration or media-backfill script.
- Out of scope by design: full history sync, groups, status broadcasts,
  newsletters, bots, multiple numbers per account, protocol edits and
  revokes, and Meta template approval/quality/tier lifecycle. The
  complete list with behavior and test coverage is in the provider
  guide's [Known limitations and accepted scope](whatsapp-web-baileys.md#known-limitations-and-accepted-scope)
  section.

### Message ids and schema facts

- `messages.message_id` is the opaque provider id (the Baileys message
  key id); `messages.whatsapp_message_key` stores the full key JSONB and
  `messages.whatsapp_message_parts` stores ordered part ids.
- `broadcast_recipients.whatsapp_message_id` and
  `broadcast_recipients.whatsapp_message_ids` hold recipient message
  ids.
- `pending_message_statuses.wamid` correlates out-of-order receipts
  before the target message row exists.
- Final schema (migration 094) drops the Meta-only columns from
  `whatsapp_config` — including `phone_number_id`, `waba_id`,
  `access_token`, `verify_token`, `app_secret_binding`,
  `mirror_inbound_media`, `connected_at`, `registered_at`,
  `subscribed_apps_at`, `last_registration_error` — plus the `provider`
  columns on `whatsapp_config`/`messages`/`whatsapp_sessions` and
  `message_templates.source` + Meta lifecycle columns.
- Kept columns/tables: `whatsapp_config.enforce_24h_window`,
  `whatsapp_sessions`, `whatsapp_session_commands`,
  `whatsapp_outbound_queue`, `whatsapp_inbound_events`,
  `whatsapp_message_cache`, `whatsapp_pending_reactions`,
  `contact_identities`, `contact_lid_mappings`, `whatsapp_auth_creds`,
  `whatsapp_auth_keys`, `whatsapp_message_parts`.

## 2. Deployment stages

### Stage 0 — local verification

Run before deploying:

```bash
npm ci
npx tsc --noEmit
npm test
npm run lint
npm run build
npm run worker:build
npm audit --omit=dev --audit-level=high
(cd mcp-server && npm ci && npm run typecheck && npm audit --omit=dev --audit-level=high)
```

Replay all migrations on a clean Postgres 16 database and run every
`supabase/ci/*.sql` suite. See
[verification](whatsapp-web-baileys-verification.md) for the exact
commands and current results.

### Stage 1 — migrate and deploy

1. Back up the database (and treat `whatsapp_auth*` backups as
   secrets).
2. Apply pending migrations in numeric order; the final schema is
   migrations `001`–`089` plus `092`–`094` (90 files). Migration `094`
   is idempotent and consolidates the Cloud API removal.
3. Configure `WHATSAPP_WORKER_SECRET`, `SUPABASE_DB_URL` (or
   `ENCRYPTION_KEY` fallback), `WHATSAPP_WORKER_URL` /
   `WHATSAPP_APP_URL`, and bring up `app` + `worker` (Compose profile
   `whatsapp-web`).
4. Run `npm run verify:whatsapp-web` for app/worker health, endpoint
   guards, final schema facts, recovery state and account/session
   status.

### Stage 2 — pair a test number

Pair a test number by QR in Settings → WhatsApp and run the soak
checklist below. Only pair customer numbers after the test number is
stable.

### Stage 3 — roll out accounts

Pair accounts one at a time. Each account gets its own session row,
auth state and queue. Watch `worker.health` queue counts and session
states during the first sends/broadcasts.

## 3. Soak checklist

Run these against the test number before switching customer accounts.
Items marked Auto are covered by tests or `verify:whatsapp-web`;
Manual items need a real phone and deployed worker.

| # | Check | How |
| --- | --- | --- |
| S1 | Worker boots with valid auth store and no secrets/QR in logs | Manual + `worker.health` |
| S2 | Internal worker auth rejects missing/bad secret | Auto (`app.guards`) + Manual |
| S3 | QR pairing reaches `connected` without persisting QR | Manual + `db.schema_columns` |
| S4 | Inbound text resolves contact/conversation and unread | Manual + tests |
| S5 | Outbound text stores `whatsapp_message_key` | Auto + Manual |
| S6 | Quoted reply uses stored key | Auto + Manual |
| S7 | Inbound image/document/audio persists to `chat-media` | Auto + Manual |
| S8 | Outbound media send | Auto + Manual |
| S9 | Local template create/edit/delete (no approval step) | Auto + Manual |
| S10 | Template send renders header/body/footer/buttons | Auto + Manual |
| S11 | Native reply buttons/list and numbered fallback | Auto + Manual |
| S12 | Broadcast enqueue (`202`), worker dispatch, recipient counts | Auto + Manual |
| S13 | Broadcast cancel and resume scopes (`pending`/`failed`/`all`) | Auto + Manual |
| S14 | 24-hour guardrail enforced and per-account toggle works | Auto + Manual |
| S15 | Reactions inbound/outbound and pending-reaction sweep | Auto + Manual |
| S16 | Status receipts advance sending → sent → delivered → read | Auto + Manual |
| S17 | Contact identity merge (phone ↔ LID) preserves threads | Auto + DB drill |
| S18 | Restart resumes session without new QR | Manual |
| S19 | Graceful stop releases lease; crash recovers after TTL | Auto + Manual |
| S20 | Conflict (440) stops duplicate socket | Auto + Manual |
| S21 | Logout clears auth state and prompts new QR | Auto + Manual |
| S22 | Embedded worker mode (single replica) | Auto + Manual |
| S23 | Public API text/template/interactive sends | Auto + Manual |
| S24 | MCP tools (send_message, send_broadcast, cancel_broadcast) | Auto + Manual |
| S25 | Outbound webhooks deliver and retry | Auto + Manual |
| S26 | Flows collect_input/interactive replies | Auto + Manual |
| S27 | Automations wait_for_reply and template sends | Auto + Manual |
| S28 | AI auto-reply and handoff | Auto + Manual |
| S29 | Durable inbound events retry/dead-letter | Auto + DB drill |
| S30 | Message cache resolves quotes after worker restart | Auto + DB drill |
| S31 | Pending reactions reconcile on target arrival | Auto + DB drill |
| S32 | Multi-part template ids resolve status/reactions | Auto + Manual |
| S33 | Worker pacer honours rate/burst and retries backoff | Auto |
| S34 | Queue lease renewal and defer on not-connected | Auto + DB drill |
| S35 | App/worker build and bundle (`worker:build`) | Auto |
| S36 | Migration replay 001→094 + CI SQL checks | Auto |
| S37 | `verify:whatsapp-web` read-only pass | Auto |
| S38 | `verify:whatsapp-web --smoke` send + receipt + reply | Manual |
| S39 | Backup/restore drill with auth state | Manual |
| S40 | Session status polling rate limit | Auto |
| S41 | Admin-only session/config actions | Auto |
| S42 | Removed Cloud API routes return 404/401 as expected | Auto (`app.guards`) |
| S43 | Health payload includes session/queue info, no provider/secret | Auto |
| S44 | Dashboard setup connectivity reads `whatsapp_sessions` | Auto + DB drill |
| S45 | Broadcast cancellation dashboard/API/MCP consistency | Auto + Manual |

## 4. Monitoring queries

Run against the app database (read-only role is fine):

```sql
-- Session state per account
SELECT account_id, status, phone_e164, push_name, last_error,
       last_disconnect_code, updated_at
FROM whatsapp_sessions
ORDER BY updated_at DESC;

-- Queue depth and failures
SELECT status, count(*), min(created_at) AS oldest
FROM whatsapp_outbound_queue
GROUP BY status;

-- Dead-lettered inbound events
SELECT account_id, count(*)
FROM whatsapp_inbound_events
WHERE status = 'dead_letter'
GROUP BY account_id;

-- Recent failed sends
SELECT id, conversation_id, error_code, error_title, created_at
FROM messages
WHERE status = 'failed'
ORDER BY created_at DESC
LIMIT 20;

-- Active broadcasts
SELECT id, name, status, total_recipients, sent_count, failed_count
FROM broadcasts
WHERE status IN ('sending', 'sent')
ORDER BY created_at DESC;
```

Worker `/health` exposes session summaries and queue counts
(`queued`, `processing`, `failed`, `oldestQueuedAgeMs`) for the same
view without database access.

## 5. Backups and restore

- Back up Postgres before applying migrations. `whatsapp_auth` and the
  encrypted fallback tables hold session credentials — protect backups
  like secrets.
- Restoring an older backup restores the session state at that point;
  accounts may need re-pairing if the phone unlinked the device in the
  meantime.
- Encryption key rotation for AI keys, webhook secrets and the fallback
  auth store is covered in
  [encryption-key-rotation.md](./encryption-key-rotation.md).

## 6. Incident playbook

- **Worker unreachable** — check `docker compose ps`, worker logs and
  `/health`; confirm `WHATSAPP_WORKER_SECRET` matches on both services
  and `WHATSAPP_WORKER_URL` points at the worker. Sends fail with
  `whatsapp_provider_unavailable` (503) until it recovers; queued rows
  remain pending.
- **Session disconnected / reconnecting loop** — check
  `whatsapp_sessions.last_disconnect_code` and the disconnect table in
  the [provider guide](whatsapp-web-baileys.md#session-lifecycle-and-disconnect-codes).
  `401` needs a new QR, `403` means banned, `440` means another socket
  holds the session.
- **Conflict (440)** — make sure the embedded worker is not running
  alongside the worker service and only one replica holds the lease.
- **Broadcast stuck or sending too fast** — inspect queue status and
  lower `WHATSAPP_SEND_RATE_PER_SEC`; resume failed recipients through
  `/resume` with the appropriate scope, or cancel through the detail
  page / API / MCP.
- **Duplicate inbound or dead letters** — inspect
  `whatsapp_inbound_events`; processed/dead-letter receipts make retries
  idempotent, and `cleanup_whatsapp_inbound_events` prunes old rows.
- **Suspected ban risk** — pause broadcasts and automation on the
  number, review pacing, and rotate to a new number if WhatsApp blocks
  it.

See [connection troubleshooting](whatsapp-connection-troubleshooting.md)
for QR/session issues and [provider guide](whatsapp-web-baileys.md) for
architecture details.
