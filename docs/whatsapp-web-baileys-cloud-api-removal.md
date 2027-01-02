# Cloud API removal notes

The Meta Cloud API provider has been removed. WhatsApp Web (Baileys) is
the only WhatsApp transport in wacrm. This page records what changed in
the final Baileys-only schema and application so operators know what to
expect when upgrading a development or self-hosted deployment.

## What was removed

- **Transport and API surface** — the Meta Cloud API client, webhook
  route and signature verification, template submit/sync lifecycle,
  phone-number registration/verification helpers, Cloud API broadcast
  fan-out, provider selection (`/api/whatsapp/provider`), legacy media
  proxy (`/api/whatsapp/media/[mediaId]`), and all Cloud API fallbacks.
- **Provider compatibility code** — `WhatsAppProvider` / `cloud_api`
  branches, provider lookups and guardrails, the Cloud API removal
  error path, dual-read flow payload compatibility (`meta_message_id`),
  and the legacy Meta media/backfill modules.
- **Tooling and runbooks** — the Cloud API data-migration script, the
  legacy media backfill script, the provider-default migration, the
  separate schema-drop migration branch, and the production removal
  gates/rollback procedures.
- **Environment and CI** — Meta API environment variables and template
  dry-run flags were removed from `.env.example`, CI workflows, Docker
  configuration and tests.
- **UI** — the provider selector, legacy Cloud API removal alert,
  Meta-only template fields/sync controls, and provider-aware copy were
  removed from Settings, the inbox and broadcasts.

## Final schema — migration 094

`supabase/migrations/094_whatsapp_cloud_api_removal.sql` consolidates
the final schema and supersedes the old `094_whatsapp_provider_default`
and `095_whatsapp_cloud_api_schema_drop` migrations. It is idempotent
and safe to re-run. It:

- drops the Meta-only columns from `whatsapp_config`
  (`phone_number_id`, `waba_id`, `access_token`, `verify_token`,
  `app_secret_binding`, `registered_at`, `subscribed_apps_at`,
  `last_registration_error`, `connected_at`, `mirror_inbound_media`)
  and the `provider` discriminator, plus their indexes/checks;
- drops `messages.provider` and `whatsapp_sessions.provider`;
- drops `message_templates.source` and the Meta lifecycle columns
  (`meta_template_id`, `quality_score`, `rejection_reason`,
  `submission_error`, `header_handle`, `sample_values`,
  `last_submitted_at`) with their indexes/checks, and sets
  `message_templates.status` DEFAULT `'APPROVED'`;
- recreates `dashboard_overview` so `setup.whatsappConnected` reads
  `whatsapp_sessions.status = 'connected'` (the stale
  `whatsapp_config.status` mirror is no longer used for setup).

Kept schema: `whatsapp_config.enforce_24h_window`,
`messages.whatsapp_message_key`, `messages.whatsapp_message_parts`,
`whatsapp_sessions`, the auth-state stores, the session-command and
outbound queues, durable inbound events, the message cache, pending
reactions, contact identity tables, broadcast cancellation and the
message-template status column (always active locally).

Fresh databases replay every migration in numeric order (`001`–`089`
plus `092`–`098`, 94 files). Existing development databases converge by
applying any pending migration, including `094`. There is no production
data migration, media backfill, backup or rollback step for this
development-stage project.

## After upgrading

1. Apply pending migrations (at minimum `094_whatsapp_cloud_api_removal.sql`).
2. Ensure `WHATSAPP_WORKER_SECRET` (and `WHATSAPP_WORKER_URL` or
   embedded-worker mode) are configured for the Baileys worker.
3. Open Settings → WhatsApp and pair the account by QR. Existing Cloud
   API accounts are not converted; pairing creates a WhatsApp Web
   session.
4. Run `npm run verify:whatsapp-web` against the deployment for schema,
   worker and guardrail checks (see
   [verification](./whatsapp-web-baileys-verification.md)).

See the [WhatsApp Web (Baileys) provider guide](./whatsapp-web-baileys.md)
for architecture, deployment, auth state, templates, broadcasts and
troubleshooting.
