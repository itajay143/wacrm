-- ============================================================
-- 085_whatsapp_provider_default
--
-- Step 2-4 of the WhatsApp Cloud API → WhatsApp Web (Baileys)
-- migration: flip the schema defaults so every new row is created for
-- the only supported provider (WhatsApp Web / Baileys).
--
--   whatsapp_config.provider  DEFAULT 'baileys' (was 'cloud_api', 075)
--   messages.provider         DEFAULT 'baileys' (was 'cloud_api', 080)
--
-- The CHECK constraints still allow both values on purpose: existing
-- `cloud_api` rows are converted by the dry-run-first data migration
-- (`scripts/migrate-cloud-api-data.mjs`), and keeping the value valid
-- lets an operator roll the data back without a schema change.
--
-- This migration is additive/default-only: no existing row is modified
-- and no column is dropped. Dropping the Meta-only columns is the
-- separate, gated Step 5 migration.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE whatsapp_config
  ALTER COLUMN provider SET DEFAULT 'baileys';

COMMENT ON COLUMN whatsapp_config.provider IS
  'WhatsApp provider for this account. WhatsApp Web / Baileys is the only '
  'supported provider and the default; a lingering cloud_api value marks an '
  'unmigrated account and fails closed until the data migration runs.';

ALTER TABLE messages
  ALTER COLUMN provider SET DEFAULT 'baileys';

COMMENT ON COLUMN messages.provider IS
  'Provider that carried this message: baileys (default). Legacy cloud_api '
  'rows keep their historical value until the Step 5 schema drop.';
