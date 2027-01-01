-- ============================================================
-- 083_phase8_contact_and_reply_fixes
--
-- Phase 8 feature-domain fixes for WhatsApp Web (Baileys):
--
--   1. filter_contacts_by_tags now searches the WhatsApp identity
--      columns too (wa_username, wa_user_id, wa_jid, wa_lid), matching
--      the client-side contactSearchFilter. LID-only contacts are
--      reachable by username/BSUID/JID without a phone number.
--   2. track_conversation_message_times counts every non-failed
--      outbound message as a reply. Bot sends (flows, automations,
--      AI auto-reply) are stored with sender_type = 'bot' and
--      ai_generated = false, so last_reply_at never advanced and the
--      inbox/dashboard kept showing the conversation as awaiting a
--      reply. Existing rows are backfilled.
--   3. park_automation_reply_wait supersedes the previous waiting run
--      and inserts the new one in a single transaction, and a unique
--      partial index keeps at most one awaiting_reply row per
--      (account, contact). Concurrent parks can no longer leave two
--      active waits racing for the same reply.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Tag-filtered contact search covers WhatsApp identity
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.filter_contacts_by_tags(
  p_tag_ids UUID[],
  p_search TEXT DEFAULT NULL,
  p_limit INT DEFAULT 25,
  p_offset INT DEFAULT 0,
  p_phone_pattern TEXT DEFAULT NULL
)
RETURNS TABLE (contact contacts, total_count BIGINT)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH matched AS (
    SELECT DISTINCT c.id, c.created_at
    FROM contacts c
    JOIN contact_tags ct ON ct.contact_id = c.id
    WHERE ct.tag_id = ANY(p_tag_ids)
      AND (
        p_search IS NULL
        OR c.name ILIKE '%' || p_search || '%'
        OR c.phone ILIKE '%' || p_search || '%'
        OR c.email ILIKE '%' || p_search || '%'
        OR c.wa_username ILIKE '%' || p_search || '%'
        OR c.wa_user_id ILIKE '%' || p_search || '%'
        OR c.wa_jid ILIKE '%' || p_search || '%'
        OR c.wa_lid ILIKE '%' || p_search || '%'
      )
      AND (
        p_phone_pattern IS NULL
        OR c.phone_normalized LIKE p_phone_pattern
      )
  ),
  page AS (
    SELECT id, count(*) OVER() AS total_count
    FROM matched
    ORDER BY created_at DESC, id
    LIMIT p_limit OFFSET p_offset
  )
  SELECT c AS contact, page.total_count
  FROM page
  JOIN contacts c ON c.id = page.id
  ORDER BY c.created_at DESC, c.id;
$$;

ALTER FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT) TO authenticated;

-- ------------------------------------------------------------
-- 2. Bot replies advance conversations.last_reply_at
-- ------------------------------------------------------------
UPDATE conversations c
SET last_reply_at = GREATEST(COALESCE(c.last_reply_at, m.latest), m.latest)
FROM (
  SELECT conversation_id, max(created_at) AS latest
  FROM messages
  WHERE (sender_type IN ('agent', 'bot') OR ai_generated)
    AND status <> 'failed'
  GROUP BY conversation_id
) m
WHERE m.conversation_id = c.id
  AND (c.last_reply_at IS NULL OR c.last_reply_at < m.latest);

CREATE OR REPLACE FUNCTION public.track_conversation_message_times()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.sender_type = 'customer' THEN
      UPDATE conversations
      SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, NEW.created_at), NEW.created_at)
      WHERE id = NEW.conversation_id;
    ELSIF (NEW.sender_type IN ('agent', 'bot') OR NEW.ai_generated)
      AND NEW.status IS DISTINCT FROM 'failed' THEN
      UPDATE conversations
      SET last_reply_at = GREATEST(COALESCE(last_reply_at, NEW.created_at), NEW.created_at)
      WHERE id = NEW.conversation_id;
    END IF;
  ELSIF NEW.status = 'failed'
    AND OLD.status IS DISTINCT FROM 'failed'
    AND (NEW.sender_type IN ('agent', 'bot') OR NEW.ai_generated) THEN
    UPDATE conversations
    SET last_reply_at = (
      SELECT max(m.created_at)
      FROM messages m
      WHERE m.conversation_id = NEW.conversation_id
        AND (m.sender_type IN ('agent', 'bot') OR m.ai_generated)
        AND m.status <> 'failed'
    )
    WHERE id = NEW.conversation_id;
  END IF;
  RETURN NULL;
END;
$$;

ALTER FUNCTION public.track_conversation_message_times() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.track_conversation_message_times() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 3. Atomic park for awaiting-reply runs
-- ------------------------------------------------------------
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY account_id, contact_id
           ORDER BY created_at DESC, id DESC
         ) AS newest_first
  FROM automation_pending_executions
  WHERE status = 'awaiting_reply'
    AND contact_id IS NOT NULL
),
retired AS (
  UPDATE automation_pending_executions p
  SET status = 'superseded'
  FROM ranked
  WHERE p.id = ranked.id
    AND ranked.newest_first > 1
  RETURNING p.log_id
)
UPDATE automation_logs
SET error_message = 'superseded by a newer awaiting-reply run for the same contact'
WHERE id IN (SELECT log_id FROM retired WHERE log_id IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_pending_awaiting_reply_per_contact
  ON automation_pending_executions (account_id, contact_id)
  WHERE status = 'awaiting_reply';

CREATE OR REPLACE FUNCTION public.park_automation_reply_wait(
  p_automation_id UUID,
  p_account_id UUID,
  p_user_id UUID,
  p_contact_id UUID,
  p_log_id UUID,
  p_parent_step_id UUID,
  p_branch TEXT,
  p_next_step_position INTEGER,
  p_parked_step_id UUID,
  p_context JSONB,
  p_run_at TIMESTAMPTZ
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
BEGIN
  UPDATE automation_pending_executions
  SET status = 'superseded'
  WHERE account_id = p_account_id
    AND contact_id = p_contact_id
    AND status = 'awaiting_reply';

  INSERT INTO automation_pending_executions (
    automation_id, account_id, user_id, contact_id, log_id,
    parent_step_id, branch, next_step_position, parked_step_id,
    context, run_at, status
  ) VALUES (
    p_automation_id, p_account_id, p_user_id, p_contact_id, p_log_id,
    p_parent_step_id, p_branch, p_next_step_position, p_parked_step_id,
    COALESCE(p_context, '{}'::jsonb), p_run_at, 'awaiting_reply'
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

ALTER FUNCTION public.park_automation_reply_wait(
  UUID, UUID, UUID, UUID, UUID, UUID, TEXT, INTEGER, UUID, JSONB, TIMESTAMPTZ
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.park_automation_reply_wait(
  UUID, UUID, UUID, UUID, UUID, UUID, TEXT, INTEGER, UUID, JSONB, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.park_automation_reply_wait(
  UUID, UUID, UUID, UUID, UUID, UUID, TEXT, INTEGER, UUID, JSONB, TIMESTAMPTZ
) TO service_role;

-- ------------------------------------------------------------
-- 4. Atomic knowledge-base re-ingest
-- ------------------------------------------------------------
-- Delete the document's old chunks and insert the new generation in
-- one statement set, so a failed re-ingest can never leave both
-- generations (or neither) searchable. SECURITY INVOKER: the caller's
-- RLS policies on ai_knowledge_chunks still apply.
CREATE OR REPLACE FUNCTION public.replace_ai_knowledge_chunks(
  p_document_id UUID,
  p_account_id UUID,
  p_chunks JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  DELETE FROM ai_knowledge_chunks
  WHERE document_id = p_document_id
    AND account_id = p_account_id;

  IF p_chunks IS NOT NULL AND jsonb_array_length(p_chunks) > 0 THEN
    INSERT INTO ai_knowledge_chunks (
      document_id, account_id, chunk_index, content, embedding
    )
    SELECT
      p_document_id,
      p_account_id,
      COALESCE((c->>'chunk_index')::integer, 0),
      c->>'content',
      CASE
        WHEN c->>'embedding' IS NULL THEN NULL
        ELSE (c->>'embedding')::vector(1536)
      END
    FROM jsonb_array_elements(p_chunks) WITH ORDINALITY AS t(c, ord)
    ORDER BY ord;
  END IF;
END;
$$;

ALTER FUNCTION public.replace_ai_knowledge_chunks(UUID, UUID, JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.replace_ai_knowledge_chunks(UUID, UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.replace_ai_knowledge_chunks(UUID, UUID, JSONB) TO authenticated, service_role;

-- ------------------------------------------------------------
-- 5. Realtime DELETE events for filtered tables (GAP-31)
-- ------------------------------------------------------------
-- With the default replica identity, Supabase Realtime DELETE payloads
-- carry only the primary key, so server-side filters on conversation_id
-- / account_id drop them. FULL lets reaction removals and presence
-- leaves reach the inbox/presence subscribers.
ALTER TABLE message_reactions REPLICA IDENTITY FULL;
ALTER TABLE member_presence REPLICA IDENTITY FULL;
