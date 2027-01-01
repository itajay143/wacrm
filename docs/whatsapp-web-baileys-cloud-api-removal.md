# Cloud API removal — data-preservation migration strategy

Status: **prepared, gated — DO NOT MERGE OR DEPLOY YET.** The removal
branch exists as a draft PR and must stay unmerged until the removal
gate at the bottom of this document is satisfied.

This document is the operator runbook for retiring the Meta WhatsApp
Cloud API provider from wacrm. It covers the database conversions that
must run **before** the removal build is deployed, how to back up and
roll back, and what still has to happen before the removal PR may
merge.

## 1. What changes in the removal build

The removal branch (`feat/wacr-16-cloud-api-removal-prep`, draft PR):

- **Transport**: WhatsApp Web (Baileys) is the only transport. The Meta
  transport (`transport-meta.ts`), `meta-api.ts`, webhook route, Meta
  template sync/submit lifecycle, Meta phone health and registration
  helpers are deleted. An explicit legacy `whatsapp_config.provider =
  'cloud_api'` row fails closed with an actionable "Cloud API is no
  longer supported" error.
- **Defaults**: `normalizeProvider`, `normalizeConfigProvider`,
  `loadAccountProvider`, the worker session manager and the UI default
  to `baileys`. Migration `094_whatsapp_provider_default.sql` flips the
  database defaults for `whatsapp_config.provider` and
  `messages.provider` to `'baileys'` (no existing row is rewritten by
  the migration; the data script does that).
- **UI / API**: Settings → WhatsApp is the QR/session panel plus the
  24-hour guardrail toggle; templates are local-only (no Meta review,
  sync or approval states); the health chip and settings tile are
  session-based; `POST /api/whatsapp/config` is gone and
  `PATCH /api/whatsapp/config` only accepts `{ provider: 'baileys' }`;
  the webhook, verify-registration and template-sync routes are gone.
- **Media compat window**: historical `messages.media_url =
  /api/whatsapp/media/<mediaId>` rows and legacy template
  `header_media_url` pointers keep working through a guarded read-only
  proxy (`src/lib/whatsapp/legacy-meta-media.ts`) **only** while the
  account still has a stored Meta `access_token`. Accounts without a
  token get 404. `npm run migrate:legacy-media` backfills both message
  and template media into `chat-media`; the route and module are
  deleted with the Step 5 schema drop.
- **Env / CI / docs**: `META_APP_SECRET`, `META_APP_ID`,
  `META_API_VERSION` and `WHATSAPP_TEMPLATES_DRY_RUN` are removed from
  `.env.example`, CI and vitest; `ENCRYPTION_KEY` / `ENCRYPTION_KEYS`
  stay (AI keys, webhook endpoint secrets and legacy encrypted values).
- **Wave-A + PR #25 features preserved**: the branch is rebased onto fork
  main `207928c` (PRs #19–#25) and keeps the contact identity map
  (`086_contact_identity_map.sql`: `contact_identities`,
  `contact_lid_mappings`, `merge_contacts`), outbound queue kinds and
  links (`087_whatsapp_outbound_queue_links_kinds.sql`), durable inbound
  events + message cache + pending reactions
  (`088_whatsapp_inbound_reliability.sql`), all-part message persistence
  (`089_whatsapp_message_parts.sql`), broadcast cancellation (`085`),
  worker localization, tenancy checks and the Phase 19 deployment/harness
  updates (extended `verify:whatsapp-web` with endpoint guards, feature
  schema probes and recovery counts, S35–S45 soak checklist, and the new
  `WHATSAPP_MESSAGE_CACHE_*` / `WHATSAPP_MEDIA_*` /
  `WHATSAPP_PENDING_REACTION_SWEEP_MS` worker variables). The PR #25
  fixes/cleanup are preserved on the Baileys-only contract: flow handoff
  AI pause + `conversation_assigned` + assignee/tag pickers, outbound
  batch lease renewal, cancelled dashboard KPIs/provider-aware setup
  (092), inbox `/api/whatsapp/health` check, deterministic “First member”
  round-robin, `headerMediaId` removed from the provider-neutral
  contract, automation template header persistence, resolved template
  text header (093), parallel shutdown/command reclaim, and Phase 21
  dead-code/i18n cleanup.
- **Not in this PR — Step 5 schema drop**: the destructive migration
  that drops the Meta-only columns (`whatsapp_config`: `phone_number_id`,
  `waba_id`, `access_token`, `verify_token`, `app_secret_binding`,
  `registered_at`, `subscribed_apps_at`, `last_registration_error`,
  `connected_at`, `mirror_inbound_media`; `message_templates`:
  `meta_template_id`, `quality_score`, `rejection_reason`,
  `submission_error`, `header_handle`, `sample_values`,
  `last_submitted_at`), relaxes the template status check, drops the
  Meta template index, deletes the legacy media compat route/module, and
  updates `secret-rotation.ts` + `supabase/ci` checks. It is prepared as
  `supabase/migrations/086_whatsapp_cloud_api_schema_drop.sql` on the
  separate branch `feat/wacr-16-cloud-api-schema-drop` (not merged, no
  PR) and is **not** part of the removal PR. The migration refuses to
  run while any `whatsapp_config.provider = 'cloud_api'` row or
  `APPROVED` `source = 'meta'` template remains.

## 1.1 Decisions (Phase 16.3)

These product/architecture questions were open after the removal prep
and are settled here for the removal and schema-drop waves:

| Question | Decision | Reasoning |
| --- | --- | --- |
| `whatsapp_config.mirror_inbound_media` column | **Keep the column until Step 5**, then drop it in `095_whatsapp_cloud_api_schema_drop.sql`. No data conversion. The migration report lists accounts with it enabled as a read-only note. | The mirror-inbound-media module is deleted on the removal branch and nothing reads the flag anymore. Dropping a column is irreversible schema surgery that belongs to the Step 5 schema-drop wave, not to the data-preserving removal branch; the data script reports it so operators can confirm no account relied on it. |
| Legacy media compatibility window | Keep the guarded read-only `/api/whatsapp/media/[mediaId]` compat proxy (backed by `legacy-meta-media.ts`) for the whole removal wave; it is removed by the Step 5 schema-drop migration (`095`) once the media backfill has run and been verified. Operators should run `migrate:legacy-media -- --apply` inside Meta's ~30-day retention window; the compat proxy must not outlive Step 5 and should be retired no later than ~30 days after the data migration apply (after that Meta has already purged the media). | Meta deletes Cloud API media after about 30 days, so the proxy only buys time to backfill into `chat-media`. Deleting it on the removal branch would break historical chats for accounts still holding a token; leaving it after Step 5 would keep a Meta Graph API dependency and encrypted `access_token` alive. Backfill + a bounded compat window gives zero-downtime history while letting the schema drop remove the token column. |
| Historical Meta message identifiers (`messages.message_id`, `broadcast_recipients.whatsapp_message_id`, `pending_message_statuses.wamid`, `flow_runs.last_prompt_message_id`) | **Keep as opaque historical values, no rewrite.** `flow_run_events.payload` is dual-read/dual-written: `migrate-cloud-api-data` backfills `provider_message_id` from `meta_message_id` and the flow runner checks both keys; `messages.whatsapp_message_key` stays for Baileys rows. | These ids are audit/history fields and status-correlation keys, not provider routing. Rewriting them would risk collisions with Baileys ids and break duplicate-inbound detection for rows still in flight; dual-read keeps the flow runner correct across the transition. |
| `whatsapp_config.provider` and `messages.provider` columns | **Keep both columns and their CHECK constraints** (`'cloud_api' | 'baileys'`). Migration `094` flips only the column defaults to `'baileys'`; legacy `cloud_api` rows fail closed until `migrate-cloud-api-data --apply` flips `whatsapp_config.provider` (preserving `status`). `messages.provider` stays as historical fact. | Keeping the column makes the data migration idempotent, lets the removal build fail closed with an actionable message for unmigrated accounts, and keeps rollback to the old build possible before Step 5. The schema drop (`095`) removes only the Meta-only columns; both provider columns and their CHECK constraints stay. |
| Legacy Meta templates (`message_templates.source='meta'`) | `APPROVED` rows are converted to the local contract (`source='local'`, `status='APPROVED'`, Meta lifecycle columns cleared, `header_media_url` kept); all other statuses are archived as `DISABLED` (source stays `meta`). Runtime template resolution is **local-only** (`resolveTemplateRow` filters `source='local'`). The `source` CHECK and the Meta lifecycle columns stay until Step 5; `095` drops the Meta lifecycle columns, sets `source` DEFAULT `local`, and keeps the `source` CHECK for archived rows. | Local templates are the only sendable templates under Baileys; archiving non-APPROVED rows preserves history without offering broken sends. Converting in place avoids deleting customer content and keeps broadcast/automation references working. |
| Provider selection surface | Provider lookup (`broadcast-provider.ts`) and the Cloud API UI path are deleted. `GET /api/whatsapp/provider` returns only `{ provider: 'baileys', local_templates: true, enforce_24h_window }`; `PATCH /api/whatsapp/provider` toggles `enforce_24h_window`. `PATCH /api/whatsapp/config` accepts only `{ provider: 'baileys' }` (rejects `cloud_api` with 400) for API compatibility; `DELETE /api/whatsapp/config` resets the session/config. | With one transport there is no provider switch to expose; keeping the tiny GET/PATCH surface avoids breaking existing clients and the settings guardrail toggle. |
| Template media headers pointing at legacy `/api/whatsapp/media/<id>` | `migrate-cloud-api-data` flags them (`templates.legacyMediaHeaderUrl`); `migrate-legacy-media` downloads/uploads each media id once per run (shared cache with message rows) and rewrites `message_templates.header_media_url` in the same transaction, with rollback SQL and a remaining-row check. | Converted templates keep their `header_media_url`; without backfilling it they would break as soon as the compat proxy is retired in Step 5. Sharing the download cache avoids duplicate Graph API calls when a message and template reference the same media. |

## 2. Data inventory and conversion rules

All conversions are additive/update-only. No row is deleted and no
column is dropped in the removal wave.

| Data | Rule | Script step |
| --- | --- | --- |
| `whatsapp_config.provider` still `cloud_api` | Flip to `baileys`. **Never touch `status`** (worker mirror, inbox banner and dashboard RPC depend on it). Accounts then need a QR pairing in Settings → WhatsApp. | `migrate-cloud-api-data` |
| `message_templates` `source='meta'`, `status='APPROVED'` | Convert to the local template contract: `source='local'`, `status='APPROVED'`, clear `meta_template_id`, `quality_score`, `rejection_reason`, `submission_error`, `last_submitted_at`, `header_handle`, `sample_values`. `header_media_url` is kept. Media-header rows converted without a `header_media_url` are flagged as warnings (they need a URL before sending). | `migrate-cloud-api-data` |
| `message_templates` `source='meta'`, any other status | Archive as `status='DISABLED'`; `source` stays `'meta'` so history remains visible. Non-APPROVED rows were never sendable over Baileys anyway. | `migrate-cloud-api-data` |
| `flow_run_events.payload.meta_message_id` | Backfill `payload.provider_message_id` from `payload.meta_message_id`; keep the legacy key for dual-read. The flow runner checks both keys for duplicate inbound detection. | `migrate-cloud-api-data` |
| BSUID-only contacts (`wa_user_id` set, no phone / `wa_jid` / `wa_lid`) | **Reported, not merged.** Baileys cannot address a BSUID with no JID/LID. The report lists each contact, any phone/JID/LID alias it holds in `contact_identities` (secondary aliases from a merged duplicate) and any account-scoped candidate matched by `wa_username` to a contact that does have a phone/JID/LID for manual linking. Migration `086` already backfills `contact_identities` / `contact_lid_mappings` and merges duplicate contacts before this report runs. They become addressable again when the customer writes in over WhatsApp Web (which backfills JID/LID) or an operator links them. | `migrate-cloud-api-data` (report) |
| Legacy media rows `messages.media_url LIKE '/api/whatsapp/media/%'` | Backfill into the private `chat-media` bucket while the media is still inside Meta's ~30-day retention: download via Graph API with the account's decrypted token, upload to `account-<id>/legacy-meta-<mediaId>.<ext>` (stable path, upsert), rewrite `media_url` to `/api/media/chat-media/...`. Rows without a token, expired rows, files over the 16 MB bucket limit and failures are reported; they stay on the compat proxy (or show unavailable if no token). | `migrate-legacy-media` |
| Legacy template media `message_templates.header_media_url LIKE '/api/whatsapp/media/%'` | Same backfill: download/upload once per `(account, mediaId)` (shared with message rows) and rewrite `header_media_url` in the same transaction. Flagged in the data-migration report as `templates.legacyMediaHeaderUrl`. | `migrate-legacy-media` |
| `messages.provider` | Left as historical fact (`cloud_api` rows keep their value). Schema default is `baileys` for new rows; the CHECK still allows both. | — |
| `whatsapp_config.status` | Preserved untouched. | — |
| `ENCRYPTION_KEY` / `ENCRYPTION_KEYS` | Kept. Needed for AI keys, webhook secrets and any still-encrypted Meta tokens until Step 5. | — |

## 3. Operator runbook (pre-deploy data migration)

Run from the deployment host with the same environment as the app
(`SUPABASE_DB_URL` or `DATABASE_URL`, plus `ENCRYPTION_KEY`,
`NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` for the media
backfill). Both scripts are **dry-run by default** and print a plan
with row counts.

### Step 0 — Freeze and back up

1. Announce a short write freeze (stop the worker / avoid admin writes
   during the snapshot).
2. Take a full backup and keep it until the removal is proven stable:

   ```bash
   pg_dump "$SUPABASE_DB_URL" --format=custom \
     --file="wacrm-pre-cloud-api-removal-$(date +%Y%m%d%H%M).dump"
   ```

3. Record baseline row counts (`whatsapp_config`, `message_templates`,
   `messages`, `contacts`, `flow_run_events`) — the script also records
   before/after counts and fails if row counts drift.

### Step 1 — Dry-run the data migration

```bash
npm run migrate:cloud-api-data -- --json > cloud-api-data-plan.json
```

Review the printed plan:

- `whatsapp_config.provider → baileys`: accounts that will be flipped.
- `message_templates`: rows converted vs archived, and the
  `mediaHeaderMissingUrl` warnings (set `header_media_url` on those
  templates or archive them before sending).
- `flow_run_events`: payload rows that will get
  `provider_message_id`.
- `bsuidContacts`: BSUID-only contacts, any `phone`/`jid`/`lid`
  identity aliases in `contact_identities`, and account-scoped candidates.
- `legacyMedia`: legacy `/api/whatsapp/media/*` rows per account,
  fresh vs older than ~30 days, token presence.
- `templates.legacyMediaHeaderUrl`: converted templates whose
  `header_media_url` is a legacy pointer (run `migrate:legacy-media`).
- `templates.archived`: the non-APPROVED legacy templates that will be
  archived, plus `archivedTemplateRefs` warnings when automation steps
  (`automation_steps.step_config->>'template_name'`) or non-sent /
  non-failed broadcasts still reference an archived template name.
- `inventory`: read-only counts of historical rows — `messages` by
  provider and legacy-media rows, contacts with phone / `wa_jid` /
  `wa_lid` / BSUID / BSUID-only, `contact_identities` aliases by kind,
  `contact_lid_mappings`, broadcasts (total, sending, pending
  recipients), and `pending_message_statuses` (total, with `wamid`).

Nothing is written in dry-run mode.

### Step 2 — Apply the data migration with a rollback file

```bash
npm run migrate:cloud-api-data -- --apply \
  --rollback-file=wacrm-cloud-api-data-rollback.sql
```

The script runs in one transaction, verifies after writing that:

- no `whatsapp_config` row is left on `cloud_api`;
- no `APPROVED` `source='meta'` template is left;
- every remaining `source='meta'` template is `DISABLED`;
- every `flow_run_events` row with `meta_message_id` also has
  `provider_message_id`;
- converted templates have their Meta lifecycle columns
  (`meta_template_id`, `quality_score`, `rejection_reason`,
  `submission_error`, `last_submitted_at`, `header_handle`,
  `sample_values`) cleared;
- table row counts are unchanged (no inserts/deletes).

Re-running the command is a no-op: a second run reports zero planned
changes.

### Step 3 — Backfill legacy media (optional but recommended)

```bash
# dry-run: counts per account, fresh vs expired, token presence
npm run migrate:legacy-media

# apply: download within retention → chat-media → rewrite media_url
# and message_templates.header_media_url
npm run migrate:legacy-media -- --apply \
  --rollback-file=wacrm-legacy-media-rollback.sql
```

The script covers both `messages.media_url` and
`message_templates.header_media_url`, downloads/uploads each
`(account, mediaId)` once per run (so a message and template sharing
the same media reuse one Graph API call), updates both tables in one
transaction, and prints remaining legacy row counts for both after
applying. The rollback SQL restores both tables. Rows past Meta's retention
are still attempted and any failures (along with files over the 16 MB
`chat-media` bucket limit) are listed in the report; those rows remain
on the read-only compat proxy while the account still has a Meta token
(and show as unavailable once Step 5 drops the token column).

### Step 4 — Deploy the removal build

1. Apply pending migrations through `094_whatsapp_provider_default.sql`
   (on a database already at main `207928c`, that is just `094`; CI runs
   the clean-database replay + `verify-schema.sql`).
2. Deploy the app + worker. Remove the retired Meta env vars
   (`META_APP_SECRET`, `META_APP_ID`, `META_API_VERSION`,
   `WHATSAPP_TEMPLATES_DRY_RUN`); keep `ENCRYPTION_KEY` /
   `ENCRYPTION_KEYS`, `SUPABASE_DB_URL`, `WHATSAPP_WORKER_*`,
   `WHATSAPP_ENFORCE_24H_WINDOW`.
3. Re-pair each migrated account by QR in Settings → WhatsApp
   (`status` was preserved; pairing replaces the disconnected session).
4. Run `npm run verify:whatsapp-web` and the rollout soak checklist in
   `docs/whatsapp-web-baileys-rollout.md`.

### Step 5 — Rollback

Pick the rollback that matches the phase:

- **Before deploying the removal build** (only the data migration ran):
  run `wacrm-cloud-api-data-rollback.sql` (and
  `wacrm-legacy-media-rollback.sql` if media was backfilled). Both
  restore the exact captured values in one transaction. The data
  migration keeps `cloud_api` rows valid under the CHECK constraints,
  so the old build can read them again.
- **After deploying the removal build**: roll back the app/worker to
  the previous build, then run the data rollback SQL above if the old
  build needs the Meta lifecycle columns restored. If anything is
  inconsistent, restore the `pg_dump` backup.
- **Never** run the Step 5 schema drop until the removal build has
  been stable for the retention/stability window and the backup is no
  longer needed for rollback.

### Step 6 — Step 5 schema drop (`091`, schema-drop branch only)

`091_whatsapp_cloud_api_schema_drop.sql` is prepared on
`feat/wacr-16-cloud-api-schema-drop` (no PR, stacked on the removal
branch) and must only be applied after the removal gate in §4 is
satisfied:

1. Confirm `npm run migrate:cloud-api-data -- --apply` has completed
   (its verification passed) and run `npm run migrate:legacy-media --
   --apply` (or accept the reported remaining legacy rows as
   unavailable). **Run the media backfill before 091**: 091 drops
   `whatsapp_config.access_token`, which the backfill needs to reach
   the Graph API, and it deletes the legacy media compat route/module.
2. Apply `091_whatsapp_cloud_api_schema_drop.sql`. Its guard refuses
   to run while any `whatsapp_config.provider = 'cloud_api'` row or
   `APPROVED` `source = 'meta'` template remains.
3. Verify with `supabase/ci/verify-schema.sql` (asserts the Meta
   columns/indexes/status CHECK are gone and `status` defaults to
   `APPROVED` with `source` defaulting to `local`) and the other
   `supabase/ci/*.sql` checks. The migration is idempotent.
4. After `091`, the pre-Step-5 scripts (`migrate:cloud-api-data` and
   `migrate:legacy-media`) refuse to run with a clear "already past
   Step 5" error instead of failing on missing columns.

## 4. Verification and gates

What was verified while preparing this branch (VPS-only environment):

- Unit/integration suite (`npm test`, 294 files / 3271 tests),
  `npx tsc --noEmit`, `npm run lint` (0 errors, 25 pre-existing
  warnings), `npm run build`, `npm run worker:build` (276,794 bytes,
  45 modules), production `npm audit --omit=dev --audit-level=high`
  (0 vulnerabilities; root and `mcp-server`), and `mcp-server`
  `npm run typecheck` all pass on the removal branch after rebasing onto
  fork main `207928c` (PRs #19–#25).
  Phase 18 audit follow-ups are included: PR #24's force-resume
  duplicate-send fix (D1), restored `not_baileys` broadcast queue guard
  (R1), guardrail PATCH row upsert (R2), config PATCH flips lingering
  `cloud_api` rows (R3), legacy `cloud_api` removal alert in Settings
  session/overview UI (R4), session-route provisioning/DB-error handling
  (R5), legacy media decrypt 410 + config connected gating (R6), stale
  copy/dead i18n keys/MCP wording/docs cleanup (R9/R10) and durable sink
  enqueue wording (D9).
- All 90 migrations (`001`–`089` plus `092`–`094`, including
  `085_broadcast_cancellation.sql` … `089_whatsapp_message_parts.sql`
  and `092`/`093` from main plus `094_whatsapp_provider_default.sql`
  from the removal branch) apply on a clean local Postgres 16 replay;
  `supabase/ci/verify-schema.sql`, `automation-loops-checks.sql`,
  `cross-account-links-checks.sql`, `new-project-grants-{before,after}.sql`
  + `064`, `former-admin-checks.sql`, `tenant-write-checks.sql` and
  `secret-columns-checks.sql` pass; a second run of `094` is idempotent
  and the checks still pass.
- `scripts/migrate-cloud-api-data.mjs` was exercised against local
  Postgres 16 with fixture rows on the full 90-migration schema:
  dry-run (no writes, inventory including `contact_identities` /
  `contact_lid_mappings` + warnings + archived-template references
  reported), apply (templates converted/archived, provider flipped,
  flow events backfilled, converted-template Meta columns cleared, all
  verification checks pass), idempotent re-run (zero changes) and
  rollback SQL restores the original rows exactly.
- `scripts/backfill-legacy-media.mts` was exercised against local
  Postgres 16 with injected storage/fetch deps: dry-run (no network or
  storage calls), apply (message media + legacy template
  `header_media_url` rewritten in one transaction, one shared
  download/upload per media id, failure isolation), idempotent re-run,
  and rollback SQL restores both tables. Unit tests cover 16 cases
  including template media and shared-cache behavior.
- **Schema-drop branch (`feat/wacr-16-cloud-api-schema-drop`, no PR):**
  rebased onto the updated removal branch; `npm test`
  293 files / 3261 tests, `npx tsc --noEmit` clean, `npm run lint`
  0 errors / 25 warnings, `npm run build`, `npm run worker:build`
  (276,794 bytes, 45 modules), root + `mcp-server` production audit
  (0 vulnerabilities) and `mcp-server` typecheck pass. All 91 migrations
  (`001`–`089` plus `092`–`095`) replay with all seven
  `supabase/ci/*.sql` suites passing; `095` is idempotent, its guard
  fixture refuses `cloud_api`/`APPROVED source='meta'` rows then applies
  after data migration, and the end-to-end flow (`001`–`094` → data
  migration → media backfill → `095` → checks) passes. `095` also sets
  `message_templates.source` DEFAULT `local` (R7), and both pre-Step-5
  scripts refuse post-`095` runs with a clear error (R8). The legacy
  media compat route/module and its harness guard probe are deleted
  (`GUARD_PROBES` = 5 on schema-drop).

What **cannot** be verified on this VPS and therefore gates the merge:

1. **P0/P1 prerequisites** — satisfied for the current sync: PRs
   #19–#25 (wave-A features, Phase 19 deployment/harness docs, PR #25
   P1–P11 fixes and Phase 21 cleanup) are merged on fork main at `207928c`,
   and the removal branch is rebased onto that head. Re-check main before
   any later rebase.
2. **Live verification** — Docker build/run of app + worker, real
   WhatsApp number paired via QR, `scripts/verify-whatsapp-web.mjs`
   smoke pass and the S1–S45 soak checklist (`docs/whatsapp-web-baileys-rollout.md`).
3. **Data audit** — run `migrate:cloud-api-data` dry-run on a copy of
   the production database; confirm the `whatsapp_config` cloud_api row
   count, template conversion/archive counts, BSUID-only report and
   legacy media counts, and decide on any `mediaHeaderMissingUrl`
   templates before scheduling the cutover.
4. **Stability window** — 30–60 days of Baileys-only operation after
   all accounts have been migrated and re-paired, with no rollback to
   Cloud API needed, before merging the removal PR and before starting
   the Step 5 schema-drop wave.
5. **Product decisions** — resolved in §1.1 (WACR-24/Phase 16.3):
   `mirror_inbound_media` is dropped in Step 5 (`095`), the legacy media
   compat proxy is retired in Step 5 after backfill verification (and no
   later than ~30 days after migration apply), historical Meta message
   ids stay opaque with dual-read flow events, provider columns stay
   until `095`, and legacy templates convert/archive in place.

Only when items 1–4 are satisfied may the draft PR be marked ready and
merged. Until then this branch stays a draft marked **DO NOT MERGE —
gated**.
