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
  to `baileys`. Migration `085_whatsapp_provider_default.sql` flips the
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
  /api/whatsapp/media/<mediaId>` rows keep working through a guarded
  read-only proxy (`src/lib/whatsapp/legacy-meta-media.ts`) **only**
  while the account still has a stored Meta `access_token`. Accounts
  without a token get 404. This route and module are deleted with the
  Step 5 schema drop.
- **Env / CI / docs**: `META_APP_SECRET`, `META_APP_ID`,
  `META_API_VERSION` and `WHATSAPP_TEMPLATES_DRY_RUN` are removed from
  `.env.example`, CI and vitest; `ENCRYPTION_KEY` / `ENCRYPTION_KEYS`
  stay (AI keys, webhook endpoint secrets and legacy encrypted values).
- **Not in this PR — Step 5 schema drop**: the destructive migration
  that drops the Meta-only columns (`whatsapp_config`: `phone_number_id`,
  `waba_id`, `access_token`, `verify_token`, `app_secret_binding`,
  `registered_at`, `subscribed_apps_at`, `last_registration_error`,
  `connected_at`, `mirror_inbound_media`; `message_templates`:
  `meta_template_id`, `quality_score`, `rejection_reason`,
  `submission_error`, `header_handle`, `sample_values`,
  `last_submitted_at`), relaxes the template status check, drops the
  Meta template index, and updates `secret-rotation.ts` + `supabase/ci`
  checks. It lives on the separate prepared branch
  `feat/wacr-16-cloud-api-schema-drop` and is **not** part of the
  removal PR.

## 2. Data inventory and conversion rules

All conversions are additive/update-only. No row is deleted and no
column is dropped in the removal wave.

| Data | Rule | Script step |
| --- | --- | --- |
| `whatsapp_config.provider` still `cloud_api` | Flip to `baileys`. **Never touch `status`** (worker mirror, inbox banner and dashboard RPC depend on it). Accounts then need a QR pairing in Settings → WhatsApp. | `migrate-cloud-api-data` |
| `message_templates` `source='meta'`, `status='APPROVED'` | Convert to the local template contract: `source='local'`, `status='APPROVED'`, clear `meta_template_id`, `quality_score`, `rejection_reason`, `submission_error`, `last_submitted_at`, `header_handle`, `sample_values`. `header_media_url` is kept. Media-header rows converted without a `header_media_url` are flagged as warnings (they need a URL before sending). | `migrate-cloud-api-data` |
| `message_templates` `source='meta'`, any other status | Archive as `status='DISABLED'`; `source` stays `'meta'` so history remains visible. Non-APPROVED rows were never sendable over Baileys anyway. | `migrate-cloud-api-data` |
| `flow_run_events.payload.meta_message_id` | Backfill `payload.provider_message_id` from `payload.meta_message_id`; keep the legacy key for dual-read. The flow runner checks both keys for duplicate inbound detection. | `migrate-cloud-api-data` |
| BSUID-only contacts (`wa_user_id` set, no phone / `wa_jid` / `wa_lid`) | **Reported, not merged.** Baileys cannot address a BSUID with no JID/LID. The report lists each contact and any account-scoped candidate matched by `wa_username` to a contact that does have a phone/JID/LID for manual linking. They become addressable again when the customer writes in over WhatsApp Web (which backfills JID/LID) or an operator links them. | `migrate-cloud-api-data` (report) |
| Legacy media rows `messages.media_url LIKE '/api/whatsapp/media/%'` | Backfill into the private `chat-media` bucket while the media is still inside Meta's ~30-day retention: download via Graph API with the account's decrypted token, upload to `account-<id>/legacy-meta-<mediaId>.<ext>` (stable path, upsert), rewrite `media_url` to `/api/media/chat-media/...`. Rows without a token, expired rows, files over the 16 MB bucket limit and failures are reported; they stay on the compat proxy (or show unavailable if no token). | `migrate-legacy-media` |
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
- `bsuidContacts`: BSUID-only contacts and account-scoped candidates.
- `legacyMedia`: legacy `/api/whatsapp/media/*` rows per account,
  fresh vs older than ~30 days, token presence.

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
- table row counts are unchanged (no inserts/deletes).

Re-running the command is a no-op: a second run reports zero planned
changes.

### Step 3 — Backfill legacy media (optional but recommended)

```bash
# dry-run: counts per account, fresh vs expired, token decryptability
npm run migrate:legacy-media

# apply: download within retention → chat-media → rewrite media_url
npm run migrate:legacy-media -- --apply \
  --rollback-file=wacrm-legacy-media-rollback.sql
```

Files over the 16 MB `chat-media` bucket limit and rows past Meta's
retention are skipped and listed in the report; those rows remain on
the read-only compat proxy while the account still has a Meta token
(and show as unavailable once Step 5 drops the token column).

### Step 4 — Deploy the removal build

1. Apply migration `085_whatsapp_provider_default.sql` (CI runs the
   clean-database replay + `verify-schema.sql`).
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

## 4. Verification and gates

What was verified while preparing this branch (VPS-only environment):

- Unit/integration suite (`npm test`), `npx tsc --noEmit`, `npm run
  lint`, `npm run build`, `npm run worker:build`, production
  `npm audit` all pass on the removal branch after rebasing onto fork
  main.
- Migration `085_whatsapp_provider_default.sql` applies on a clean
  local Postgres 16 replay of all migrations; the updated
  `supabase/ci/verify-schema.sql` default assertions pass.
- `scripts/migrate-cloud-api-data.mjs` was exercised against local
  Postgres with fixture rows: dry-run (no writes), apply (templates
  converted/archived, provider flipped, flow events backfilled,
  verification passes), idempotent re-run (zero changes), and rollback
  SQL restores the original rows. `scripts/backfill-legacy-media.mts`
  was exercised with injected DB/storage/fetch deps (dry-run, apply,
  failure isolation, rollback SQL).

What **cannot** be verified on this VPS and therefore gates the merge:

1. **P0/P1 prerequisites** — the live Baileys fixes and audit follow-up
   PRs must be merged and green on fork main before this branch is
   rebased/merged (the removal branch already carries the P4 refactors
   and resolves conflicts with the sibling PRs).
2. **Live verification** — Docker build/run of app + worker, real
   WhatsApp number paired via QR, `scripts/verify-whatsapp-web.mjs`
   smoke pass and the S1–S34 soak checklist (`docs/whatsapp-web-baileys-rollout.md`).
3. **Data audit** — run `migrate:cloud-api-data` dry-run on a copy of
   the production database; confirm the `whatsapp_config` cloud_api row
   count, template conversion/archive counts, BSUID-only report and
   legacy media counts, and decide on any `mediaHeaderMissingUrl`
   templates before scheduling the cutover.
4. **Stability window** — 30–60 days of Baileys-only operation after
   all accounts have been migrated and re-paired, with no rollback to
   Cloud API needed, before merging the removal PR and before starting
   the Step 5 schema-drop wave.
5. **Product decisions** — `mirror_inbound_media` column fate and the
   legacy media compat-window length (both deferred to Step 5).

Only when items 1–4 are satisfied (and the Captain/product owner signs
off on item 5) may the draft PR be marked ready and merged. Until then
this branch stays a draft marked **DO NOT MERGE — gated**.
