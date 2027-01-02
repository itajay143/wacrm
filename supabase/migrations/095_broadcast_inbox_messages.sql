-- ============================================================
-- 095_broadcast_inbox_messages
--
-- Phase 22.4 — broadcast messages in the contact's conversation
-- history.
--
-- Broadcast template sends were tracked only in `broadcast_recipients`
-- and `whatsapp_outbound_queue`, so they never appeared in the Inbox,
-- quotes/reactions to them could not resolve, and status receipts
-- could not advance a `messages` row.
--
--   messages.broadcast_id           broadcast that produced the row
--   messages.broadcast_recipient_id broadcast recipient row (one per
--                                   recipient — unique partial index
--                                   prevents duplicate rows when a
--                                   send is retried/replayed)
--
-- A BEFORE INSERT/UPDATE trigger keeps the links consistent: the
-- recipient must belong to the broadcast, both must belong to the same
-- account as the message's conversation, and a row carrying only
-- `broadcast_recipient_id` gets `broadcast_id` filled in. This mirrors
-- the same-account row-link guards from migration 072.
--
-- `record_broadcast_message(...)` (below) is the security-definer RPC
-- the worker calls after a successful send: it finds or creates the
-- recipient's conversation, inserts the message row (idempotently),
-- updates the conversation preview and applies parked status receipts.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS broadcast_id UUID REFERENCES public.broadcasts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS broadcast_recipient_id UUID REFERENCES public.broadcast_recipients(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.messages.broadcast_id IS
  'Broadcast that produced this outbound message row (NULL for non-broadcast messages).';
COMMENT ON COLUMN public.messages.broadcast_recipient_id IS
  'broadcast_recipients row this message was sent to; unique per recipient to prevent duplicates.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_broadcast_recipient
  ON public.messages(broadcast_recipient_id)
  WHERE broadcast_recipient_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_broadcast
  ON public.messages(broadcast_id)
  WHERE broadcast_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.messages_broadcast_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conversation_account UUID;
  v_broadcast UUID;
  v_broadcast_account UUID;
  v_recipient_broadcast UUID;
BEGIN
  IF NEW.broadcast_id IS NULL AND NEW.broadcast_recipient_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT c.account_id INTO v_conversation_account
  FROM public.conversations c
  WHERE c.id = NEW.conversation_id;

  IF NEW.broadcast_recipient_id IS NOT NULL THEN
    SELECT r.broadcast_id, b.account_id
      INTO v_recipient_broadcast, v_broadcast_account
    FROM public.broadcast_recipients r
    JOIN public.broadcasts b ON b.id = r.broadcast_id
    WHERE r.id = NEW.broadcast_recipient_id;

    IF v_recipient_broadcast IS NULL THEN
      -- The recipient row can disappear underneath a message when a
      -- broadcast (or its recipient) is deleted: the FK actions clear
      -- broadcast_id and broadcast_recipient_id one UPDATE at a time,
      -- and the recipient cascade can already be gone when the
      -- broadcast_id SET NULL runs. Let that cleanup through; a
      -- genuinely dangling recipient_id is still rejected by the FK.
      IF TG_OP = 'UPDATE' AND NEW.broadcast_id IS NULL THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'broadcast recipient % does not exist', NEW.broadcast_recipient_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.broadcast_id IS NULL THEN
      NEW.broadcast_id := v_recipient_broadcast;
    ELSIF NEW.broadcast_id <> v_recipient_broadcast THEN
      RAISE EXCEPTION 'broadcast recipient % does not belong to broadcast %',
        NEW.broadcast_recipient_id, NEW.broadcast_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_broadcast_account IS DISTINCT FROM v_conversation_account THEN
      RAISE EXCEPTION 'broadcast recipient % belongs to another account',
        NEW.broadcast_recipient_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT b.account_id INTO v_broadcast_account
  FROM public.broadcasts b
  WHERE b.id = NEW.broadcast_id;

  IF v_broadcast_account IS NULL OR v_broadcast_account IS DISTINCT FROM v_conversation_account THEN
    RAISE EXCEPTION 'broadcast % does not exist for this account', NEW.broadcast_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.messages_broadcast_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS messages_broadcast_same_account ON public.messages;
CREATE TRIGGER messages_broadcast_same_account
  BEFORE INSERT OR UPDATE OF broadcast_id, broadcast_recipient_id, conversation_id ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.messages_broadcast_same_account();

-- ------------------------------------------------------------
-- record_broadcast_message: persist a successful broadcast send as an
-- outbound `messages` row in the recipient's conversation.
--
-- One security-definer call from the worker (service_role) does the
-- whole write atomically:
--   * resolves the recipient's contact and the account's broadcast,
--   * picks the conversation owner (whatsapp_config owner, else the
--     broadcast creator) and finds or creates the conversation,
--   * inserts one `messages` row linked by broadcast_id /
--     broadcast_recipient_id (ON CONFLICT DO NOTHING makes retries and
--     replays reuse the existing row instead of duplicating it),
--   * on a newly created row updates the conversation preview and
--     applies any early status receipts parked in
--     pending_message_statuses for the primary or part provider ids.
-- Returns the row id, conversation id and whether it was created; no row
-- when the recipient, broadcast or owner cannot be resolved.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_broadcast_message(
  p_account_id UUID,
  p_broadcast_id UUID,
  p_recipient_id UUID,
  p_provider_message_id TEXT,
  p_provider_message_key JSONB DEFAULT NULL,
  p_parts JSONB DEFAULT NULL,
  p_content JSONB DEFAULT NULL
) RETURNS TABLE (message_id UUID, conversation_id UUID, created BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_content JSONB := COALESCE(p_content, '{}'::JSONB);
  v_provider_id TEXT := NULLIF(BTRIM(COALESCE(p_provider_message_id, '')), '');
  v_contact UUID;
  v_owner UUID;
  v_config_owner UUID;
  v_conversation UUID;
  v_message UUID;
  v_sent_at TIMESTAMPTZ;
  v_preview TEXT;
  v_parts JSONB;
  v_key JSONB;
  v_interactive JSONB;
  v_ids TEXT[];
  v_part JSONB;
  v_part_id TEXT;
  v_wamid TEXT;
  v_target TEXT;
  v_error_code INTEGER;
  v_error_title TEXT;
  v_error_details TEXT;
BEGIN
  IF v_provider_id IS NULL
     OR p_account_id IS NULL
     OR p_broadcast_id IS NULL
     OR p_recipient_id IS NULL THEN
    RETURN;
  END IF;

  SELECT r.contact_id INTO v_contact
  FROM public.broadcast_recipients r
  WHERE r.id = p_recipient_id AND r.broadcast_id = p_broadcast_id;
  IF v_contact IS NULL THEN
    RETURN;
  END IF;

  SELECT b.user_id INTO v_owner
  FROM public.broadcasts b
  WHERE b.id = p_broadcast_id AND b.account_id = p_account_id;
  IF v_owner IS NULL THEN
    RETURN;
  END IF;

  SELECT w.user_id INTO v_config_owner
  FROM public.whatsapp_config w
  WHERE w.account_id = p_account_id
  LIMIT 1;
  v_owner := COALESCE(v_config_owner, v_owner);

  SELECT c.id INTO v_conversation
  FROM public.conversations c
  WHERE c.account_id = p_account_id AND c.contact_id = v_contact
  ORDER BY c.created_at ASC
  LIMIT 1;

  IF v_conversation IS NULL THEN
    INSERT INTO public.conversations (account_id, user_id, contact_id)
    VALUES (p_account_id, v_owner, v_contact)
    ON CONFLICT (account_id, contact_id) DO NOTHING
    RETURNING id INTO v_conversation;
    IF v_conversation IS NULL THEN
      SELECT c.id INTO v_conversation
      FROM public.conversations c
      WHERE c.account_id = p_account_id AND c.contact_id = v_contact
      ORDER BY c.created_at ASC
      LIMIT 1;
    END IF;
    IF v_conversation IS NULL THEN
      RETURN;
    END IF;
  END IF;

  v_sent_at := COALESCE(NULLIF(v_content->>'sent_at', '')::TIMESTAMPTZ, NOW());
  v_preview := NULLIF(v_content->>'preview', '');
  v_parts := CASE
    WHEN p_parts IS NULL OR p_parts = 'null'::JSONB THEN NULL ELSE p_parts END;
  v_key := CASE
    WHEN p_provider_message_key IS NULL OR p_provider_message_key = 'null'::JSONB
      THEN NULL ELSE p_provider_message_key END;
  v_interactive := CASE
    WHEN v_content->'interactive_payload' IS NULL
      OR v_content->'interactive_payload' = 'null'::JSONB
      THEN NULL ELSE v_content->'interactive_payload' END;

  INSERT INTO public.messages (
    conversation_id, sender_type, sender_id, content_type, content_text,
    media_url, template_header_text, template_name, interactive_payload,
    message_id, status, created_at, whatsapp_message_key,
    broadcast_id, broadcast_recipient_id, whatsapp_message_parts
  ) VALUES (
    v_conversation, 'agent', NULL, 'template',
    NULLIF(v_content->>'content_text', ''),
    NULLIF(v_content->>'media_url', ''),
    NULLIF(v_content->>'template_header_text', ''),
    v_content->>'template_name',
    v_interactive,
    v_provider_id, 'sent', v_sent_at, v_key,
    p_broadcast_id, p_recipient_id, v_parts
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_message;

  IF v_message IS NULL THEN
    SELECT m.id INTO v_message
    FROM public.messages m
    WHERE m.broadcast_recipient_id = p_recipient_id
    LIMIT 1;
    IF v_message IS NULL THEN
      RETURN;
    END IF;
    RETURN QUERY SELECT v_message, v_conversation, FALSE;
    RETURN;
  END IF;

  IF v_preview IS NOT NULL THEN
    UPDATE public.conversations
    SET last_message_text = v_preview,
        last_message_at = v_sent_at,
        updated_at = v_sent_at
    WHERE id = v_conversation AND account_id = p_account_id;
  END IF;

  v_ids := ARRAY[v_provider_id];
  IF v_parts IS NOT NULL AND jsonb_typeof(v_parts) = 'array' THEN
    FOR v_part IN SELECT value FROM jsonb_array_elements(v_parts) LOOP
      v_part_id := NULLIF(BTRIM(COALESCE(v_part->>'providerMessageId', '')), '');
      IF v_part_id IS NOT NULL THEN
        v_ids := array_append(v_ids, v_part_id);
      END IF;
    END LOOP;
  END IF;

  FOR v_wamid IN SELECT DISTINCT x FROM unnest(v_ids) AS x LOOP
    SELECT CASE
      WHEN bool_or(p.status = 'read') THEN 'read'
      WHEN bool_or(p.status = 'delivered') THEN 'delivered'
      WHEN bool_or(p.status = 'failed') THEN 'failed'
      ELSE NULL
    END INTO v_target
    FROM public.pending_message_statuses p
    WHERE p.account_id = p_account_id AND p.wamid = v_wamid;

    IF v_target IS NOT NULL THEN
      IF v_target = 'failed' THEN
        SELECT p.error_code, COALESCE(p.error_title, ''), p.error_details
        INTO v_error_code, v_error_title, v_error_details
        FROM public.pending_message_statuses p
        WHERE p.account_id = p_account_id
          AND p.wamid = v_wamid
          AND p.status = 'failed'
        LIMIT 1;
      END IF;

      UPDATE public.messages m
      SET status = v_target,
          error_code = CASE WHEN v_target = 'failed' THEN v_error_code ELSE m.error_code END,
          error_title = CASE WHEN v_target = 'failed' THEN v_error_title ELSE m.error_title END,
          error_details = CASE WHEN v_target = 'failed' THEN v_error_details ELSE m.error_details END
      WHERE m.id = v_message
        AND (
          (v_target = 'failed' AND m.status IN ('sending', 'sent'))
          OR (
            v_target <> 'failed'
            AND m.status <> 'failed'
            AND CASE v_target WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE -1 END
              > CASE m.status WHEN 'sending' THEN 0 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 99 END
          )
        );
    END IF;
  END LOOP;

  DELETE FROM public.pending_message_statuses p
  WHERE p.account_id = p_account_id AND p.wamid = ANY(v_ids);

  RETURN QUERY SELECT v_message, v_conversation, TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.record_broadcast_message(UUID, UUID, UUID, TEXT, JSONB, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_broadcast_message(UUID, UUID, UUID, TEXT, JSONB, JSONB, JSONB) TO service_role;
