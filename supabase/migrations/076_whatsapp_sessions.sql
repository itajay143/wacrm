-- ============================================================
-- 076_whatsapp_sessions
--
-- Per-account WhatsApp Web (Baileys) session state for the worker
-- process. One session per account (accounts.id is the primary key,
-- matching whatsapp_config's one-number-per-account rule).
--
-- The QR pairing string is deliberately NOT stored here. It is
-- short-lived and sensitive: the worker keeps it in memory with a
-- TTL and serves it only through the authenticated internal status
-- endpoint to the admin session API. This table stores state only
-- (status, identity, diagnostics, single-owner lease).
--
-- Access is service-role only: RLS is enabled with no policies and
-- all privileges are revoked from anon/authenticated. The session
-- API routes (admin-only) read/write through the service role.
--
-- Single-socket ownership uses a lease (lock_owner / locked_until)
-- claimed through the SECURITY DEFINER RPCs below, in addition to
-- the official Postgres auth store's own account claim. A second
-- worker instance cannot take over a live session until the lease
-- expires or the owner releases it.
--
-- Idempotent — safe to re-run.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.whatsapp_sessions (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'baileys',
  status TEXT NOT NULL DEFAULT 'disconnected',
  me_jid TEXT,
  me_lid TEXT,
  phone_e164 TEXT,
  push_name TEXT,
  device_info JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_connected_at TIMESTAMPTZ,
  last_disconnect_code INTEGER,
  last_error TEXT,
  reconnect_attempts INTEGER NOT NULL DEFAULT 0,
  lock_owner TEXT,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_sessions_provider_check'
      AND conrelid = 'public.whatsapp_sessions'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_sessions
      ADD CONSTRAINT whatsapp_sessions_provider_check
      CHECK (provider IN ('cloud_api', 'baileys'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_sessions_status_check'
      AND conrelid = 'public.whatsapp_sessions'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_sessions
      ADD CONSTRAINT whatsapp_sessions_status_check
      CHECK (status IN (
        'disconnected', 'pairing', 'connecting', 'connected',
        'reconnecting', 'logged_out', 'banned', 'conflict', 'error'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_sessions_reconnect_attempts_check'
      AND conrelid = 'public.whatsapp_sessions'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_sessions
      ADD CONSTRAINT whatsapp_sessions_reconnect_attempts_check
      CHECK (reconnect_attempts >= 0);
  END IF;
END $$;

COMMENT ON TABLE public.whatsapp_sessions IS
  'One WhatsApp Web (Baileys) session per account. Service-role only. '
  'The QR pairing string is never persisted here — the worker holds it in '
  'memory with a short TTL.';
COMMENT ON COLUMN public.whatsapp_sessions.status IS
  'Session state machine: disconnected → pairing → connecting → connected '
  '→ reconnecting → connected; terminal/attention: logged_out, banned, '
  'conflict, error.';
COMMENT ON COLUMN public.whatsapp_sessions.lock_owner IS
  'Worker instance id holding the single-socket lease for this account.';
COMMENT ON COLUMN public.whatsapp_sessions.locked_until IS
  'Lease expiry; another worker may claim the account after this instant.';

CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_status
  ON public.whatsapp_sessions (status);
CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_locked_until
  ON public.whatsapp_sessions (locked_until)
  WHERE lock_owner IS NOT NULL;

DROP TRIGGER IF EXISTS set_updated_at ON public.whatsapp_sessions;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.whatsapp_sessions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.whatsapp_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_sessions TO service_role;

-- ------------------------------------------------------------
-- Single-socket lease RPCs (service role only)
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_whatsapp_session(
  p_account_id UUID,
  p_owner TEXT,
  p_lease_seconds INTEGER DEFAULT 90
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lease INTEGER := GREATEST(LEAST(COALESCE(p_lease_seconds, 90), 3600), 10);
BEGIN
  IF p_account_id IS NULL OR p_owner IS NULL OR length(trim(p_owner)) = 0 THEN
    RAISE EXCEPTION 'account_id and owner are required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.whatsapp_sessions (account_id)
  VALUES (p_account_id)
  ON CONFLICT (account_id) DO NOTHING;

  UPDATE public.whatsapp_sessions
  SET lock_owner = p_owner,
      locked_until = NOW() + make_interval(secs => v_lease)
  WHERE account_id = p_account_id
    AND (
      lock_owner IS NULL
      OR lock_owner = p_owner
      OR locked_until IS NULL
      OR locked_until < NOW()
    );

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.renew_whatsapp_session_lease(
  p_account_id UUID,
  p_owner TEXT,
  p_lease_seconds INTEGER DEFAULT 90
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lease INTEGER := GREATEST(LEAST(COALESCE(p_lease_seconds, 90), 3600), 10);
BEGIN
  UPDATE public.whatsapp_sessions
  SET locked_until = NOW() + make_interval(secs => v_lease)
  WHERE account_id = p_account_id
    AND lock_owner = p_owner;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_whatsapp_session_lock(
  p_account_id UUID,
  p_owner TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.whatsapp_sessions
  SET lock_owner = NULL,
      locked_until = NULL
  WHERE account_id = p_account_id
    AND lock_owner = p_owner;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_whatsapp_session(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_session(UUID, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.renew_whatsapp_session_lease(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.renew_whatsapp_session_lease(UUID, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.release_whatsapp_session_lock(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_whatsapp_session_lock(UUID, TEXT) TO service_role;
