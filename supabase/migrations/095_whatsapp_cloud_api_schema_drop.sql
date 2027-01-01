-- ============================================================
-- 095_whatsapp_cloud_api_schema_drop
--
-- Step 5 of the WhatsApp Cloud API → WhatsApp Web (Baileys)
-- migration: destructive schema drop of the Meta-only columns.
--
-- PRECONDITIONS — apply only after:
--   1. The removal build (085 + removal PR) has been deployed and
--      stable for the agreed 30-60 day window.
--   2. `npm run migrate:cloud-api-data -- --apply` has run and its
--      verification passed (no cloud_api config row, no APPROVED
--      source='meta' template).
--   3. `npm run migrate:legacy-media -- --apply` has been run (or the
--      remaining legacy media rows are accepted as unavailable), and
--      the pg_dump backup is no longer needed for rollback.
--
-- Drops:
--   whatsapp_config: phone_number_id, waba_id, access_token,
--     verify_token, app_secret_binding, registered_at,
--     subscribed_apps_at, last_registration_error, connected_at,
--     mirror_inbound_media (+ their indexes/grants, dropped by
--     Postgres with the columns)
--   message_templates: meta_template_id, quality_score,
--     rejection_reason, submission_error, header_handle,
--     sample_values, last_submitted_at (+ meta index and the Meta
--     status CHECK constraint)
--
-- Also sets message_templates.status DEFAULT 'APPROVED' and
-- message_templates.source DEFAULT 'local' (local templates are active
-- immediately; the Meta review states are gone). `source` keeps its
-- 'meta' | 'local' CHECK so archived legacy rows stay readable.
--
-- The guard below fails loudly instead of stranding accounts if the
-- data migration was skipped.
--
-- Idempotent — safe to re-run.
-- ============================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.whatsapp_config WHERE provider = 'cloud_api') THEN
    RAISE EXCEPTION
      'whatsapp_config still has cloud_api rows — run npm run migrate:cloud-api-data -- --apply before migration 095';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.message_templates
    WHERE source = 'meta' AND status = 'APPROVED'
  ) THEN
    RAISE EXCEPTION
      'message_templates still has APPROVED source=meta rows — run npm run migrate:cloud-api-data -- --apply before migration 095';
  END IF;
END $$;

-- 1. whatsapp_config: Meta credentials, registration and mirror state
ALTER TABLE public.whatsapp_config
  DROP COLUMN IF EXISTS phone_number_id,
  DROP COLUMN IF EXISTS waba_id,
  DROP COLUMN IF EXISTS access_token,
  DROP COLUMN IF EXISTS verify_token,
  DROP COLUMN IF EXISTS app_secret_binding,
  DROP COLUMN IF EXISTS registered_at,
  DROP COLUMN IF EXISTS subscribed_apps_at,
  DROP COLUMN IF EXISTS last_registration_error,
  DROP COLUMN IF EXISTS connected_at,
  DROP COLUMN IF EXISTS mirror_inbound_media;

DROP INDEX IF EXISTS public.uq_whatsapp_config_phone_number_id;
DROP INDEX IF EXISTS public.idx_whatsapp_config_registered_at;

-- 2. message_templates: Meta submission lifecycle columns
ALTER TABLE public.message_templates
  DROP COLUMN IF EXISTS meta_template_id,
  DROP COLUMN IF EXISTS quality_score,
  DROP COLUMN IF EXISTS rejection_reason,
  DROP COLUMN IF EXISTS submission_error,
  DROP COLUMN IF EXISTS header_handle,
  DROP COLUMN IF EXISTS sample_values,
  DROP COLUMN IF EXISTS last_submitted_at;

DROP INDEX IF EXISTS public.idx_message_templates_meta_template_id;

-- 3. Local-only template status: drop the Meta lifecycle CHECK and
--    make new rows active by default.
ALTER TABLE public.message_templates
  DROP CONSTRAINT IF EXISTS message_templates_status_meta_check;

ALTER TABLE public.message_templates
  ALTER COLUMN status SET DEFAULT 'APPROVED';

ALTER TABLE public.message_templates
  ALTER COLUMN source SET DEFAULT 'local';

COMMENT ON COLUMN public.message_templates.status IS
  'Template status. Local templates are APPROVED immediately; archived '
  'legacy Meta rows are kept as DISABLED.';

COMMENT ON COLUMN public.message_templates.source IS
  'Template origin. New rows default to local; archived legacy Meta '
  'rows keep source = meta and status = DISABLED.';
