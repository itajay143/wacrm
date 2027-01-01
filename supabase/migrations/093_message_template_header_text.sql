-- ============================================================
-- 093_message_template_header_text
--
-- Persists the resolved text-header content of an outbound template
-- send on `messages` so the Inbox bubble renders the header the
-- customer actually received instead of the template's raw `{{1}}`
-- placeholder (Phase 18 audit P9).
--
-- Nullable: null for non-template rows, media headers, and rows sent
-- before this migration (the bubble falls back to the template's
-- header_content). Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS template_header_text TEXT;
