-- ============================================================
-- 097_remove_legacy_bsuid
--
-- Remove obsolete Meta BSUID compatibility (Phase 22.3, LIM-020).
--
-- The app is WhatsApp Web (Baileys) only: inbound identities are the
-- phone number, the phone-number JID (`wa_jid`) and the privacy LID
-- (`wa_lid`); a BSUID (business-scoped user ID) is not an addressable
-- target on WhatsApp Web and the Cloud API that sent it is gone
-- (migration 094). The owner waived legacy customer-data migration, so
-- the historical columns, alias kind and helper branches are dropped
-- rather than kept read-only.
--
-- Changes:
--   1. `canonical_contact_identity` drops the `bsuid` branch.
--   2. `is_placeholder_contact_name` loses its `p_wa_user_id`
--      parameter (5-arg signature; the 6-arg version is dropped).
--   3. `sync_contact_identity_rows` drops the `wa_user_id` alias
--      branch and the trigger stops watching that column.
--   4. `merge_contacts` drops the `bsuid` alias carry-over and the
--      `wa_user_id` / `wa_parent_user_id` profile merge.
--   5. `filter_contacts_by_tags` stops searching `wa_user_id`.
--   6. `contact_identities` loses `kind = 'bsuid'` rows and the kind
--      CHECK becomes ('jid', 'lid', 'phone').
--   7. `contacts.wa_user_id`, `contacts.wa_parent_user_id` and their
--      unique index are dropped. `contacts.wa_username` stays (display
--      + search only).
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- ------------------------------------------------------------
-- 1. canonical_contact_identity: no bsuid namespace
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.canonical_contact_identity(
  p_kind TEXT,
  p_value TEXT
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE p_kind
    WHEN 'phone' THEN NULLIF(regexp_replace(COALESCE(p_value, ''), '\D', '', 'g'), '')
    WHEN 'jid' THEN CASE
      WHEN lower(btrim(COALESCE(p_value, ''))) ~ '^[0-9]+([:_][0-9]+)*@(s\.whatsapp\.net|c\.us|hosted)$'
        THEN regexp_replace(lower(btrim(p_value)), '^([0-9]+)[:_0-9]*@.*$', '\1@')
             || CASE
                  WHEN lower(btrim(p_value)) ~ '@c\.us$' THEN 's.whatsapp.net'
                  ELSE split_part(lower(btrim(p_value)), '@', 2)
                END
      ELSE NULL
    END
    WHEN 'lid' THEN CASE
      WHEN lower(btrim(COALESCE(p_value, ''))) ~ '^[0-9]+([:_][0-9]+)*@(lid|hosted\.lid)$'
        THEN regexp_replace(lower(btrim(p_value)), '^([0-9]+)[:_0-9]*@.*$', '\1@')
             || split_part(lower(btrim(p_value)), '@', 2)
      ELSE NULL
    END
    ELSE NULL
  END;
$$;

ALTER FUNCTION public.canonical_contact_identity(TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.canonical_contact_identity(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 2. is_placeholder_contact_name: 5-arg signature
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_placeholder_contact_name(
  p_name TEXT,
  p_phone TEXT,
  p_wa_username TEXT,
  p_wa_jid TEXT,
  p_wa_lid TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    p_name IS NULL
      OR btrim(p_name) = ''
      OR p_name ~* '@(lid|s\.whatsapp\.net|c\.us|g\.us|broadcast|newsletter)(:\d+)?$'
      OR p_name = p_wa_username
      OR p_name = p_wa_jid
      OR p_name = p_wa_lid
      OR (
        regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g') <> ''
        AND p_name ~ '^[+\d\s().-]+$'
        AND regexp_replace(p_name, '\D', '', 'g')
          = regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g')
      ),
    FALSE
  );
$$;

DROP FUNCTION IF EXISTS public.is_placeholder_contact_name(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT);
ALTER FUNCTION public.is_placeholder_contact_name(TEXT, TEXT, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_placeholder_contact_name(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 3. sync_contact_identity_rows: no wa_user_id branch
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_contact_identity_rows()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_value TEXT;
  v_old TEXT;
  v_lid TEXT;
  v_pn TEXT;
  v_phone TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.phone IS DISTINCT FROM NEW.phone THEN
      v_old := public.canonical_contact_identity('phone', OLD.phone);
      IF v_old IS NOT NULL THEN
        DELETE FROM public.contact_identities
         WHERE account_id = NEW.account_id AND contact_id = NEW.id
           AND kind = 'phone' AND value = v_old;
      END IF;
    END IF;
    IF OLD.wa_jid IS DISTINCT FROM NEW.wa_jid THEN
      v_old := public.canonical_contact_identity('jid', OLD.wa_jid);
      IF v_old IS NOT NULL THEN
        DELETE FROM public.contact_identities
         WHERE account_id = NEW.account_id AND contact_id = NEW.id
           AND kind = 'jid' AND value = v_old;
      END IF;
      v_old := public.canonical_contact_identity('lid', OLD.wa_jid);
      IF v_old IS NOT NULL THEN
        DELETE FROM public.contact_identities
         WHERE account_id = NEW.account_id AND contact_id = NEW.id
           AND kind = 'lid' AND value = v_old;
      END IF;
    END IF;
    IF OLD.wa_lid IS DISTINCT FROM NEW.wa_lid THEN
      v_old := public.canonical_contact_identity('lid', OLD.wa_lid);
      IF v_old IS NOT NULL THEN
        DELETE FROM public.contact_identities
         WHERE account_id = NEW.account_id AND contact_id = NEW.id
           AND kind = 'lid' AND value = v_old;
      END IF;
    END IF;
  END IF;

  v_value := public.canonical_contact_identity('phone', NEW.phone);
  IF v_value IS NOT NULL THEN
    INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
    VALUES (NEW.account_id, NEW.id, 'phone', v_value)
    ON CONFLICT (account_id, kind, value) DO NOTHING;
  END IF;

  v_value := public.canonical_contact_identity('jid', NEW.wa_jid);
  IF v_value IS NOT NULL THEN
    INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
    VALUES (NEW.account_id, NEW.id, 'jid', v_value)
    ON CONFLICT (account_id, kind, value) DO NOTHING;
  END IF;

  -- A legacy row may hold a LID in wa_jid; store it in the right namespace.
  v_value := public.canonical_contact_identity('lid', NEW.wa_jid);
  IF v_value IS NOT NULL THEN
    INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
    VALUES (NEW.account_id, NEW.id, 'lid', v_value)
    ON CONFLICT (account_id, kind, value) DO NOTHING;
  END IF;

  v_value := public.canonical_contact_identity('lid', NEW.wa_lid);
  IF v_value IS NOT NULL THEN
    INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
    VALUES (NEW.account_id, NEW.id, 'lid', v_value)
    ON CONFLICT (account_id, kind, value) DO NOTHING;
  END IF;

  -- A contact that carries both a LID and a phone-number address proves
  -- the LID ↔ PN pairing for this account; persist it for future
  -- LID-only/PN-only deliveries.
  v_lid := public.canonical_contact_identity('lid', NEW.wa_lid);
  IF v_lid IS NULL THEN
    v_lid := public.canonical_contact_identity('lid', NEW.wa_jid);
  END IF;
  v_pn := public.canonical_contact_identity('jid', NEW.wa_jid);
  IF v_pn IS NULL THEN
    v_phone := public.canonical_contact_identity('phone', NEW.phone);
    IF v_phone ~ '^[1-9][0-9]{7,14}$' THEN
      v_pn := v_phone || '@s.whatsapp.net';
    END IF;
  END IF;
  IF v_lid IS NOT NULL AND v_pn IS NOT NULL THEN
    INSERT INTO public.contact_lid_mappings (account_id, lid, pn, phone)
    VALUES (NEW.account_id, v_lid, v_pn, split_part(v_pn, '@', 1))
    ON CONFLICT DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_contact_identity_rows() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sync_contact_identity_rows ON public.contacts;
CREATE TRIGGER sync_contact_identity_rows
  AFTER INSERT OR UPDATE OF phone, wa_jid, wa_lid ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.sync_contact_identity_rows();

-- ------------------------------------------------------------
-- 4. merge_contacts: no bsuid / wa_user_id references
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.merge_contacts(
  p_account_id UUID,
  p_survivor_id UUID,
  p_loser_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_survivor public.contacts%ROWTYPE;
  v_loser public.contacts%ROWTYPE;
  v_surv_conv public.conversations%ROWTYPE;
  v_loser_conv public.conversations%ROWTYPE;
  v_conv_survivor UUID;
  v_conv_loser UUID;
  v_conv_merged BOOLEAN := FALSE;
  v_messages_moved INTEGER := 0;
  v_message_ids_cleared INTEGER := 0;
  v_reactions_moved INTEGER := 0;
  v_notes_moved INTEGER := 0;
  v_tags_moved INTEGER := 0;
  v_tags_dropped INTEGER := 0;
  v_custom_moved INTEGER := 0;
  v_custom_dropped INTEGER := 0;
  v_deals_moved INTEGER := 0;
  v_recipients_moved INTEGER := 0;
  v_auto_logs_moved INTEGER := 0;
  v_auto_pending_moved INTEGER := 0;
  v_auto_pending_superseded INTEGER := 0;
  v_row_count INTEGER := 0;
  v_flow_runs_moved INTEGER := 0;
  v_flow_runs_detached INTEGER := 0;
  v_notifications_moved INTEGER := 0;
  v_ai_logs_moved INTEGER := 0;
  v_identities_moved INTEGER := 0;
  v_reply_links JSONB := '[]'::jsonb;
  v_keep_awaiting UUID;
  v_survivor_name_real BOOLEAN;
  v_loser_name_real BOOLEAN;
  v_new_name TEXT;
  v_new_phone TEXT;
BEGIN
  IF p_account_id IS NULL OR p_survivor_id IS NULL OR p_loser_id IS NULL THEN
    RAISE EXCEPTION 'account_id, survivor_id and loser_id are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_survivor_id = p_loser_id THEN
    RAISE EXCEPTION 'survivor and loser must be different contacts'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Lock both contacts in a deterministic order to avoid deadlocks.
  PERFORM 1 FROM public.contacts
   WHERE account_id = p_account_id AND id IN (p_survivor_id, p_loser_id)
   ORDER BY id
   FOR UPDATE;

  SELECT * INTO v_survivor FROM public.contacts
   WHERE id = p_survivor_id AND account_id = p_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'survivor contact % not found in account', p_survivor_id
      USING ERRCODE = 'no_data_found';
  END IF;
  SELECT * INTO v_loser FROM public.contacts
   WHERE id = p_loser_id AND account_id = p_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'loser contact % not found in account', p_loser_id
      USING ERRCODE = 'no_data_found';
  END IF;

  -- ---- conversations -----------------------------------------------
  SELECT * INTO v_surv_conv FROM public.conversations
   WHERE account_id = p_account_id AND contact_id = p_survivor_id
   FOR UPDATE;
  SELECT * INTO v_loser_conv FROM public.conversations
   WHERE account_id = p_account_id AND contact_id = p_loser_id
   FOR UPDATE;

  IF v_surv_conv.id IS NOT NULL AND v_loser_conv.id IS NOT NULL THEN
    IF (COALESCE(v_surv_conv.created_at, 'epoch'::timestamptz), v_surv_conv.id)
       <= (COALESCE(v_loser_conv.created_at, 'epoch'::timestamptz), v_loser_conv.id) THEN
      v_conv_survivor := v_surv_conv.id;
      v_conv_loser := v_loser_conv.id;
    ELSE
      v_conv_survivor := v_loser_conv.id;
      v_conv_loser := v_surv_conv.id;
    END IF;
    v_conv_merged := TRUE;

    -- Duplicate provider message ids cannot coexist under the unique
    -- (conversation_id, message_id) index. Keep the survivor's row keyed
    -- and detach the duplicate's message_id so both history rows remain.
    UPDATE public.messages m
       SET message_id = NULL
     WHERE m.conversation_id = v_conv_loser
       AND m.message_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM public.messages s
          WHERE s.conversation_id = v_conv_survivor
            AND s.message_id = m.message_id
       );
    GET DIAGNOSTICS v_message_ids_cleared = ROW_COUNT;

    -- Reply links may point at a message still in the loser conversation;
    -- clear, move every message, then restore (all are in the survivor now).
    SELECT COALESCE(
             jsonb_agg(
               jsonb_build_object('id', id, 'reply_to', reply_to_message_id)
             ),
             '[]'::jsonb
           )
      INTO v_reply_links
      FROM public.messages
     WHERE conversation_id = v_conv_loser
       AND reply_to_message_id IS NOT NULL;
    UPDATE public.messages
       SET reply_to_message_id = NULL
     WHERE conversation_id = v_conv_loser
       AND reply_to_message_id IS NOT NULL;
    UPDATE public.messages
       SET conversation_id = v_conv_survivor
     WHERE conversation_id = v_conv_loser;
    GET DIAGNOSTICS v_messages_moved = ROW_COUNT;
    UPDATE public.messages m
       SET reply_to_message_id = (link->>'reply_to')::uuid
      FROM jsonb_array_elements(v_reply_links) AS link
     WHERE m.id = (link->>'id')::uuid;

    UPDATE public.message_reactions
       SET conversation_id = v_conv_survivor
     WHERE conversation_id = v_conv_loser;
    GET DIAGNOSTICS v_reactions_moved = ROW_COUNT;

    UPDATE public.deals
       SET conversation_id = v_conv_survivor
     WHERE conversation_id = v_conv_loser;
    UPDATE public.flow_runs
       SET conversation_id = v_conv_survivor
     WHERE conversation_id = v_conv_loser;
    UPDATE public.notifications
       SET conversation_id = v_conv_survivor
     WHERE conversation_id = v_conv_loser;
    UPDATE public.ai_usage_log
       SET conversation_id = v_conv_survivor
     WHERE conversation_id = v_conv_loser;
    GET DIAGNOSTICS v_ai_logs_moved = ROW_COUNT;

    -- Roll up conversation state onto the kept conversation.
    UPDATE public.conversations
       SET unread_count = COALESCE(unread_count, 0)
             + COALESCE((SELECT unread_count FROM public.conversations WHERE id = v_conv_loser), 0),
           first_inbound_at = LEAST(
             first_inbound_at,
             (SELECT first_inbound_at FROM public.conversations WHERE id = v_conv_loser)
           ),
           last_inbound_at = GREATEST(
             last_inbound_at,
             (SELECT last_inbound_at FROM public.conversations WHERE id = v_conv_loser)
           ),
           last_reply_at = GREATEST(
             last_reply_at,
             (SELECT last_reply_at FROM public.conversations WHERE id = v_conv_loser)
           ),
           status = CASE
             WHEN status = 'open'
               OR (SELECT status FROM public.conversations WHERE id = v_conv_loser) = 'open'
               THEN 'open'
             WHEN status = 'pending'
               OR (SELECT status FROM public.conversations WHERE id = v_conv_loser) = 'pending'
               THEN 'pending'
             ELSE 'closed'
           END,
           assigned_agent_id = COALESCE(
             assigned_agent_id,
             (SELECT assigned_agent_id FROM public.conversations WHERE id = v_conv_loser)
           ),
           ai_autoreply_disabled = COALESCE(ai_autoreply_disabled, false)
             OR COALESCE((SELECT ai_autoreply_disabled FROM public.conversations WHERE id = v_conv_loser), false),
           ai_reply_count = COALESCE(ai_reply_count, 0)
             + COALESCE((SELECT ai_reply_count FROM public.conversations WHERE id = v_conv_loser), 0),
           ai_handoff_summary = COALESCE(
             ai_handoff_summary,
             (SELECT ai_handoff_summary FROM public.conversations WHERE id = v_conv_loser)
           ),
           updated_at = NOW()
     WHERE id = v_conv_survivor;

    UPDATE public.conversations c
       SET last_message_text = lm.content_text,
           last_message_at = lm.created_at
      FROM (
        SELECT content_text, created_at
          FROM public.messages
         WHERE conversation_id = v_conv_survivor
         ORDER BY created_at DESC NULLS LAST, id DESC
         LIMIT 1
      ) lm
     WHERE c.id = v_conv_survivor;

    DELETE FROM public.conversations WHERE id = v_conv_loser;
  ELSIF v_loser_conv.id IS NOT NULL THEN
    v_conv_survivor := v_loser_conv.id;
  ELSIF v_surv_conv.id IS NOT NULL THEN
    v_conv_survivor := v_surv_conv.id;
  END IF;

  IF v_conv_survivor IS NOT NULL THEN
    UPDATE public.conversations
       SET contact_id = p_survivor_id,
           updated_at = NOW()
     WHERE id = v_conv_survivor
       AND contact_id <> p_survivor_id;
  END IF;

  -- ---- contact-scoped children --------------------------------------
  UPDATE public.contact_notes
     SET contact_id = p_survivor_id
   WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_notes_moved = ROW_COUNT;

  UPDATE public.deals
     SET contact_id = p_survivor_id
   WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_deals_moved = ROW_COUNT;

  UPDATE public.broadcast_recipients
     SET contact_id = p_survivor_id
   WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_recipients_moved = ROW_COUNT;

  UPDATE public.automation_logs
     SET contact_id = p_survivor_id
   WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_auto_logs_moved = ROW_COUNT;

  -- One awaiting_reply wait per (account, contact): keep the newest and
  -- supersede the rest (same convention as migration 083).
  SELECT id INTO v_keep_awaiting
    FROM public.automation_pending_executions
   WHERE account_id = p_account_id
     AND contact_id IN (p_survivor_id, p_loser_id)
     AND status = 'awaiting_reply'
   ORDER BY created_at DESC, id DESC
   LIMIT 1;
  IF v_keep_awaiting IS NOT NULL THEN
    UPDATE public.automation_logs l
       SET error_message = 'superseded by a merge of duplicate contacts'
      FROM public.automation_pending_executions p
     WHERE p.log_id = l.id
       AND p.account_id = p_account_id
       AND p.contact_id IN (p_survivor_id, p_loser_id)
       AND p.status = 'awaiting_reply'
       AND p.id <> v_keep_awaiting;
    UPDATE public.automation_pending_executions
       SET status = 'superseded'
     WHERE account_id = p_account_id
       AND contact_id IN (p_survivor_id, p_loser_id)
       AND status = 'awaiting_reply'
       AND id <> v_keep_awaiting;
    GET DIAGNOSTICS v_row_count = ROW_COUNT;
    v_auto_pending_superseded := v_auto_pending_superseded + v_row_count;
  END IF;

  -- One pending wait per (automation, contact, parked step): the
  -- survivor's pending row wins, conflicting loser rows are superseded.
  UPDATE public.automation_logs l
     SET error_message = 'superseded by a merge of duplicate contacts'
    FROM public.automation_pending_executions p
   WHERE p.log_id = l.id
     AND p.account_id = p_account_id
     AND p.contact_id = p_loser_id
     AND p.status = 'pending'
     AND p.parked_step_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.automation_pending_executions s
        WHERE s.account_id = p_account_id
          AND s.contact_id = p_survivor_id
          AND s.status = 'pending'
          AND s.automation_id = p.automation_id
          AND s.parked_step_id = p.parked_step_id
     );
  UPDATE public.automation_pending_executions p
     SET status = 'superseded'
   WHERE p.account_id = p_account_id
     AND p.contact_id = p_loser_id
     AND p.status = 'pending'
     AND p.parked_step_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.automation_pending_executions s
        WHERE s.account_id = p_account_id
          AND s.contact_id = p_survivor_id
          AND s.status = 'pending'
          AND s.automation_id = p.automation_id
          AND s.parked_step_id = p.parked_step_id
     );
  GET DIAGNOSTICS v_row_count = ROW_COUNT;
  v_auto_pending_superseded := v_auto_pending_superseded + v_row_count;

  UPDATE public.automation_pending_executions
     SET contact_id = p_survivor_id
   WHERE account_id = p_account_id
     AND contact_id = p_loser_id;
  GET DIAGNOSTICS v_auto_pending_moved = ROW_COUNT;

  -- One active flow run per (account, contact). A conflicting active
  -- loser run is detached (contact_id NULL) so its history survives.
  UPDATE public.flow_runs
     SET contact_id = NULL
   WHERE account_id = p_account_id
     AND contact_id = p_loser_id
     AND status = 'active'
     AND EXISTS (
       SELECT 1 FROM public.flow_runs s
        WHERE s.account_id = p_account_id
          AND s.contact_id = p_survivor_id
          AND s.status = 'active'
     );
  GET DIAGNOSTICS v_flow_runs_detached = ROW_COUNT;

  UPDATE public.flow_runs
     SET contact_id = p_survivor_id
   WHERE account_id = p_account_id
     AND contact_id = p_loser_id;
  GET DIAGNOSTICS v_flow_runs_moved = ROW_COUNT;

  UPDATE public.notifications
     SET contact_id = p_survivor_id
   WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_row_count = ROW_COUNT;
  v_notifications_moved := v_notifications_moved + v_row_count;

  -- ---- conflict-guarded joins ---------------------------------------
  UPDATE public.contact_tags ct
     SET contact_id = p_survivor_id
   WHERE ct.contact_id = p_loser_id
     AND NOT EXISTS (
       SELECT 1 FROM public.contact_tags s
        WHERE s.contact_id = p_survivor_id AND s.tag_id = ct.tag_id
     );
  GET DIAGNOSTICS v_tags_moved = ROW_COUNT;
  DELETE FROM public.contact_tags WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_tags_dropped = ROW_COUNT;

  UPDATE public.contact_custom_values cv
     SET contact_id = p_survivor_id
   WHERE cv.contact_id = p_loser_id
     AND NOT EXISTS (
       SELECT 1 FROM public.contact_custom_values s
        WHERE s.contact_id = p_survivor_id
          AND s.custom_field_id = cv.custom_field_id
     );
  GET DIAGNOSTICS v_custom_moved = ROW_COUNT;
  UPDATE public.contact_custom_values s
     SET value = lv.value
    FROM public.contact_custom_values lv
   WHERE s.contact_id = p_survivor_id
     AND lv.contact_id = p_loser_id
     AND lv.custom_field_id = s.custom_field_id
     AND (s.value IS NULL OR btrim(s.value) = '')
     AND lv.value IS NOT NULL AND btrim(lv.value) <> '';
  DELETE FROM public.contact_custom_values WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_custom_dropped = ROW_COUNT;

  -- ---- identity aliases ---------------------------------------------
  UPDATE public.contact_identities
     SET contact_id = p_survivor_id
   WHERE contact_id = p_loser_id;
  GET DIAGNOSTICS v_identities_moved = ROW_COUNT;

  INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
  SELECT p_account_id, p_survivor_id, x.kind, x.value
    FROM (
      SELECT 'phone' AS kind, public.canonical_contact_identity('phone', v_loser.phone) AS value
      UNION ALL
      SELECT 'jid', public.canonical_contact_identity('jid', v_loser.wa_jid)
      UNION ALL
      SELECT 'lid', public.canonical_contact_identity('lid', v_loser.wa_jid)
      UNION ALL
      SELECT 'lid', public.canonical_contact_identity('lid', v_loser.wa_lid)
    ) x
   WHERE x.value IS NOT NULL
  ON CONFLICT (account_id, kind, value) DO NOTHING;

  -- ---- merge profile fields and remove the loser --------------------
  v_survivor_name_real := NOT public.is_placeholder_contact_name(
    v_survivor.name, v_survivor.phone, v_survivor.wa_username,
    v_survivor.wa_jid, v_survivor.wa_lid
  );
  v_loser_name_real := NOT public.is_placeholder_contact_name(
    v_loser.name, v_loser.phone, v_loser.wa_username,
    v_loser.wa_jid, v_loser.wa_lid
  );
  v_new_name := CASE
    WHEN NOT v_survivor_name_real AND v_loser_name_real THEN v_loser.name
    ELSE v_survivor.name
  END;
  v_new_phone := CASE
    WHEN btrim(COALESCE(v_survivor.phone, '')) = ''
         AND btrim(COALESCE(v_loser.phone, '')) <> ''
      THEN v_loser.phone
    ELSE v_survivor.phone
  END;

  -- Delete first so the unique identity-column indexes are free for the
  -- fields the survivor is about to inherit (all children were moved).
  DELETE FROM public.contacts
   WHERE id = p_loser_id AND account_id = p_account_id;

  UPDATE public.contacts
     SET phone = v_new_phone,
         name = v_new_name,
         email = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.email, '')), ''),
           v_loser.email,
           v_survivor.email
         ),
         company = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.company, '')), ''),
           v_loser.company,
           v_survivor.company
         ),
         avatar_url = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.avatar_url, '')), ''),
           v_loser.avatar_url,
           v_survivor.avatar_url
         ),
         wa_username = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.wa_username, '')), ''),
           v_loser.wa_username
         ),
         wa_jid = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.wa_jid, '')), ''),
           v_loser.wa_jid
         ),
         wa_lid = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.wa_lid, '')), ''),
           v_loser.wa_lid
         ),
         referral_source = COALESCE(v_survivor.referral_source, v_loser.referral_source),
         referral_received_at = COALESCE(v_survivor.referral_received_at, v_loser.referral_received_at),
         created_at = LEAST(v_survivor.created_at, v_loser.created_at),
         updated_at = NOW()
   WHERE id = p_survivor_id AND account_id = p_account_id;

  RETURN jsonb_build_object(
    'merged', TRUE,
    'account_id', p_account_id,
    'survivor_id', p_survivor_id,
    'loser_id', p_loser_id,
    'conversations_merged', CASE WHEN v_conv_merged THEN 1 ELSE 0 END,
    'messages_moved', v_messages_moved,
    'message_ids_cleared', v_message_ids_cleared,
    'reactions_moved', v_reactions_moved,
    'notes_moved', v_notes_moved,
    'tags_moved', v_tags_moved,
    'tags_dropped', v_tags_dropped,
    'custom_values_moved', v_custom_moved,
    'custom_values_dropped', v_custom_dropped,
    'deals_moved', v_deals_moved,
    'broadcast_recipients_moved', v_recipients_moved,
    'automation_logs_moved', v_auto_logs_moved,
    'automation_pending_moved', v_auto_pending_moved,
    'automation_pending_superseded', v_auto_pending_superseded,
    'flow_runs_moved', v_flow_runs_moved,
    'flow_runs_detached', v_flow_runs_detached,
    'notifications_moved', v_notifications_moved,
    'ai_usage_logs_moved', v_ai_logs_moved,
    'identities_moved', v_identities_moved
  );
END;
$$;

ALTER FUNCTION public.merge_contacts(UUID, UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.merge_contacts(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_contacts(UUID, UUID, UUID) TO service_role;

-- ------------------------------------------------------------
-- 5. filter_contacts_by_tags: stop searching wa_user_id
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
        OR c.wa_jid ILIKE '%' || p_search || '%'
        OR c.wa_lid ILIKE '%' || p_search || '%'
        OR EXISTS (
          SELECT 1 FROM contact_identities ci
          WHERE ci.contact_id = c.id
            AND ci.account_id = c.account_id
            AND ci.value ILIKE '%' || p_search || '%'
        )
      )
      AND (
        p_phone_pattern IS NULL
        OR c.phone_normalized LIKE p_phone_pattern
        OR EXISTS (
          SELECT 1 FROM contact_identities ci
          WHERE ci.contact_id = c.id
            AND ci.account_id = c.account_id
            AND ci.kind = 'phone'
            AND ci.value LIKE p_phone_pattern
        )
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
REVOKE ALL ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.filter_contacts_by_tags(UUID[], TEXT, INT, INT, TEXT) TO authenticated;

-- ------------------------------------------------------------
-- 6. Drop the bsuid alias kind
-- ------------------------------------------------------------
DELETE FROM public.contact_identities WHERE kind = 'bsuid';

ALTER TABLE public.contact_identities
  DROP CONSTRAINT IF EXISTS contact_identities_kind_check;
ALTER TABLE public.contact_identities
  ADD CONSTRAINT contact_identities_kind_check
  CHECK (kind IN ('jid', 'lid', 'phone'));

-- ------------------------------------------------------------
-- 7. Drop the obsolete contact columns + index
-- ------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_contacts_account_wa_user_id;
ALTER TABLE public.contacts
  DROP COLUMN IF EXISTS wa_user_id,
  DROP COLUMN IF EXISTS wa_parent_user_id;

COMMENT ON COLUMN public.contacts.wa_username IS
  'WhatsApp username, without the leading @. Display and search only — usernames are user-changeable and must never be used as an identity key.';
