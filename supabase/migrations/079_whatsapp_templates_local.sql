-- ============================================================
-- 079_whatsapp_templates_local
--
-- Local templates + provider-aware 24-hour guardrail (Phase 4 of the
-- WhatsApp Cloud API → WhatsApp Web / Baileys migration).
--
-- 1. message_templates.source records where a template came from:
--      'meta'  — submitted/synced through Meta Cloud API (default;
--                every existing row keeps its behavior).
--      'local' — created locally for a Baileys account; no Meta
--                submission, no approval lifecycle. Saved with
--                status = 'APPROVED' so every picker, filter and engine
--                check that requires APPROVED keeps working unchanged.
--    Meta-only columns (meta_template_id, header_handle, sample_values,
--    quality_score, …) are already nullable, so local rows carry none.
--    UNIQUE(account_id, name, language) from 057 still applies.
--
-- 2. whatsapp_config.enforce_24h_window is the product guardrail for
--    the 24-hour customer-service window. It defaults to true for both
--    providers (Cloud API UI/API behavior unchanged) and can be turned
--    off per account (admin API) or globally via the
--    WHATSAPP_ENFORCE_24H_WINDOW env var. WhatsApp Web does not enforce
--    the window server-side; the guardrail is app-side only.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- 1. message_templates.source
ALTER TABLE message_templates
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'meta';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'message_templates_source_check'
      AND conrelid = 'message_templates'::regclass
  ) THEN
    ALTER TABLE message_templates
      ADD CONSTRAINT message_templates_source_check
      CHECK (source IN ('meta', 'local'));
  END IF;
END $$;

COMMENT ON COLUMN message_templates.source IS
  'Template origin: meta (Meta Cloud API submit/sync, default) or local '
  '(Baileys local template — active immediately, no Meta approval lifecycle).';

-- 2. whatsapp_config.enforce_24h_window
ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS enforce_24h_window BOOLEAN NOT NULL DEFAULT TRUE;

COMMENT ON COLUMN whatsapp_config.enforce_24h_window IS
  'Product guardrail for the 24-hour customer-service window. Default true '
  'for both providers; Baileys accounts can turn the UI gate off because '
  'WhatsApp Web does not enforce the window server-side.';

-- Non-secret setting readable by members; writes stay service-role-only
-- (067) and go through the admin-guarded API route.
GRANT SELECT (enforce_24h_window) ON TABLE public.whatsapp_config TO authenticated;
