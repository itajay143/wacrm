-- ============================================================
-- 084_whatsapp_worker_reliability
--
-- Reliability fixes for the worker command and outbound queues:
--
-- whatsapp_session_commands
--   * `lease_until` + `attempts`: a command claimed by a worker that
--     crashes while `processing` used to be stranded forever (the 078
--     claim RPCs only selected `pending` rows). Claim now leases the row
--     for two minutes and stale processing rows become claimable again.
--
-- whatsapp_outbound_queue
--   * `renew_whatsapp_outbound_queue_lease`: keep the lease alive while
--     a slow send is in flight so another worker cannot reclaim and
--     double-send after the default 60 s lease.
--   * `defer_whatsapp_outbound_queue`: requeue a `not_connected` send
--     without consuming an attempt (and without clearing the error),
--     so broadcasts wait out a disconnect instead of exhausting
--     max_attempts in ~75 s.
--   * `complete_whatsapp_outbound_queue_broadcast`: atomically finish
--     the queue row and update its `broadcast_recipients` row in one
--     transaction, scoped by `account_id` + `broadcast_id`, never
--     downgrading a recipient that already has a later receipt state.
--   * `complete_whatsapp_outbound_queue` now keeps the last error on
--     requeue instead of clearing it.
--
-- All functions are SECURITY DEFINER with a pinned search_path and
-- EXECUTE granted only to service_role. Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE public.whatsapp_session_commands
  ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_session_commands_attempts_check'
      AND conrelid = 'public.whatsapp_session_commands'::regclass
  ) THEN
    ALTER TABLE public.whatsapp_session_commands
      ADD CONSTRAINT whatsapp_session_commands_attempts_check
      CHECK (attempts >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_whatsapp_session_commands_processing_lease
  ON public.whatsapp_session_commands (lease_until)
  WHERE status = 'processing';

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
       OR (
         status = 'processing'
         AND (lease_until IS NULL OR lease_until < NOW())
       )
    ORDER BY created_at
    LIMIT GREATEST(LEAST(COALESCE(p_limit, 10), 100), 0)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.whatsapp_session_commands c
  SET status = 'processing',
      lease_until = NOW() + INTERVAL '2 minutes',
      attempts = c.attempts + 1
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
  SET status = 'processing',
      lease_until = NOW() + INTERVAL '2 minutes',
      attempts = attempts + 1
  WHERE id = p_id
    AND (
      status = 'pending'
      OR (
        status = 'processing'
        AND (lease_until IS NULL OR lease_until < NOW())
      )
    );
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
      processed_at = NOW(),
      lease_until = NULL
  WHERE id = p_id
    AND status = 'processing';
  RETURN FOUND;
END;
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
      error = p_error,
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

CREATE OR REPLACE FUNCTION public.renew_whatsapp_outbound_queue_lease(
  p_id UUID,
  p_worker_id TEXT,
  p_lease_seconds INTEGER DEFAULT 60
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.whatsapp_outbound_queue
  SET lease_until = NOW() + make_interval(
    secs => GREATEST(LEAST(COALESCE(p_lease_seconds, 60), 600), 10)
  )
  WHERE id = p_id
    AND lease_owner = p_worker_id
    AND status = 'processing';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.defer_whatsapp_outbound_queue(
  p_id UUID,
  p_worker_id TEXT,
  p_error TEXT DEFAULT NULL,
  p_retry_at TIMESTAMPTZ DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.whatsapp_outbound_queue
  SET status = 'queued',
      error = p_error,
      next_attempt_at = COALESCE(p_retry_at, NOW()),
      attempts = GREATEST(attempts - 1, 0),
      lease_owner = NULL,
      lease_until = NULL
  WHERE id = p_id
    AND lease_owner = p_worker_id
    AND status = 'processing';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_whatsapp_outbound_queue_broadcast(
  p_id UUID,
  p_worker_id TEXT,
  p_status TEXT,
  p_result JSONB DEFAULT NULL,
  p_error TEXT DEFAULT NULL,
  p_retry_at TIMESTAMPTZ DEFAULT NULL,
  p_account_id UUID DEFAULT NULL,
  p_broadcast_id UUID DEFAULT NULL,
  p_recipient_id UUID DEFAULT NULL,
  p_recipient_status TEXT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated BOOLEAN;
BEGIN
  IF p_status NOT IN ('sent', 'failed', 'queued', 'cancelled') THEN
    RAISE EXCEPTION 'status must be sent, failed, queued or cancelled' USING ERRCODE = '22023';
  END IF;
  IF p_recipient_status IS NOT NULL
     AND p_recipient_status NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'recipient status must be sent or failed' USING ERRCODE = '22023';
  END IF;
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'account_id is required' USING ERRCODE = '22023';
  END IF;

  UPDATE public.whatsapp_outbound_queue
  SET status = p_status,
      result = CASE WHEN p_status = 'sent' THEN COALESCE(p_result, result) ELSE result END,
      error = p_error,
      sent_at = CASE WHEN p_status = 'sent' THEN NOW() ELSE sent_at END,
      next_attempt_at = CASE
        WHEN p_status = 'queued' THEN COALESCE(p_retry_at, NOW())
        ELSE next_attempt_at
      END,
      lease_owner = NULL,
      lease_until = NULL
  WHERE id = p_id
    AND account_id = p_account_id
    AND lease_owner = p_worker_id
    AND status = 'processing';
  v_updated := FOUND;
  IF NOT v_updated THEN
    RETURN FALSE;
  END IF;

  IF p_recipient_id IS NOT NULL
     AND p_broadcast_id IS NOT NULL
     AND p_recipient_status IS NOT NULL
     AND p_status IN ('sent', 'failed') THEN
    UPDATE public.broadcast_recipients r
    SET status = CASE
          WHEN r.status IN ('delivered', 'read', 'replied') THEN r.status
          WHEN r.status = 'sent' AND p_recipient_status = 'failed' THEN r.status
          ELSE p_recipient_status
        END,
        sent_at = CASE
          WHEN p_recipient_status = 'sent' AND r.sent_at IS NULL THEN NOW()
          ELSE r.sent_at
        END,
        whatsapp_message_id = CASE
          WHEN p_recipient_status = 'sent'
            THEN COALESCE(p_result->>'providerMessageId', r.whatsapp_message_id)
          ELSE r.whatsapp_message_id
        END,
        error_message = CASE
          WHEN p_recipient_status = 'failed'
               AND r.status NOT IN ('sent', 'delivered', 'read', 'replied')
            THEN p_error
          ELSE r.error_message
        END
    WHERE r.id = p_recipient_id
      AND r.broadcast_id = p_broadcast_id
      AND EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = p_broadcast_id
          AND b.account_id = p_account_id
      );
  END IF;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_whatsapp_session_commands(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_session_commands(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.claim_whatsapp_session_command(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_session_command(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.complete_whatsapp_session_command(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_session_command(UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.complete_whatsapp_outbound_queue(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_outbound_queue(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ) TO service_role;

REVOKE ALL ON FUNCTION public.renew_whatsapp_outbound_queue_lease(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.renew_whatsapp_outbound_queue_lease(UUID, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.defer_whatsapp_outbound_queue(UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.defer_whatsapp_outbound_queue(UUID, TEXT, TEXT, TIMESTAMPTZ) TO service_role;

REVOKE ALL ON FUNCTION public.complete_whatsapp_outbound_queue_broadcast(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_outbound_queue_broadcast(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, UUID, UUID, UUID, TEXT) TO service_role;
