-- ============================================================
-- 077_whatsapp_auth_state
--
-- Baileys auth-state persistence. Two backends, chosen by the worker
-- at boot (see worker/auth-store.ts):
--
-- 1. PRIMARY — official Baileys Postgres auth store
--    (openPostgresAuthStore + pg) reached through SUPABASE_DB_URL.
--    It creates the whatsmeow-compatible tables itself at runtime in
--    the first schema on its connection's search_path. This migration
--    creates that dedicated schema (`whatsapp_auth`) and a restricted
--    role (`wacrm_worker`) and revokes every grant from PUBLIC, anon
--    and authenticated so the auth tables are never exposed through
--    PostgREST or the client API.
--
-- 2. FALLBACK — custom encrypted Supabase store for deployments that
--    only have the Supabase REST URL/key (no direct DB connection).
--    `whatsapp_auth_creds` and `whatsapp_auth_keys` hold BufferJSON
--    payloads encrypted with the existing ENCRYPTION_KEY keyring
--    (src/lib/whatsapp/encryption.ts), RLS enabled, no client grants,
--    service-role only. Added to ENCRYPTED_COLUMNS so
--    `npm run secrets:reencrypt` rotates them with the rest.
--
-- Restoring a database backup restores auth state and can revive a
-- session — treat backups as secrets. Logout/401 clears the rows.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Dedicated schema + restricted role for the official store
-- ------------------------------------------------------------

CREATE SCHEMA IF NOT EXISTS whatsapp_auth;

REVOKE ALL ON SCHEMA whatsapp_auth FROM PUBLIC;
REVOKE ALL ON SCHEMA whatsapp_auth FROM anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA whatsapp_auth FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA whatsapp_auth FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA whatsapp_auth
  REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA whatsapp_auth
  REVOKE ALL ON SEQUENCES FROM anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wacrm_worker') THEN
    BEGIN
      CREATE ROLE wacrm_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE
        'wacrm_worker role not created (insufficient privilege); create it manually and grant USAGE, CREATE on schema whatsapp_auth before using SUPABASE_DB_URL with it';
    END;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wacrm_worker') THEN
    GRANT USAGE, CREATE ON SCHEMA whatsapp_auth TO wacrm_worker;
  END IF;
END $$;

COMMENT ON SCHEMA whatsapp_auth IS
  'Private schema for the official Baileys Postgres auth store '
  '(whatsmeow tables). Not exposed through PostgREST; only the worker '
  '(via SUPABASE_DB_URL) and the wacrm_worker role may use it.';

-- ------------------------------------------------------------
-- 2. Encrypted fallback store (service-role only)
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.whatsapp_auth_creds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL UNIQUE REFERENCES public.accounts(id) ON DELETE CASCADE,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.whatsapp_auth_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  key_type TEXT NOT NULL,
  key_id TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, key_type, key_id)
);

COMMENT ON TABLE public.whatsapp_auth_creds IS
  'Fallback Baileys auth credentials, AES-256-GCM encrypted with the '
  'ENCRYPTION_KEY keyring (BufferJSON payload). Service-role only.';
COMMENT ON TABLE public.whatsapp_auth_keys IS
  'Fallback Baileys Signal key store, AES-256-GCM encrypted with the '
  'ENCRYPTION_KEY keyring (BufferJSON payload). Service-role only.';

CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_keys_account
  ON public.whatsapp_auth_keys (account_id);

DROP TRIGGER IF EXISTS set_updated_at ON public.whatsapp_auth_creds;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.whatsapp_auth_creds
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.whatsapp_auth_keys;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.whatsapp_auth_keys
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.whatsapp_auth_creds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_auth_keys ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.whatsapp_auth_creds FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.whatsapp_auth_keys FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_auth_creds TO service_role;
GRANT ALL ON TABLE public.whatsapp_auth_keys TO service_role;
