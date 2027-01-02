-- ============================================================
-- 099_outbound_queue_legacy_kinds_cleanup
--
-- Phase 30 cleanup for the development-stage fresh schema.
--
-- The outbound queue only dispatches `text`, `template` and `reaction`
-- rows. Migration 087 failed non-terminal `media`/`interactive` rows
-- and added the narrowed kind CHECK, but kept historical terminal rows
-- so the constraint stayed NOT VALID on databases that had them.
--
-- This migration removes those unsent legacy queue rows and validates
-- the constraint unconditionally, so every database has the same
-- validated CHECK. Idempotent — safe to re-run.
-- ============================================================

DELETE FROM public.whatsapp_outbound_queue
WHERE kind NOT IN ('text', 'template', 'reaction');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.whatsapp_outbound_queue'::regclass
      AND conname = 'whatsapp_outbound_queue_kind_check'
  ) THEN
    ALTER TABLE public.whatsapp_outbound_queue
      VALIDATE CONSTRAINT whatsapp_outbound_queue_kind_check;
  END IF;
END $$;
