-- ============================================================
-- 096_message_cache_retention
--
-- Phase 22.2 — bounded protocol-message cache retention.
--
--   * whatsapp_message_cache gains from_me / participant so a cached
--     message's Baileys key can be rebuilt from the row itself instead
--     of only from the incoming getMessage request (LIM-013).
--   * put_whatsapp_message_cache(...) upserts one row and prunes that
--     account's cache in the same call: expired rows first, then rows
--     beyond the configured row/byte caps (oldest first). Caps are now
--     enforced at write time instead of only by the periodic cleanup
--     (LIM-011); cleanup_whatsapp_message_cache stays as the backstop.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE public.whatsapp_message_cache
  ADD COLUMN IF NOT EXISTS from_me BOOLEAN,
  ADD COLUMN IF NOT EXISTS participant TEXT;

COMMENT ON COLUMN public.whatsapp_message_cache.from_me IS
  'Baileys key.fromMe of the cached message (NULL for rows written before migration 096; the reader falls back to the request key).';
COMMENT ON COLUMN public.whatsapp_message_cache.participant IS
  'Baileys key.participant of the cached message when present.';

CREATE OR REPLACE FUNCTION public.put_whatsapp_message_cache(
  p_account_id UUID,
  p_message_id TEXT,
  p_remote_jid TEXT,
  p_from_me BOOLEAN,
  p_participant TEXT,
  p_payload TEXT,
  p_payload_bytes INTEGER,
  p_created_at TIMESTAMPTZ,
  p_expires_at TIMESTAMPTZ,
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
  v_deleted INTEGER := 0;
  v_count INTEGER := 0;
BEGIN
  IF p_account_id IS NULL
     OR p_message_id IS NULL
     OR BTRIM(p_message_id) = ''
     OR p_payload IS NULL
     OR p_payload = '' THEN
    RETURN 0;
  END IF;

  INSERT INTO public.whatsapp_message_cache (
    account_id, message_id, remote_jid, from_me, participant,
    payload, payload_bytes, created_at, expires_at
  ) VALUES (
    p_account_id,
    BTRIM(p_message_id),
    p_remote_jid,
    p_from_me,
    p_participant,
    p_payload,
    GREATEST(COALESCE(p_payload_bytes, 0), 0),
    COALESCE(p_created_at, NOW()),
    COALESCE(p_expires_at, NOW())
  )
  ON CONFLICT (account_id, message_id) DO UPDATE SET
    remote_jid = EXCLUDED.remote_jid,
    from_me = EXCLUDED.from_me,
    participant = EXCLUDED.participant,
    payload = EXCLUDED.payload,
    payload_bytes = EXCLUDED.payload_bytes,
    created_at = EXCLUDED.created_at,
    expires_at = EXCLUDED.expires_at;

  -- Expired rows for this account first.
  DELETE FROM public.whatsapp_message_cache
  WHERE account_id = p_account_id AND expires_at <= NOW();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_deleted := v_deleted + v_count;

  -- Then the oldest rows beyond the row/byte caps.
  WITH ranked AS (
    SELECT id,
           ROW_NUMBER() OVER (ORDER BY created_at DESC, id DESC) AS rn,
           SUM(payload_bytes) OVER (
             ORDER BY created_at DESC, id DESC
             ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
           ) AS running_bytes
    FROM public.whatsapp_message_cache
    WHERE account_id = p_account_id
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

REVOKE ALL ON FUNCTION public.put_whatsapp_message_cache(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.put_whatsapp_message_cache(UUID, TEXT, TEXT, BOOLEAN, TEXT, TEXT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, BIGINT) TO service_role;
