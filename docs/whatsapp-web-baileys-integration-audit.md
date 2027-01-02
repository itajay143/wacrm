# WhatsApp Web (Baileys) — project-wide integration audit (Phase 27)

Audited tree: fork `itajay143/wacrm` main `23ccbdf6c456252006d879f78ba0c15a73cd8ff7`
(2027-01-02, after Phase 23.5).

This audit traces every supported feature end to end — frontend → backend
route/lib → database schema/RPC → shared pipeline → worker process →
Baileys socket → WhatsApp Web — on the final Baileys-only tree, confirms
that no feature depends on the removed Meta Cloud API, and records the
reliable alternative for every capability WhatsApp Web does not offer.
It is a static + automated verification: the audit host has no deployed
app/worker, Docker daemon, real WhatsApp number or hosted Supabase, so
live behavior is not claimed here (see
[verification](./whatsapp-web-baileys-verification.md)).

## 1. Layers and data flow

```mermaid
flowchart TB
  UI[Next.js UI: Inbox / Broadcasts / Automations / Flows / AI / Settings / Contacts]
  API[App API routes + shared libs]
  DB[(Postgres: tables, RPCs, RLS, Storage)]
  PIPE[Shared inbound pipeline]
  WK[Baileys worker: SessionManager + durable spool + outbound queue + command consumer]
  WA[WhatsApp Web multi-device]

  UI --> API
  API -->|send-message / transport-baileys / worker-client| WK
  API -->|broadcast-queue enqueue| DB
  API --> DB
  WK -->|outbound queue rows, session commands| DB
  WK <-->|WebSocket, sendMessage, events| WA
  WK -->|POST /api/internal/whatsapp/events, shared secret| PIPE
  PIPE --> DB
  PIPE -->|automations, flows, AI auto-reply, public webhooks| API
```

- **Outbound**: every send path resolves the single transport
  (`src/lib/whatsapp/transport.ts` → `transport-baileys.ts`), which calls
  the worker's authenticated internal RPC (`POST /internal/send`,
  `worker/internal-server.ts`, bearer `WHATSAPP_WORKER_SECRET`) or, for
  broadcasts, writes `whatsapp_outbound_queue` rows that
  `worker/outbound-queue.ts` claims, paces and sends. The worker calls
  `sock.sendMessage` in `worker/session.ts`.
- **Inbound**: `worker/session.ts` receives Baileys events,
  `worker/event-normalizer.ts` normalizes them (`src/lib/whatsapp/baileys-events.ts`
  + `baileys-status.ts`), `worker/durable-event-sink.ts` writes them to the
  local encrypted spool (`worker/event-spool.ts`) before persisting them
  to `whatsapp_inbound_events`, and delivers them to
  `POST /api/internal/whatsapp/events` (or directly in embedded mode),
  which runs `src/lib/whatsapp/inbound-pipeline.ts`.

## 2. Static integration checks (final main)

Run against the non-test source tree and a clean PostgreSQL 16 replay of
all 94 migrations (`001`–`089` plus `092`–`098`):

| Check | Result |
| --- | --- |
| `.rpc()` names in `src/`, `worker/`, `mcp-server/src/`, `scripts/` vs schema functions | 42 used, **0 missing** |
| `.from()` table names vs schema tables + storage buckets (`avatars`, `chat-media`, `flow-media`) | 44 used, **0 missing** |
| `/api/...` literals in components/hooks/lib vs `src/app/**/route.ts` | all matched (only doc placeholders `/api/media/...`, `/api/media/chat-media/...`, `/api/v1` do not name a route) |
| Removed Cloud API routes (`/api/whatsapp/provider`, `/api/whatsapp/media/[mediaId]`, `/api/whatsapp/webhook`, `/api/whatsapp/templates/sync`, `/api/whatsapp/config/verify-registration`) | no route file and no runtime reference |
| `graph.facebook.com` / Meta transport / `cloud_api` runtime branch | 0 hits in runtime source (only migration `094` name and its verification hint) |
| `META_*` / `WHATSAPP_TEMPLATES_DRY_RUN` env vars in `.env.example`, Docker, Compose, CI | 0 hits |
| Meta-only columns dropped by `094` (`phone_number_id`, `waba_id`, `access_token`, `verify_token`, `app_secret_binding`, `registered_at`, `subscribed_apps_at`, `last_registration_error`, `mirror_inbound_media`, `meta_template_id`, `quality_score`, `rejection_reason`, `submission_error`, `header_handle`, `sample_values`, `last_submitted_at`) | 0 runtime references |
| Migration replay | 94 migrations + 7 `supabase/ci/*.sql` suites + new-project-grants + idempotent rerun of `094`–`098` passed |
| Automated suite at this head | 307 files / 3,354 tests passed; `tsc` clean; ESLint 0 errors / 0 warnings; production build ok; worker bundle 218,646 B |

### Route authentication summary

- **Admin/agent session routes** — `requireRole(...)` from
  `src/lib/auth/account.ts` (Supabase session cookie + account role):
  account, API keys, invitations, members, transfer-ownership, AI,
  automations, contacts tags, flows, quick replies, broadcasts, config,
  react, send, templates (`requireTemplateAdmin`). Session command routes
  delegate to `src/lib/whatsapp/session-routes.ts` (`requireRole('admin')`).
- **Public API v1** — `requireApiKey` (`src/lib/auth/api-context.ts`,
  hashed `api_keys`, account-scoped): messages, conversations, contacts,
  broadcasts, webhooks, me.
- **Machine routes** — constant-time shared-secret checks:
  `/api/internal/whatsapp/events` (`WHATSAPP_WORKER_SECRET`),
  `/api/automations/cron` and `/api/flows/cron` (`CRON_SECRET`).
- **Token/media routes** — `/api/invitations/[token]/{peek,redeem}`
  (invite token + rate limit), `/api/media/[bucket]/[...path]` (API key or
  authenticated session, bucket allow-list, signed redirect).
- **Public health** — `/api/health` (liveness + version) and
  `/api/whatsapp/health` (minimal Baileys session report, rate limited).

## 3. Feature-by-feature integration matrix (47 areas)

Legend — **Verified**: code traced end to end and automated tests exist
and pass at this head (live: none). **Removed**: capability was Meta-only
and is deleted with the Cloud API. **Unsupported**: WhatsApp Web has no
equivalent; alternative documented in §5. **Blocked**: needs a deployed
Docker host/real number; static checks and tests only.

| # | Feature / area | End-to-end trace | Status and evidence |
| --- | --- | --- | --- |
| 1 | WhatsApp config + session admin (Baileys-only) | `whatsapp-config.tsx`, `whatsapp-connect.tsx`, `use-whatsapp-session.ts` → `GET/PATCH/DELETE /api/whatsapp/config`, `/api/whatsapp/session/{connect,disconnect,logout,restart,status}` → `whatsapp_config`, `whatsapp_sessions`, `whatsapp_session_commands` → `session-manager.ts`, `command-consumer.ts` → `session.ts` socket | Verified — `config/route.test.ts`, `session-routes.test.ts`, `session/status/route.test.ts`, `whatsapp-config.test.tsx`, `whatsapp-connect.test.tsx`, `use-whatsapp-session.test.tsx` |
| 2 | Worker runtime assembly, config validation, embedded mode | `worker/index.ts`, `worker/runtime.ts`, `worker/config.ts`, `worker/embedded.ts`; `instrumentation.ts` gated by `ENABLE_EMBEDDED_WHATSAPP_WORKER` | Verified — `runtime.test.ts`, `config.test.ts`, `embedded.test.ts`, `integration.test.ts` |
| 3 | Session manager: DB lease claim/renew/release, heartbeat, reconcile, parallel stop | `worker/session-manager.ts`; lease RPCs in `076`; `runtime.ts` stop | Verified — `session-manager.test.ts`, `runtime.test.ts`; lease renewal has in-flight guard (Phase 23.4) |
| 4 | QR pairing / connect / status / restart / disconnect / logout | `whatsapp-connect.tsx`, `use-whatsapp-session.ts` → session routes → command consumer → `worker/session.ts`, `worker/qr.ts` (in-memory 60 s TTL) | Verified (live QR scan blocked) — `session.test.ts`, `qr.test.ts`, `whatsapp-connect.test.tsx` |
| 5 | Auth-state stores (Postgres `whatsapp_auth` + encrypted Supabase fallback) | `worker/auth-store.ts`; migration `077` | Verified — `auth-store.test.ts` |
| 6 | Inbound text (live `notify`) | `session.ts` → `event-normalizer.ts` → spool → `whatsapp_inbound_events` → `/api/internal/whatsapp/events` → `inbound-pipeline.ts` → `contacts`, `conversations`, `messages` | Verified — `baileys-events.test.ts`, `event-normalizer.test.ts`, `inbound-pipeline.test.ts`, `worker/integration.test.ts` |
| 7 | Inbound offline/backlog (`append`) | `session.ts` (`includeAppend`) → same pipeline | Verified — `session.test.ts`, `baileys-events.test.ts` |
| 8 | Inbound media (download/decrypt, MIME/size caps, `chat-media`, placeholders) | `worker/media.ts`, `baileys-media.ts` → `chat-media` bucket → `/api/media/chat-media/...` → `message-bubble.tsx` | Verified — `media.test.ts`, `baileys-media.test.ts`, `src/app/api/media/[bucket]/[...path]/route.test.ts` |
| 9 | Inbound reactions (pending parking + sweep) | `session.ts` → `whatsapp_pending_reactions` → `reactions.ts`, `message_reactions`; `/health` sweep summary | Verified — `reactions.test.ts`, `session.test.ts`, `health/route.test.ts` |
| 10 | Inbound statuses/receipts (ladder, pending statuses, broadcast mirror, multi-part) | `baileys-status.ts` → `message-status-sync.ts` → `messages.status` / `broadcast_recipients`; `pending_message_statuses` | Verified — `baileys-status.test.ts`, `message-status-sync.test.ts`, `broadcast-recipient-webhook.test.ts` |
| 11 | Inbound native interactive replies | `baileys-interactive.ts` → `baileys-events.ts` → `inbound-pipeline.ts` | Verified — `baileys-interactive.test.ts`, `inbound-pipeline.test.ts` |
| 12 | Inbound numbered-text fallback replies | `worker/session.ts` prompt tracking + `messages.interactive_payload` DB fallback → `baileys-interactive.ts` | Verified — `session.test.ts`, `baileys-interactive.test.ts` |
| 13 | Identity: PN/LID, `wa_jid`/`wa_lid`, `contact_identities`, merge | `wa-identity.ts`, `jid.ts`, `src/lib/contacts/identity.ts`; migrations `086`, `097`; `merge_contacts` | Verified — `wa-identity.test.ts`, `jid.test.ts`, `inbound-pipeline-identity.test.ts`, `inbound-pipeline-identity-resolution.test.ts` |
| 14 | Outbound text (inbox, API v1) with quote context | `message-thread.tsx` / `/api/whatsapp/send` / `/api/v1/messages` → `send-message.ts` → `transport-baileys.ts` → worker `/internal/send` → `session.ts` `sendText` | Verified — `send-message.baileys.test.ts`, `transport-baileys.test.ts`, `send/route.test.ts`, `v1/messages/route.test.ts` |
| 15 | Outbound media (image/video/audio PTT/document, stored refs, SSRF-guarded URLs) | composer / `upload-media.ts` → `send-message.ts` → `session.ts` `sendMedia` → `worker/media.ts` | Verified — `send-message.baileys.test.ts`, `session.test.ts`, `media.test.ts`, `src/lib/media/*.test.ts` |
| 16 | Outbound templates (local render: media/text/interactive, numbered fallback, multi-part keys) | template picker / broadcast wizard / automations / flows / API → `sendTemplate` → `template-render.ts`, `template-body.ts` → `session.ts` → `messages.whatsapp_message_parts` | Verified — `template-render.test.ts`, `template-body.test.ts`, `session.test.ts`, `send-message.baileys.test.ts` |
| 17 | Outbound interactive buttons/lists (native + numbered fallback) | `interactive-builder` / `template-render.ts` → `sendInteractiveButtons`/`List` → `session.ts` | Verified — `baileys-interactive.test.ts`, `session.test.ts` |
| 18 | Outbound reactions | `message-bubble.tsx` → `POST /api/whatsapp/react` → `reactions.ts` → `transport-baileys.ts` `sendReaction` → `session.ts` | Verified — `react/route.test.ts`, `reactions.test.ts`, `transport-baileys.test.ts` |
| 19 | Typing indicator / read receipts | composer / AI typing → `transport.sendTyping` → `session.ts` (`sendPresenceUpdate`, `readMessages`) | Verified — `session.test.ts`, `transport-baileys.test.ts` |
| 20 | Quoted replies/reactions to bot/flow/automation/AI/broadcast messages | `message-keys.ts`, `whatsapp_message_key` + `whatsapp_message_parts` on every send path (`send-message.ts`, `engine-send.ts`, `broadcast-message.ts`) | Verified — `message-keys.test.ts`, `send-message.baileys.test.ts`, `broadcast-message.test.ts`, `inbound-pipeline.test.ts` |
| 21 | Local templates CRUD/validation (submit/edit/delete; local mode) | `template-manager.tsx` → `/api/whatsapp/templates/submit`, `/api/whatsapp/templates/[id]` → `message_templates` (`status` DEFAULT `APPROVED`, no Meta fields) | Verified — `templates/local-mode.test.ts`, `templates/submit/route.test.ts`, `templates/[id]/route.test.ts`, `template-validators.local.test.ts` |
| 22 | Meta template submit/sync/approval lifecycle + webhook | removed with Cloud API (`094` drops Meta template columns; routes deleted) | Removed — no route/module; negative assertions in `templates/local-mode.test.ts` |
| 23 | Template usage across inbox picker, broadcast wizard, automations, flows, API v1, MCP | shared `template-render.ts` / `template-body.ts`; `resolveTemplateRow` local-only | Verified — `template-body.test.ts`, `outbound-queue.test.ts`, `session-manager.test.ts`, `template-picker.test.tsx`, `automation-builder.test.tsx`, `step1-choose-template.test.tsx` |
| 24 | Broadcasts over the Baileys queue (enqueue, queue/resume, claim/pacing/send, inbox message, recipient/finalize, cancel) | wizard → `/api/whatsapp/broadcast`, `/{id}/queue`, `/{id}/resume`, `/{id}/cancel` → `broadcast-queue.ts`, `broadcast-core.ts`, `broadcast-resume.ts`, `broadcast-cancel.ts` → `whatsapp_outbound_queue`, `broadcast_recipients`, `broadcasts` → `worker/outbound-queue.ts` → `session.ts` `sendTemplate` → `record_broadcast_message` (`095`) | Verified — `broadcast-queue.test.ts`, `broadcast-core.test.ts`, `broadcast-resume.test.ts`, `broadcast-cancel.test.ts`, `broadcast-message.test.ts`, `outbound-queue.test.ts`, `broadcast/**/route.test.ts` |
| 25 | Broadcasts Cloud API inline fan-out | removed with Cloud API | Removed — no runtime branch; `broadcast/**` routes only enqueue queue rows |
| 26 | Automations: triggers, send steps, wait, wait_for_reply, cron, assign_conversation | builder → `/api/automations`, `/api/automations/[id]`, `/api/automations/[id]/duplicate`, `/api/automations/engine`, `/api/automations/cron` → `src/lib/automations/*` → `engine-send.ts` → `transport-baileys.ts` | Verified — `automations/engine.test.ts`, `automations/cron/route.test.ts`, `engine-send.baileys.test.ts`, `automation-builder.test.tsx`; `assign_conversation` round-robin is deterministic "First member" (documented) |
| 27 | Flows: nodes, sends, reply matching, collect_input, handoff, cron timeout | builder → `/api/flows`, `/api/flows/[id]`, `/api/flows/[id]/activate`, `/api/flows/[id]/runs`, `/api/flows/templates`, `/api/flows/cron` → `src/lib/flows/*` → `engine-send.ts`; handoff pauses AI and fires `conversation_assigned` | Verified — `flows/engine.test.ts`, `flows/cron/route.test.ts`, `engine-send.baileys.test.ts`, `flow-editor-state.test.ts`, `flows/[id]/runs/route.test.ts` |
| 28 | AI auto-reply (config, draft, send, typing, handoff, knowledge, playground) | `agents/page.tsx`, `ai-config.tsx`, `ai-knowledge.tsx` → `/api/ai/{config,autoreply/[conversationId],draft,knowledge,knowledge/[id],knowledge/reindex,playground,test,usage}` → `src/lib/ai/*` → `engineSendText` → `transport-baileys.ts` | Verified — `ai/auto-reply.test.ts`, `ai/config/route.test.ts`, `ai/draft/route.test.ts`, `ai/knowledge/route.test.ts`, `ai/playground/route.test.ts`, `ai/test/route.test.ts`, `ai/usage/route.test.ts`, `ai-config.test.tsx` |
| 29 | Inbox UI (send/reply/media/interactive/template, unread, 24 h timer, reactions, presence) | `src/app/(dashboard)/inbox/page.tsx`, `src/components/inbox/**`, `use-presence.ts`, `use-browser-notifications.ts`; direct Supabase RLS + send APIs | Verified — `message-thread.test.tsx`, `conversation-list.test.tsx`, `contact-sidebar.test.tsx`, `message-composer*.test.tsx`, `use-presence.test.tsx`, `use-browser-notifications.test.tsx` |
| 30 | Contacts / pipelines / notifications / dashboard | `contacts/page.tsx`, `pipelines/page.tsx`, `notifications/page.tsx`, `dashboard/page.tsx`; direct Supabase RLS; `dashboard_overview` (`092`/`094`); `contact_identities` | Verified — `contacts/page.test.tsx`, `pipelines/*.test.tsx`, `notifications/*.test.tsx`, `dashboard/page.test.tsx`, `migration-092.test.ts` |
| 31 | Dashboard health endpoint + chip | `whatsapp-health-chip.tsx` → `GET /api/whatsapp/health` → `whatsapp_sessions` (`baileysHealthFromRow`) | Verified — `health/route.test.ts`, `whatsapp-health.test.ts`, `whatsapp-health-chip.test.tsx` |
| 32 | Settings / onboarding (config, overview, connect, sessions, team, API keys) | `settings/page.tsx`, `settings-overview.tsx`, `whatsapp-config.tsx`, `whatsapp-connect.tsx`, `sessions-card.tsx`, `api-keys-settings.tsx`, `members-tab.tsx` | Verified — `settings-overview.test.tsx`, `whatsapp-config.test.tsx`, `whatsapp-connect.test.tsx`, `settings/page.test.tsx`, `src/lib/api-keys/keys.test.ts`, `src/lib/api-keys/store.test.ts`, `src/lib/api-keys/scopes.test.ts`; `api-keys-settings.tsx` itself has no dedicated component test (API layer covered) |
| 33 | Public API v1: messages, conversations, contacts, me | `src/app/api/v1/**` → shared libs → `transport-baileys.ts` / Supabase | Verified — `v1/messages/route.test.ts`, `v1/conversations/route.test.ts`, `v1/conversations/[id]/messages/route.test.ts`, `v1/contacts/route.test.ts`, `v1/me/route.test.ts`, `baileys-send.test.ts`, `malformed-ids.test.ts` |
| 34 | Public API v1 broadcasts | `src/app/api/v1/broadcasts/**` → `broadcast-core.ts`, `broadcast-queue.ts`, `broadcast-cancel.ts` | Verified — `v1/broadcasts/route.test.ts`, `v1/broadcasts/[id]/route.test.ts`, `v1/broadcasts/[id]/cancel/route.test.ts` |
| 35 | Public API v1 webhooks management + outbound delivery | `src/app/api/v1/webhooks/**`, `src/lib/webhooks/*` | Verified — `v1/webhooks/route.test.ts`, `src/lib/webhooks/*.test.ts` |
| 36 | MCP server (tools over API v1) | `mcp-server/src/tools/{read,write,broadcast}.ts`; `send_message`, `send_broadcast`, `cancel_broadcast`; Baileys-only copy | Verified — `src/mcp-server-contract.test.ts`, `mcp-server` typecheck |
| 37 | Auth/account/security (middleware, roles, API keys, rate limits, internal secret, media auth) | `src/middleware.ts`, `src/lib/auth/*`, `src/app/api/account/**`, `src/app/api/internal/whatsapp/events/route.ts`, `src/app/api/media/[bucket]/[...path]/route.ts` | Verified — `middleware.test.ts`, `auth/*.test.ts`, `account/**/route.test.ts`, `internal/whatsapp/events/route.test.ts`, `media/[bucket]/[...path]/route.test.ts`, `rate-limit.test.ts` |
| 38 | Cron/background jobs (automations cron, flows cron, internal events route) | `automations/cron/route.ts`, `flows/cron/route.ts`, `internal/whatsapp/events/route.ts`; secret-authenticated | Verified — `automations/cron/route.test.ts`, `flows/cron/route.test.ts`, `internal/whatsapp/events/route.test.ts` |
| 39 | Embedded worker mode (`ENABLE_EMBEDDED_WHATSAPP_WORKER`) | `src/instrumentation.ts` → `worker/embedded.ts` → `worker/runtime.ts`; direct deliverer into `inbound-pipeline.ts`; durable sink + spool | Verified — `embedded.test.ts`, `runtime.test.ts`, `integration.test.ts` |
| 40 | Docker / Compose deployment (app + worker, profile, healthchecks) | `Dockerfile`, `docker-compose.yml`, `scripts/deploy-config.test.ts`, `docs/docker.md` | Blocked (live) — static `deploy-config.test.ts` passes; no Docker daemon on the audit host |
| 41 | Migrations + CI SQL checks | `supabase/migrations/*.sql` (94 files), `supabase/ci/*.sql` (7 suites + new-project-grants pair), `scripts/verify-schema` assertions | Verified — clean PG16 replay, checks before/after `094`–`098` idempotent rerun |
| 42 | Live verification harness (`npm run verify:whatsapp-web`) | `scripts/verify-whatsapp-web.mjs`, `scripts/verify-whatsapp-web.test.ts` | Verified (tests); live run blocked — harness expectations updated for the final architecture in Phase 29 |
| 43 | 24-hour guardrail | `session-window.ts`, `whatsapp_config.enforce_24h_window`, `WHATSAPP_ENFORCE_24H_WINDOW` kill switch; checked in `send-message.ts`, flows/automations sends; inbox timer/template gate | Verified — `session-window.test.ts`, `send-message.test.ts`, `engine-send.baileys.test.ts`, `use-window-guardrail.test.tsx`, `whatsapp-config.test.tsx` |
| 44 | Secret rotation (`secrets:reencrypt`, keyring, auth-state tables) | `scripts/reencrypt-secrets.mts`, `src/lib/whatsapp/secret-rotation.ts`, `encryption.ts`; `supabase/ci/secret-columns-checks.sql` | Verified — `secret-rotation.test.ts`, `encryption.test.ts`, CI SQL check |
| 45 | Media storage/proxy for Baileys (`/api/media/chat-media/...`) | `worker/media.ts` uploads to private `chat-media`; `src/app/api/media/[bucket]/[...path]/route.ts` (ownership + signed redirect) | Verified — `media/[bucket]/[...path]/route.test.ts`, `media.test.ts`, `blob-cache.test.ts` |
| 46 | Legacy Meta media proxy (`/api/whatsapp/media/[mediaId]`) | removed with Cloud API (`094` drops `whatsapp_config` Meta credentials; route + `legacy-meta-media.ts` deleted) | Removed — no route/module; historical Meta media links are unavailable (documented) |
| 47 | Meta-only capabilities WhatsApp Web does not offer | — | Unsupported — alternatives and accepted limits in §5 and the [known limitations](./whatsapp-web-baileys.md#known-limitations-and-accepted-scope) |

**Status counts:** 40 Verified, 4 Removed (22, 25, 46, plus 21's local-only
replacement), 1 Blocked (40), 1 Unsupported (47). **Live: none.**

## 4. No feature depends on the removed Cloud API

- Every send path goes through `transport.ts` → `transport-baileys.ts`
  (`getTransport` returns the Baileys adapter; there is no provider
  switch), or through `whatsapp_outbound_queue` rows that
  `worker/outbound-queue.ts` sends over the Baileys session.
- Inbound events reach the app only through the worker's internal route
  and the shared pipeline; there is no webhook route, signature check or
  Meta Graph client left in the tree.
- Templates are local rows (`message_templates`, `status` DEFAULT
  `APPROVED`, no `source`/Meta lifecycle columns); `template-render.ts`
  renders them without any network call.
- Health, dashboard setup and the inbox banner read the Baileys session
  (`whatsapp_sessions`, `baileysHealthFromRow`, `dashboard_overview`),
  not `whatsapp_config` Meta status.
- The database no longer has a `provider` discriminator or any Meta-only
  column (migration `094`), and no runtime code references one.
- The 12 integration defects reported by the earlier pre-removal audit
  (WACR-26 P1–P12) are all resolved on this tree: flow handoff pauses AI
  and fires `conversation_assigned` (P1), outbound-queue lease renewal
  starts for every claimed row before pacing (P2), dashboard KPIs include
  cancelled broadcasts (P3), setup/inbox banner read session state (P4),
  flow tag pickers use the shared `useUserTags` hook (P5), `headerMediaId`
  is gone from the provider-neutral contract (P6), AI "Take over" fires
  `conversation_assigned` (P7), automation template sends persist the
  per-send `headerMediaUrl` override (P8), template text headers persist
  substituted text (P9, migration `093`), `assign_conversation`
  round-robin is a deterministic "First member" (P10, documented), worker
  shutdown stops sessions in parallel and reclaims shutdown-race commands
  (P11), and the legacy broadcast route resolves LID-only recipients
  (P12, Phase 22.4).

## 5. Unsupported capabilities and reliable alternatives

| Capability (Cloud API only) | Reliable alternative on WhatsApp Web (Baileys) |
| --- | --- |
| Meta template approval, quality rating, category review | Local templates in `message_templates` are active immediately (`status = APPROVED`); product validators still enforce Meta-compatible limits (body ≤1024, ≤3 buttons, media header URL, contiguous `{{1}}` variables). No submission, sync or approval webhook exists. |
| Meta template lifecycle webhooks | Not needed: templates never wait for approval; edits/deletes are local. |
| WABA registration/subscription and Meta phone health/quality/tier | Baileys session health: `whatsapp_sessions` status, phone, push name, last disconnect code, last error, reconnect attempts (`baileysHealthFromRow`, `GET /api/whatsapp/health`, dashboard chip). |
| Server-side Meta 24-hour window enforcement | App-side guardrail enforced on every send path (`session-window.ts`), per-account toggle `whatsapp_config.enforce_24h_window` (`PATCH /api/whatsapp/config`) and global kill switch `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off`; inbox timer/template gate. |
| Meta BSUID addressing (`wa_user_id`) | Contacts are addressed by phone/PN JID or LID (`resolveBaileysSendTarget`, `contact_identities`, `merge_contacts`). A BSUID-only legacy contact links to a LID-only contact only after phone/PN disclosure or manual merge (LIM-021/LIM-046). |
| Meta media-id proxying / historical media backfill | Inbound media is downloaded by the worker and stored in the private `chat-media` bucket, served through `/api/media/chat-media/...`; historical Meta media links are unavailable (owner waived legacy data migration, LIM-044). |
| Groups, status broadcasts, newsletters, bots | Out of scope; `isIgnoredInboundChatJid` drops non-PN/LID chats from ingestion; no group UI (LIM-047). |
| Full history sync | Disabled (`syncFullHistory: false`); live `notify` stanzas and offline `append` stanzas (messages sent while the worker was down) are processed (LIM-048). |
| Message edits/revokes (`protocolMessage`) | Ignored; CRM history is append-only and keeps the original text (LIM-049). |
| Multiple WhatsApp numbers per account / multi-replica worker | One session per account (`whatsapp_config.account_id` unique, DB lease); embedded worker is single-replica only (LIM-050). |
| Unsupported inbound message types (polls, contacts, location cards, …) | Stored as `[Unsupported message type: <contentKey>]` placeholders so agents still see the row and automation triggers fire (LIM-051). |
| Unbounded inbound media | Caps: 16 MB inbound, 5 MB outbound image / 16 MB other, bounded download concurrency (`WHATSAPP_MEDIA_CONCURRENCY`, 1–4), 60 s timeout, 2 attempts; failures become readable placeholders (LIM-052). |
| Persistent pairing QR | In-memory `QrStore` with 60 s TTL, never logged or persisted; reconnect for a fresh QR after a worker restart (LIM-053). |
| Localized worker logs/audit rows | Worker logs, stored audit rows and pre-localization queue strings stay English; the app localizes known worker error codes and passes unknown codes through (LIM-054). |

## 6. Unavoidable limitations

These are protocol/product limits of WhatsApp Web, not integration gaps;
they are documented with their tests in the
[known limitations](./whatsapp-web-baileys.md#known-limitations-and-accepted-scope)
section and the verification doc's S1–S45 checklist:

- Baileys is an unofficial WhatsApp Web client: ToS/ban risk and
  protocol-change risk, pinned `baileys` 7.4.0 (LIM-040).
- Per-account/chat ordering in the durable event outbox: a retrying head
  event holds back later events in the same chat until it succeeds or is
  dead-lettered (LIM-003, documented).
- Protocol-cache misses after retention expiry: `getMessage` returns
  `undefined` for expired/evicted/undecryptable messages; CRM quotes and
  reactions resolve from `messages` rows, not the cache (LIM-014).
- Unquoted replies to a broadcast within 7 days fall back to the
  latest-recipient heuristic; explicit quotes attribute to the quoted
  recipient (LIM-031, documented).
- `assign_conversation` round-robin mode is a deterministic "First
  member" (documented in the builder).
- Live verification (deployed Docker host, real number/QR, hosted
  Supabase) is an operator step and is not claimed by this audit.

## 7. Re-running the audit

1. `npx tsc --noEmit`, `npx eslint .`, `npx vitest run` in a fresh
   worktree (`npm ci` first).
2. Replay `supabase/migrations/*.sql` on a clean PostgreSQL 16 database
   and run every `supabase/ci/*.sql` check (plus the
   `new-project-grants-before` → `064` → `new-project-grants-after`
   sequence), then re-run `094`–`098` for idempotency.
3. Re-run the static checks of §2 against the tree: compare `.rpc()` and
   `.from()` names with the replayed schema, `/api/...` literals with
   `src/app/**/route.ts`, and grep for the removed routes, Meta hosts,
   `cloud_api` branches, `META_*` env vars and the dropped columns.
4. `npm run build` with CI dummy env and `npm run worker:build`; confirm
   the worker bundle stays under the 250,000-byte budget.
5. For live behavior, follow the
   [verification guide](./whatsapp-web-baileys-verification.md) on a
   deployed host.
