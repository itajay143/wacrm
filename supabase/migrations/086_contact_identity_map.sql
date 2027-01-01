-- ============================================================
-- 086_contact_identity_map
--
-- Complete contact identity mapping for WhatsApp Web (Baileys) +
-- legacy Cloud API contacts.
--
-- A WhatsApp user can appear under several identifiers:
--
--   * a business-scoped user ID (BSUID, legacy Meta `wa_user_id`),
--   * a phone number (E.164 digits, `contacts.phone`),
--   * a phone-number JID (`<digits>@s.whatsapp.net`, `wa_jid`),
--   * a privacy LID (`<digits>@lid`, `wa_lid`).
--
-- Before this migration each identifier lived in its own column with its
-- own partial unique index, and resolution tried them one by one. A
-- legacy Meta contact with a phone number and a Baileys LID-only contact
-- for the same person therefore forked into two contacts (GAP-57), and
-- merged contacts lost secondary identifiers.
--
-- This migration adds:
--
--   1. `contact_identities` — account-scoped alias table
--      (account_id, contact_id, kind in ('jid','lid','bsuid','phone'),
--      value) with UNIQUE (account_id, kind, value), kept in sync with
--      the contact columns by a trigger and used by every identity
--      lookup. It can hold secondary identifiers learned from inbound
--      deliveries or preserved from a merged duplicate.
--   2. `contact_lid_mappings` — persisted LID ↔ PN mappings learned from
--      Baileys `lid-mapping.update` (worker) or derived from a contact
--      row that already carries both identifiers. Account-scoped,
--      service-role only.
--   3. `merge_contacts(account_id, survivor_id, loser_id)` — a
--      transactional, account-scoped SECURITY DEFINER RPC that
--      re-points conversations (merging two conversations and their
--      messages/reactions), messages, notes, tags, custom values, deals,
--      broadcast recipients, automation logs/pending runs, flow runs,
--      notifications, AI usage logs and identity aliases to the
--      survivor, resolves every contact-scoped unique constraint without
--      dropping history, merges missing profile fields, and deletes the
--      loser. No data loss.
--   4. A one-time backfill: aliases from existing contacts, LID↔PN
--      mappings from contacts that already carry both, and safe merges
--      of existing duplicates that share a phone number across
--      `phone` / `wa_jid` (or a LID across `wa_jid` / `wa_lid`).
--      Raw JID/LID placeholder names are cleared so they are never shown
--      as contact names.
--
-- Idempotent. Additive + safe re-run.
-- ============================================================

-- ------------------------------------------------------------
-- Canonical identity helpers (mirror src/lib/contacts/identity.ts)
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
    WHEN 'bsuid' THEN CASE
      WHEN btrim(COALESCE(p_value, '')) ~ '^[A-Za-z]{2}\.(ENT\.)?[A-Za-z0-9]{4,}$'
        THEN btrim(p_value)
      ELSE NULL
    END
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

CREATE OR REPLACE FUNCTION public.is_placeholder_contact_name(
  p_name TEXT,
  p_phone TEXT,
  p_wa_username TEXT,
  p_wa_user_id TEXT,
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
      OR p_name = p_wa_user_id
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

-- ------------------------------------------------------------
-- contact_identities: account-scoped canonical identity aliases
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.contact_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL,
  contact_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('jid', 'lid', 'bsuid', 'phone')),
  value TEXT NOT NULL CHECK (btrim(value) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT contact_identities_account_kind_value_key
    UNIQUE (account_id, kind, value),
  CONSTRAINT contact_identities_contact_account_fkey
    FOREIGN KEY (contact_id, account_id)
    REFERENCES public.contacts(id, account_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_contact_identities_account_contact
  ON public.contact_identities (account_id, contact_id);

ALTER TABLE public.contact_identities ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS contact_identities_select ON public.contact_identities;
DROP POLICY IF EXISTS contact_identities_insert ON public.contact_identities;
DROP POLICY IF EXISTS contact_identities_update ON public.contact_identities;
DROP POLICY IF EXISTS contact_identities_delete ON public.contact_identities;

CREATE POLICY contact_identities_select ON public.contact_identities
  FOR SELECT USING (public.is_account_member(account_id));
CREATE POLICY contact_identities_insert ON public.contact_identities
  FOR INSERT WITH CHECK (public.is_account_member(account_id, 'agent'::account_role_enum));
CREATE POLICY contact_identities_update ON public.contact_identities
  FOR UPDATE USING (public.is_account_member(account_id, 'agent'::account_role_enum))
  WITH CHECK (public.is_account_member(account_id, 'agent'::account_role_enum));
CREATE POLICY contact_identities_delete ON public.contact_identities
  FOR DELETE USING (public.is_account_member(account_id, 'agent'::account_role_enum));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_identities TO authenticated;
GRANT ALL ON public.contact_identities TO service_role;

-- ------------------------------------------------------------
-- contact_lid_mappings: persisted LID ↔ PN mappings per account
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.contact_lid_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  lid TEXT NOT NULL CHECK (lid ~ '^[0-9]+@(lid|hosted\.lid)$'),
  pn TEXT NOT NULL CHECK (pn ~ '^[0-9]+@(s\.whatsapp\.net|hosted)$'),
  phone TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT contact_lid_mappings_account_lid_key UNIQUE (account_id, lid),
  CONSTRAINT contact_lid_mappings_account_pn_key UNIQUE (account_id, pn)
);

ALTER TABLE public.contact_lid_mappings ENABLE ROW LEVEL SECURITY;

-- Service-role only: worker + server routes read/write these mappings.
REVOKE ALL ON TABLE public.contact_lid_mappings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_lid_mappings TO service_role;

DROP TRIGGER IF EXISTS set_updated_at ON public.contact_lid_mappings;
CREATE TRIGGER set_updated_at
  BEFORE UPDATE ON public.contact_lid_mappings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ------------------------------------------------------------
-- Keep contact_identities + contact_lid_mappings in sync with the
-- contacts columns on every write path (inbound, outbound, manual form,
-- import, API, worker backfill, merge).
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
    IF OLD.wa_user_id IS DISTINCT FROM NEW.wa_user_id THEN
      v_old := public.canonical_contact_identity('bsuid', OLD.wa_user_id);
      IF v_old IS NOT NULL THEN
        DELETE FROM public.contact_identities
         WHERE account_id = NEW.account_id AND contact_id = NEW.id
           AND kind = 'bsuid' AND value = v_old;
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

  v_value := public.canonical_contact_identity('bsuid', NEW.wa_user_id);
  IF v_value IS NOT NULL THEN
    INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
    VALUES (NEW.account_id, NEW.id, 'bsuid', v_value)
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
  AFTER INSERT OR UPDATE OF phone, wa_jid, wa_lid, wa_user_id ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.sync_contact_identity_rows();

-- ------------------------------------------------------------
-- record_contact_lid_mapping: atomic LID ↔ PN mapping upsert
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_contact_lid_mapping(
  p_account_id UUID,
  p_lid TEXT,
  p_pn TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lid TEXT;
  v_pn TEXT;
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'account_id is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_lid := public.canonical_contact_identity('lid', p_lid);
  v_pn := public.canonical_contact_identity('jid', p_pn);
  IF v_lid IS NULL OR v_pn IS NULL THEN
    RAISE EXCEPTION 'invalid lid/pn mapping' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Replace stale contradictory pairings so the unique indexes hold.
  DELETE FROM public.contact_lid_mappings
   WHERE account_id = p_account_id AND pn = v_pn AND lid <> v_lid;
  DELETE FROM public.contact_lid_mappings
   WHERE account_id = p_account_id AND lid = v_lid AND pn <> v_pn;

  INSERT INTO public.contact_lid_mappings (account_id, lid, pn, phone)
  VALUES (p_account_id, v_lid, v_pn, split_part(v_pn, '@', 1))
  ON CONFLICT (account_id, lid) DO UPDATE
    SET pn = EXCLUDED.pn,
        phone = EXCLUDED.phone,
        updated_at = NOW();
END;
$$;

-- ------------------------------------------------------------
-- merge_contacts: transactional duplicate-contact merge (no data loss)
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
      SELECT 'bsuid', public.canonical_contact_identity('bsuid', v_loser.wa_user_id)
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
    v_survivor.wa_user_id, v_survivor.wa_jid, v_survivor.wa_lid
  );
  v_loser_name_real := NOT public.is_placeholder_contact_name(
    v_loser.name, v_loser.phone, v_loser.wa_username,
    v_loser.wa_user_id, v_loser.wa_jid, v_loser.wa_lid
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
         wa_user_id = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.wa_user_id, '')), ''),
           v_loser.wa_user_id
         ),
         wa_parent_user_id = COALESCE(
           NULLIF(btrim(COALESCE(v_survivor.wa_parent_user_id, '')), ''),
           v_loser.wa_parent_user_id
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

-- Keep the legacy phone-dedupe helper working through the new merge so
-- it also re-points identity aliases and conversation children.
CREATE OR REPLACE FUNCTION public.merge_duplicate_contacts()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_group RECORD;
  v_loser UUID;
  v_merged INTEGER := 0;
BEGIN
  FOR v_group IN
    SELECT account_id,
           array_agg(id ORDER BY created_at ASC NULLS LAST, id ASC) AS ids
      FROM public.contacts
     WHERE phone_normalized <> ''
     GROUP BY account_id, phone_normalized
    HAVING count(*) > 1
  LOOP
    FOR i IN 2..array_length(v_group.ids, 1) LOOP
      v_loser := v_group.ids[i];
      PERFORM public.merge_contacts(v_group.account_id, v_group.ids[1], v_loser);
      v_merged := v_merged + 1;
    END LOOP;
  END LOOP;
  RETURN v_merged;
END;
$$;

ALTER FUNCTION public.merge_duplicate_contacts() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.merge_duplicate_contacts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_contacts() TO service_role;

-- Internal helper functions: owner + grants.
ALTER FUNCTION public.canonical_contact_identity(TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.canonical_contact_identity(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
ALTER FUNCTION public.is_placeholder_contact_name(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_placeholder_contact_name(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
ALTER FUNCTION public.record_contact_lid_mapping(UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_contact_lid_mapping(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_contact_lid_mapping(UUID, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------
-- Tag-filtered contact search also matches alias values preserved from
-- merged duplicates (the primary columns are already searched).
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
-- Backfill + safe one-time duplicate reconciliation
-- ------------------------------------------------------------

-- 1) Merge existing duplicates that share a phone number across
--    `contacts.phone` and `contacts.wa_jid`, or share a LID across
--    `wa_jid` / `wa_lid`. These are exact, reliable identity matches.
DO $$
DECLARE
  v_pair RECORD;
  v_merged INTEGER := 0;
BEGIN
  LOOP
    SELECT a.account_id,
           CASE
             WHEN (COALESCE(a.created_at, 'epoch'::timestamptz), a.id)
                  <= (COALESCE(b.created_at, 'epoch'::timestamptz), b.id)
               THEN a.id ELSE b.id
           END AS survivor_id,
           CASE
             WHEN (COALESCE(a.created_at, 'epoch'::timestamptz), a.id)
                  <= (COALESCE(b.created_at, 'epoch'::timestamptz), b.id)
               THEN b.id ELSE a.id
           END AS loser_id
      INTO v_pair
      FROM public.contacts a
      JOIN public.contacts b
        ON b.account_id = a.account_id
       AND b.id <> a.id
     WHERE (
       a.phone_normalized <> ''
       AND public.canonical_contact_identity('jid', b.wa_jid)
           = a.phone_normalized || '@s.whatsapp.net'
     )
     OR (
       public.canonical_contact_identity('lid', a.wa_lid) IS NOT NULL
       AND public.canonical_contact_identity('lid', b.wa_jid)
           = public.canonical_contact_identity('lid', a.wa_lid)
     )
     ORDER BY a.account_id, a.id, b.id
     LIMIT 1;
    EXIT WHEN NOT FOUND;
    PERFORM public.merge_contacts(v_pair.account_id, v_pair.survivor_id, v_pair.loser_id);
    v_merged := v_merged + 1;
  END LOOP;
  IF v_merged > 0 THEN
    RAISE NOTICE '086_contact_identity_map: merged % cross-column duplicate contact(s)', v_merged;
  END IF;
END;
$$;

-- 2) Backfill contact_identities from every existing contact column.
INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
SELECT c.account_id, c.id, 'phone',
       public.canonical_contact_identity('phone', c.phone)
  FROM public.contacts c
 WHERE public.canonical_contact_identity('phone', c.phone) IS NOT NULL
 ORDER BY c.created_at ASC NULLS LAST, c.id ASC
ON CONFLICT (account_id, kind, value) DO NOTHING;

INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
SELECT c.account_id, c.id, 'bsuid',
       public.canonical_contact_identity('bsuid', c.wa_user_id)
  FROM public.contacts c
 WHERE public.canonical_contact_identity('bsuid', c.wa_user_id) IS NOT NULL
 ORDER BY c.created_at ASC NULLS LAST, c.id ASC
ON CONFLICT (account_id, kind, value) DO NOTHING;

INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
SELECT c.account_id, c.id, 'jid',
       public.canonical_contact_identity('jid', c.wa_jid)
  FROM public.contacts c
 WHERE public.canonical_contact_identity('jid', c.wa_jid) IS NOT NULL
 ORDER BY c.created_at ASC NULLS LAST, c.id ASC
ON CONFLICT (account_id, kind, value) DO NOTHING;

INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
SELECT c.account_id, c.id, 'lid',
       public.canonical_contact_identity('lid', c.wa_jid)
  FROM public.contacts c
 WHERE public.canonical_contact_identity('lid', c.wa_jid) IS NOT NULL
 ORDER BY c.created_at ASC NULLS LAST, c.id ASC
ON CONFLICT (account_id, kind, value) DO NOTHING;

INSERT INTO public.contact_identities (account_id, contact_id, kind, value)
SELECT c.account_id, c.id, 'lid',
       public.canonical_contact_identity('lid', c.wa_lid)
  FROM public.contacts c
 WHERE public.canonical_contact_identity('lid', c.wa_lid) IS NOT NULL
 ORDER BY c.created_at ASC NULLS LAST, c.id ASC
ON CONFLICT (account_id, kind, value) DO NOTHING;

-- 3) Backfill LID ↔ PN mappings from contacts that already carry both a
--    LID and a phone-number address (wa_jid or a valid phone number).
INSERT INTO public.contact_lid_mappings (account_id, lid, pn, phone)
SELECT m.account_id, m.lid, m.pn, split_part(m.pn, '@', 1)
  FROM (
    SELECT c.account_id,
           c.id,
           c.created_at,
           public.canonical_contact_identity('lid', c.wa_lid) AS lid,
           COALESCE(
             public.canonical_contact_identity('jid', c.wa_jid),
             CASE
               WHEN public.canonical_contact_identity('phone', c.phone) ~ '^[1-9][0-9]{7,14}$'
                 THEN public.canonical_contact_identity('phone', c.phone) || '@s.whatsapp.net'
               ELSE NULL
             END
           ) AS pn
      FROM public.contacts c
     WHERE c.wa_lid IS NOT NULL
  ) m
 WHERE m.lid IS NOT NULL AND m.pn IS NOT NULL
 ORDER BY m.created_at ASC NULLS LAST, m.id ASC
ON CONFLICT DO NOTHING;

-- 4) Clear raw JID/LID placeholder names so they are never rendered as
--    contact names (display falls back to the real handle chain).
UPDATE public.contacts
   SET name = NULL
 WHERE name IS NOT NULL
   AND (
     name ~* '@(lid|s\.whatsapp\.net|c\.us|g\.us|broadcast|newsletter)(:\d+)?$'
     OR name = wa_lid
     OR name = wa_jid
   );

-- ------------------------------------------------------------
-- Account-membership guard: redeem_invitation deletes the caller's
-- personal account when it has no domain data, so the new account-scoped
-- identity tables must be checked too (keeps the invariant tested by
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
