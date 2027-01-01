-- ============================================================
-- 078_whatsapp_commands_queue
--
-- Durable worker command log and outbound send queue foundation.
--
-- whatsapp_session_commands
--   Admin session actions (connect | disconnect | logout | restart)
--   are appended here by the Next.js session API routes before the
--   worker is nudged over the authenticated internal RPC. If the
--   worker is restarting or unreachable, its poller claims the
--   pending row later — the action is not lost. The table also
--   serves as the audit trail of who asked for what and when.
--
-- whatsapp_outbound_queue
--   Foundation for worker-side paced sends (broadcasts and retries
--   land here in Phase 4; synchronous single sends use the internal
--   RPC directly). Rows are claimed with a lease via the
--   SECURITY DEFINER RPC below, retried with backoff until
--   max_attempts, and protected against double sends by the unique
--   idempotency_key. Every operation is service-role only.
--
-- Both tables: RLS enabled with no policies, no anon/authenticated
-- grants. RPCs are SECURITY DEFINER with a pinned search_path and
-- EXECUTE granted only to service_role.
--
-- Idempotent — safe to re-run.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.whatsapp_session_commands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by UUID,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_session_commands_type_check'
      AND conrelid = 'public.whatsapp_session_commands'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_session_commands
      ADD CONSTRAINT whatsapp_session_commands_type_check
      CHECK (type IN ('connect', 'disconnect', 'logout', 'restart'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_session_commands_status_check'
      AND conrelid = 'public.whatsapp_session_commands'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_session_commands
      ADD CONSTRAINT whatsapp_session_commands_status_check
      CHECK (status IN ('pending', 'processing', 'done', 'failed'));
  END IF;
END $$;

COMMENT ON TABLE public.whatsapp_session_commands IS
  'Durable command log for WhatsApp Web session actions. Service-role only.';

CREATE INDEX IF NOT EXISTS idx_whatsapp_session_commands_account
  ON public.whatsapp_session_commands (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_session_commands_pending
  ON public.whatsapp_session_commands (created_at)
  WHERE status = 'pending';

ALTER TABLE public.whatsapp_session_commands ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_session_commands FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_session_commands TO service_role;

CREATE TABLE IF NOT EXISTS public.whatsapp_outbound_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  broadcast_id UUID REFERENCES public.broadcasts(id) ON DELETE SET NULL,
  recipient_id UUID REFERENCES public.broadcast_recipients(id) ON DELETE SET NULL,
  result JSONB,
  error TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_outbound_queue_kind_check'
      AND conrelid = 'public.whatsapp_outbound_queue'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_outbound_queue
      ADD CONSTRAINT whatsapp_outbound_queue_kind_check
      CHECK (kind IN ('text', 'media', 'template', 'interactive', 'reaction'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_outbound_queue_status_check'
      AND conrelid = 'public.whatsapp_outbound_queue'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_outbound_queue
      ADD CONSTRAINT whatsapp_outbound_queue_status_check
      CHECK (status IN ('queued', 'processing', 'sent', 'failed', 'cancelled'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_outbound_queue_attempts_check'
      AND conrelid = 'public.whatsapp_outbound_queue'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_outbound_queue
      ADD CONSTRAINT whatsapp_outbound_queue_attempts_check
      CHECK (attempts >= 0 AND max_attempts >= 1);
  END IF;
END $$;

COMMENT ON TABLE public.whatsapp_outbound_queue IS
  'Durable outbound queue for worker-paced WhatsApp Web sends. Claimed '
  'with a lease; idempotency_key prevents double sends. Service-role only.';

CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_queue_claim
  ON public.whatsapp_outbound_queue (status, next_attempt_at)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_queue_account
  ON public.whatsapp_outbound_queue (account_id, status);
CREATE INDEX IF NOT EXISTS idx_whatsapp_outbound_queue_lease
  ON public.whatsapp_outbound_queue (lease_until)
  WHERE status = 'processing';

DROP TRIGGER IF EXISTS set_updated_at ON public.whatsapp_outbound_queue;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.whatsapp_outbound_queue
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.whatsapp_outbound_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_outbound_queue FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_outbound_queue TO service_role;

-- ------------------------------------------------------------
-- Command RPCs (service role only)
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_whatsapp_session_commands(
  p_limit INTEGER DEFAULT 10
) RETURNS SETOF public.whatsapp_session_commands
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH claimed AS (
    SELECT id
    FROM public.whatsapp_session_commands
    WHERE status = 'pending'
    ORDER BY created_at
    LIMIT GREATEST(LEAST(COALESCE(p_limit, 10), 100), 0)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.whatsapp_session_commands c
  SET status = 'processing'
  FROM claimed
  WHERE c.id = claimed.id
  RETURNING c.*;
$$;

CREATE OR REPLACE FUNCTION public.claim_whatsapp_session_command(
  p_id UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.whatsapp_session_commands
  SET status = 'processing'
  WHERE id = p_id
    AND status = 'pending';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_whatsapp_session_command(
  p_id UUID,
  p_status TEXT,
  p_error TEXT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_status NOT IN ('done', 'failed') THEN
    RAISE EXCEPTION 'status must be done or failed' USING ERRCODE = '22023';
  END IF;

  UPDATE public.whatsapp_session_commands
  SET status = p_status,
      error = p_error,
      processed_at = NOW()
  WHERE id = p_id
    AND status = 'processing';
  RETURN FOUND;
END;
$$;

-- ------------------------------------------------------------
-- Outbound queue RPCs (service role only)
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_whatsapp_outbound_queue(
  p_worker_id TEXT,
  p_limit INTEGER DEFAULT 5,
  p_lease_seconds INTEGER DEFAULT 60
) RETURNS SETOF public.whatsapp_outbound_queue
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH candidates AS (
    SELECT id
    FROM public.whatsapp_outbound_queue
    WHERE (status = 'queued' AND next_attempt_at <= NOW())
       OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until < NOW())
    ORDER BY next_attempt_at, created_at
    LIMIT GREATEST(LEAST(COALESCE(p_limit, 5), 50), 0)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.whatsapp_outbound_queue q
  SET status = 'processing',
      attempts = q.attempts + 1,
      lease_owner = p_worker_id,
      lease_until = NOW() + make_interval(
        secs => GREATEST(LEAST(COALESCE(p_lease_seconds, 60), 600), 10)
      )
  FROM candidates
  WHERE q.id = candidates.id
  RETURNING q.*;
$$;

CREATE OR REPLACE FUNCTION public.complete_whatsapp_outbound_queue(
  p_id UUID,
  p_worker_id TEXT,
  p_status TEXT,
  p_result JSONB DEFAULT NULL,
  p_error TEXT DEFAULT NULL,
  p_retry_at TIMESTAMPTZ DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_status NOT IN ('sent', 'failed', 'queued', 'cancelled') THEN
    RAISE EXCEPTION 'status must be sent, failed, queued or cancelled' USING ERRCODE = '22023';
  END IF;

  UPDATE public.whatsapp_outbound_queue
  SET status = p_status,
      result = CASE WHEN p_status = 'sent' THEN COALESCE(p_result, result) ELSE result END,
      error = CASE WHEN p_status = 'queued' THEN NULL ELSE p_error END,
      sent_at = CASE WHEN p_status = 'sent' THEN NOW() ELSE sent_at END,
      next_attempt_at = CASE
        WHEN p_status = 'queued' THEN COALESCE(p_retry_at, NOW())
        ELSE next_attempt_at
      END,
      lease_owner = NULL,
      lease_until = NULL
  WHERE id = p_id
    AND lease_owner = p_worker_id
    AND status = 'processing';
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_whatsapp_session_commands(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_session_commands(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.claim_whatsapp_session_command(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_session_command(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.complete_whatsapp_session_command(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_session_command(UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.claim_whatsapp_outbound_queue(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_outbound_queue(TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.complete_whatsapp_outbound_queue(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_outbound_queue(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ) TO service_role;

-- ------------------------------------------------------------
-- Account-membership guard: redeem_invitation deletes the caller's
-- personal account when it has no domain data, so the new account-scoped
-- tables from 076–078 must be checked too (keeps the invariant tested by
-- src/lib/auth/redeem-invitation-migration.test.ts).
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_sessions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_auth_creds WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_auth_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_session_commands WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_outbound_queue WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
