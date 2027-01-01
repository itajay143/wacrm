-- ============================================================
-- 088_whatsapp_message_parts
--
-- Multi-part template key/id persistence (GAP-25).
--
-- WhatsApp Web renders templates locally into ordered message parts
-- (e.g. a media header plus a long body text). Migration 080 stores only
-- the first part's provider id/key on `messages` and
-- `broadcast_recipients.whatsapp_message_id` stores only the first id,
-- so later-part receipts, quotes and reactions cannot be mapped back to
-- the logical send.
--
-- This migration adds:
--   * `messages.whatsapp_message_parts` JSONB — ordered array of
--     `{ providerMessageId, key?, timestamp? }` for every part of a
--     multi-part send. `message_id` / `whatsapp_message_key` keep the
--     first part so every existing single-part lookup and contract is
--     unchanged.
--   * `broadcast_recipients.whatsapp_message_ids` JSONB — ordered array
--     of every provider message id for a multi-part broadcast send.
--     `whatsapp_message_id` keeps the first id.
--   * `complete_whatsapp_outbound_queue_broadcast` also stores all part
--     ids from `p_result->'parts'` on the recipient row, preserving
--     migration 085's cancelled in-flight row handling.
--
-- Both columns are NULL for single-part sends. GIN (`jsonb_path_ops`)
-- indexes support the `@>` containment lookups used by message-key
-- resolution, status receipts and broadcast-recipient receipt mapping.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS whatsapp_message_parts JSONB;

ALTER TABLE public.broadcast_recipients
  ADD COLUMN IF NOT EXISTS whatsapp_message_ids JSONB;

COMMENT ON COLUMN public.messages.whatsapp_message_parts IS
  'Ordered provider results for every part of a multi-part template send '
  '([{providerMessageId, key?, timestamp?}]); NULL for single-part sends. '
  'message_id / whatsapp_message_key keep the first part.';
COMMENT ON COLUMN public.broadcast_recipients.whatsapp_message_ids IS
  'Ordered provider message ids for every part of a multi-part broadcast '
  'send; NULL for single-part sends. whatsapp_message_id keeps the first id.';

CREATE INDEX IF NOT EXISTS idx_messages_whatsapp_message_parts
  ON public.messages USING GIN (whatsapp_message_parts jsonb_path_ops);

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_message_ids
  ON public.broadcast_recipients USING GIN (whatsapp_message_ids jsonb_path_ops);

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
  v_row_status TEXT;
  v_effective_status TEXT;
  v_updated BOOLEAN;
  v_message_ids JSONB;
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

  SELECT q.status INTO v_row_status
  FROM public.whatsapp_outbound_queue q
  WHERE q.id = p_id
    AND q.account_id = p_account_id
    AND q.lease_owner = p_worker_id
    AND q.status IN ('processing', 'cancelled')
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- A row cancelled while the worker was sending may still complete as
  -- `sent` (the message actually left). Any other outcome stays
  -- cancelled so cancellation wins over failure/requeue and the row is
  -- never retried.
  v_effective_status := p_status;
  IF v_row_status = 'cancelled' AND p_status <> 'sent' THEN
    v_effective_status := 'cancelled';
  END IF;

  IF v_effective_status = 'sent'
     AND p_recipient_status = 'sent'
     AND p_result IS NOT NULL
     AND jsonb_typeof(p_result->'parts') = 'array'
     AND jsonb_array_length(p_result->'parts') > 1 THEN
    SELECT jsonb_agg(part.value->>'providerMessageId' ORDER BY part.ordinality)
      INTO v_message_ids
    FROM jsonb_array_elements(p_result->'parts')
      WITH ORDINALITY AS part(value, ordinality)
    WHERE part.value->>'providerMessageId' IS NOT NULL;
  END IF;

  UPDATE public.whatsapp_outbound_queue
  SET status = v_effective_status,
      result = CASE WHEN v_effective_status = 'sent' THEN COALESCE(p_result, result) ELSE result END,
      error = CASE
        WHEN v_effective_status = 'cancelled' THEN COALESCE(error, p_error)
        ELSE p_error
      END,
      sent_at = CASE WHEN v_effective_status = 'sent' THEN COALESCE(sent_at, NOW()) ELSE sent_at END,
      next_attempt_at = CASE
        WHEN v_effective_status = 'queued' THEN COALESCE(p_retry_at, NOW())
        ELSE next_attempt_at
      END,
      lease_owner = NULL,
      lease_until = NULL
  WHERE id = p_id
    AND account_id = p_account_id;
  v_updated := FOUND;
  IF NOT v_updated THEN
    RETURN FALSE;
  END IF;

  IF p_recipient_id IS NOT NULL
     AND p_broadcast_id IS NOT NULL
     AND p_recipient_status IS NOT NULL
     AND v_effective_status IN ('sent', 'failed') THEN
    UPDATE public.broadcast_recipients r
    SET status = CASE
          WHEN r.status IN ('delivered', 'read', 'replied') THEN r.status
          WHEN r.status = 'sent' AND p_recipient_status = 'failed' THEN r.status
          WHEN r.status = 'cancelled' AND p_recipient_status = 'failed' THEN r.status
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
        whatsapp_message_ids = CASE
          WHEN p_recipient_status = 'sent' AND v_message_ids IS NOT NULL
            THEN v_message_ids
          ELSE r.whatsapp_message_ids
        END,
        error_message = CASE
          WHEN p_recipient_status = 'failed'
               AND r.status NOT IN ('sent', 'delivered', 'read', 'replied', 'cancelled')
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

REVOKE ALL ON FUNCTION public.complete_whatsapp_outbound_queue_broadcast(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_outbound_queue_broadcast(UUID, TEXT, TEXT, JSONB, TEXT, TIMESTAMPTZ, UUID, UUID, UUID, TEXT) TO service_role;
