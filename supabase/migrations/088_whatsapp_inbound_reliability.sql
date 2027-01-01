-- ============================================================
-- 088_whatsapp_inbound_reliability
--
-- Phase 15 reliability gaps for the WhatsApp Web (Baileys) worker.
--
-- 1. whatsapp_inbound_events — durable inbound event outbox.
--    The worker persists normalized inbound events here (write-ahead)
--    before delivering them to the app, claims pending rows with a
--    lease, retries transient failures with backoff, isolates poison
--    events (dead_letter), and preserves ordering per account/chat.
--    The app route marks the same dedupe_key row processed after the
--    inbound pipeline succeeds, so a redelivery after a crash cannot
--    duplicate messages or side effects. Old processed / dead-letter
--    rows are pruned by cleanup_whatsapp_inbound_events.
--
-- 2. whatsapp_message_cache — persisted Baileys message protocol data
--    (encrypted with the ENCRYPTION_KEY keyring) so `getMessage`
--    survives worker restarts and the 500-entry in-memory cache.
--    Retention is bounded by expires_at (TTL) plus per-account row and
--    byte caps enforced by cleanup_whatsapp_message_cache.
--
-- 3. whatsapp_pending_reactions — reactions whose target message has
--    not been stored yet. They are reconciled automatically when the
--    target message is inserted and by the worker's periodic sweep,
--    and expire after a TTL.
--
-- All three tables are service-role/worker only: RLS enabled with no
-- policies, all privileges revoked from PUBLIC/anon/authenticated.
-- RPCs are SECURITY DEFINER with a pinned search_path and EXECUTE
-- granted only to service_role.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- ------------------------------------------------------------
-- 1. whatsapp_inbound_events
-- ------------------------------------------------------------

CREATE SEQUENCE IF NOT EXISTS public.whatsapp_inbound_events_seq;

CREATE TABLE IF NOT EXISTS public.whatsapp_inbound_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq BIGINT NOT NULL DEFAULT nextval('public.whatsapp_inbound_events_seq'),
  account_id UUID REFERENCES public.accounts(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  chat_key TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER SEQUENCE public.whatsapp_inbound_events_seq
  OWNED BY public.whatsapp_inbound_events.seq;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_inbound_events_event_type_check'
      AND conrelid = 'public.whatsapp_inbound_events'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_inbound_events
      ADD CONSTRAINT whatsapp_inbound_events_event_type_check
      CHECK (event_type IN ('message', 'reaction', 'status'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_inbound_events_status_check'
      AND conrelid = 'public.whatsapp_inbound_events'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_inbound_events
      ADD CONSTRAINT whatsapp_inbound_events_status_check
      CHECK (status IN ('pending', 'processing', 'processed', 'dead_letter'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_inbound_events_attempts_check'
      AND conrelid = 'public.whatsapp_inbound_events'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_inbound_events
      ADD CONSTRAINT whatsapp_inbound_events_attempts_check
      CHECK (attempts >= 0 AND max_attempts >= 1);
  END IF;
END $$;

COMMENT ON TABLE public.whatsapp_inbound_events IS
  'Durable worker→app inbound event outbox and processed-event receipt. '
  'Rows are claimed with a lease, retried with backoff, dead-lettered on '
  'poison/exhaustion, ordered per account/chat, and pruned after retention. '
  'Service-role only.';
COMMENT ON COLUMN public.whatsapp_inbound_events.dedupe_key IS
  'Deterministic per-event key shared by the worker outbox and the app route; '
  'prevents duplicate messages/side effects on retry or crash replay.';
COMMENT ON COLUMN public.whatsapp_inbound_events.chat_key IS
  'Ordering partition (account + chat); later events in a partition wait '
  'behind the earliest pending/processing event.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_inbound_events_seq
  ON public.whatsapp_inbound_events (seq);
CREATE INDEX IF NOT EXISTS idx_whatsapp_inbound_events_pending
  ON public.whatsapp_inbound_events (status, available_at)
  WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS idx_whatsapp_inbound_events_chat
  ON public.whatsapp_inbound_events (account_id, chat_key, seq)
  WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS idx_whatsapp_inbound_events_lease
  ON public.whatsapp_inbound_events (lease_until)
  WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS idx_whatsapp_inbound_events_processed
  ON public.whatsapp_inbound_events (processed_at)
  WHERE status IN ('processed', 'dead_letter');

DROP TRIGGER IF EXISTS set_updated_at ON public.whatsapp_inbound_events;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.whatsapp_inbound_events
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.whatsapp_inbound_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_inbound_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_inbound_events TO service_role;
REVOKE ALL ON SEQUENCE public.whatsapp_inbound_events_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.whatsapp_inbound_events_seq TO service_role;

-- ------------------------------------------------------------
-- 2. whatsapp_message_cache
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.whatsapp_message_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  remote_jid TEXT,
  payload TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, message_id)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_message_cache_payload_bytes_check'
      AND conrelid = 'public.whatsapp_message_cache'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_message_cache
      ADD CONSTRAINT whatsapp_message_cache_payload_bytes_check
      CHECK (payload_bytes >= 0);
  END IF;
END $$;

COMMENT ON TABLE public.whatsapp_message_cache IS
  'Persisted Baileys message protocol data for getMessage() after restarts. '
  'payload is AES-256-GCM encrypted with the ENCRYPTION_KEY keyring; '
  'expires_at + per-account caps bound storage. Service-role only.';
COMMENT ON COLUMN public.whatsapp_message_cache.payload IS
  'Encrypted BufferJSON serialization of the Baileys proto.IMessage.';

CREATE INDEX IF NOT EXISTS idx_whatsapp_message_cache_account_created
  ON public.whatsapp_message_cache (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_message_cache_expires
  ON public.whatsapp_message_cache (expires_at);

ALTER TABLE public.whatsapp_message_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_message_cache FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_message_cache TO service_role;

-- ------------------------------------------------------------
-- 3. whatsapp_pending_reactions
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.whatsapp_pending_reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  chat_jid TEXT NOT NULL DEFAULT '',
  sender_jid TEXT,
  target_message_id TEXT NOT NULL,
  provider_message_id TEXT,
  emoji TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, conversation_id, target_message_id, contact_id)
);

COMMENT ON TABLE public.whatsapp_pending_reactions IS
  'Customer reactions whose target message has not been stored yet. '
  'Reconciled when the target message is inserted or by the worker sweep; '
  'expires_at bounds unresolved rows. Service-role only.';

CREATE INDEX IF NOT EXISTS idx_whatsapp_pending_reactions_target
  ON public.whatsapp_pending_reactions (account_id, conversation_id, target_message_id);
CREATE INDEX IF NOT EXISTS idx_whatsapp_pending_reactions_expires
  ON public.whatsapp_pending_reactions (expires_at);
CREATE INDEX IF NOT EXISTS idx_whatsapp_pending_reactions_created
  ON public.whatsapp_pending_reactions (created_at);

ALTER TABLE public.whatsapp_pending_reactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_pending_reactions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_pending_reactions TO service_role;

-- ------------------------------------------------------------
-- Inbound event outbox RPCs (service role only)
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_whatsapp_inbound_events(
  p_worker_id TEXT,
  p_limit INTEGER DEFAULT 20,
  p_lease_seconds INTEGER DEFAULT 60
) RETURNS SETOF public.whatsapp_inbound_events
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit INTEGER := GREATEST(LEAST(COALESCE(p_limit, 20), 100), 0);
  v_lease INTEGER := GREATEST(LEAST(COALESCE(p_lease_seconds, 60), 600), 10);
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id)) = 0 THEN
    RAISE EXCEPTION 'worker_id is required' USING ERRCODE = '22023';
  END IF;

  -- Rows that exhausted attempts and whose lease expired are dead-lettered
  -- so they cannot be reclaimed forever and their chat's next event can move.
  UPDATE public.whatsapp_inbound_events
  SET status = 'dead_letter',
      last_error = COALESCE(last_error, 'delivery lease expired after max attempts'),
      lease_owner = NULL,
      lease_until = NULL,
      processed_at = NOW(),
      updated_at = NOW()
  WHERE status = 'processing'
    AND attempts >= max_attempts
    AND (lease_until IS NULL OR lease_until < NOW());

  RETURN QUERY
  WITH head AS (
    SELECT DISTINCT ON (account_id, chat_key) id, seq
    FROM public.whatsapp_inbound_events
    WHERE status IN ('pending', 'processing')
    ORDER BY account_id, chat_key, seq
  ),
  candidates AS (
    SELECT e.id
    FROM public.whatsapp_inbound_events e
    JOIN head h ON h.id = e.id
    WHERE e.attempts < e.max_attempts
      AND (
        (e.status = 'pending' AND e.available_at <= NOW())
        OR (
          e.status = 'processing'
          AND (e.lease_until IS NULL OR e.lease_until < NOW())
        )
      )
    ORDER BY e.seq
    LIMIT v_limit
    FOR UPDATE OF e SKIP LOCKED
  )
  UPDATE public.whatsapp_inbound_events e
  SET status = 'processing',
      attempts = e.attempts + 1,
      lease_owner = p_worker_id,
      lease_until = NOW() + make_interval(secs => v_lease),
      updated_at = NOW()
  FROM candidates c
  WHERE e.id = c.id
  RETURNING e.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_whatsapp_inbound_event(
  p_id UUID,
  p_worker_id TEXT,
  p_status TEXT,
  p_error TEXT DEFAULT NULL,
  p_retry_seconds INTEGER DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_status NOT IN ('processed', 'pending', 'dead_letter') THEN
    RAISE EXCEPTION 'status must be processed, pending or dead_letter'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.whatsapp_inbound_events
  SET status = p_status,
      last_error = CASE WHEN p_status = 'processed' THEN NULL ELSE p_error END,
      available_at = CASE
        WHEN p_status = 'pending' THEN NOW() + make_interval(
          secs => GREATEST(COALESCE(p_retry_seconds, 0), 0)
        )
        ELSE available_at
      END,
      processed_at = CASE
        WHEN p_status IN ('processed', 'dead_letter') THEN NOW()
        ELSE processed_at
      END,
      lease_owner = NULL,
      lease_until = NULL,
      updated_at = NOW()
  WHERE id = p_id
    AND lease_owner = p_worker_id
    AND status = 'processing';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_whatsapp_inbound_event(
  p_id UUID,
  p_worker_id TEXT,
  p_error TEXT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.whatsapp_inbound_events
  SET status = 'pending',
      attempts = GREATEST(attempts - 1, 0),
      last_error = COALESCE(p_error, last_error),
      available_at = NOW(),
      lease_owner = NULL,
      lease_until = NULL,
      updated_at = NOW()
  WHERE id = p_id
    AND lease_owner = p_worker_id
    AND status = 'processing';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_whatsapp_inbound_events(
  p_processed_retention_seconds INTEGER DEFAULT 604800,
  p_dead_letter_retention_seconds INTEGER DEFAULT 2592000,
  p_limit INTEGER DEFAULT 1000
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_processed_retention INTEGER := GREATEST(
    COALESCE(p_processed_retention_seconds, 604800), 0
  );
  v_dead_letter_retention INTEGER := GREATEST(
    COALESCE(p_dead_letter_retention_seconds, 2592000), 0
  );
  v_limit INTEGER := GREATEST(LEAST(COALESCE(p_limit, 1000), 10000), 0);
  v_deleted INTEGER := 0;
BEGIN
  WITH doomed AS (
    SELECT id
    FROM public.whatsapp_inbound_events
    WHERE (
        status = 'processed'
        AND processed_at IS NOT NULL
        AND processed_at < NOW() - make_interval(secs => v_processed_retention)
      )
      OR (
        status = 'dead_letter'
        AND processed_at IS NOT NULL
        AND processed_at < NOW() - make_interval(secs => v_dead_letter_retention)
      )
    ORDER BY processed_at
    LIMIT v_limit
  )
  DELETE FROM public.whatsapp_inbound_events e
  USING doomed d
  WHERE e.id = d.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- ------------------------------------------------------------
-- Message cache cleanup (TTL + per-account row/byte caps)
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cleanup_whatsapp_message_cache(
  p_max_rows INTEGER DEFAULT 2000,
  p_max_bytes BIGINT DEFAULT 26214400
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_max_rows INTEGER := GREATEST(LEAST(COALESCE(p_max_rows, 2000), 100000), 1);
  v_max_bytes BIGINT := GREATEST(COALESCE(p_max_bytes, 26214400), 1024);
  v_count INTEGER := 0;
  v_deleted INTEGER := 0;
BEGIN
  DELETE FROM public.whatsapp_message_cache
  WHERE expires_at <= NOW();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_deleted := v_deleted + v_count;

  WITH ranked AS (
    SELECT id,
           ROW_NUMBER() OVER (
             PARTITION BY account_id ORDER BY created_at DESC, id DESC
           ) AS rn,
           SUM(payload_bytes) OVER (
             PARTITION BY account_id
             ORDER BY created_at DESC, id DESC
             ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
           ) AS running_bytes
    FROM public.whatsapp_message_cache
  )
  DELETE FROM public.whatsapp_message_cache c
  USING ranked r
  WHERE c.id = r.id
    AND (r.rn > v_max_rows OR r.running_bytes > v_max_bytes);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_deleted := v_deleted + v_count;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_whatsapp_inbound_events(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_inbound_events(TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.complete_whatsapp_inbound_event(UUID, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_inbound_event(UUID, TEXT, TEXT, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.release_whatsapp_inbound_event(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_whatsapp_inbound_event(UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_whatsapp_inbound_events(INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_whatsapp_inbound_events(INTEGER, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_whatsapp_message_cache(INTEGER, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_whatsapp_message_cache(INTEGER, BIGINT) TO service_role;

-- ------------------------------------------------------------
-- Account-membership guard: redeem_invitation deletes the caller's
-- personal account when it has no domain data, so the new account-scoped
-- tables from 088 must be checked too (keeps the invariant tested by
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
    RAISE EXCEPTION 'You are already a member of this account' USING ERRCODE = '23505';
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
    UNION ALL SELECT 1 FROM contact_identities WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_lid_mappings WHERE account_id = v_old_account_id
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
    UNION ALL SELECT 1 FROM whatsapp_inbound_events WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_message_cache WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_pending_reactions WHERE account_id = v_old_account_id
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
