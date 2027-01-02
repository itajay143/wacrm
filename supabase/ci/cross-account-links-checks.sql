BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000051', 'links-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000052', 'links-b@ci.test');

SELECT set_config('ci.account_a', (SELECT account_id::TEXT FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000051'), true),
       set_config('ci.account_b', (SELECT account_id::TEXT FROM public.profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000052'), true);

INSERT INTO public.contacts (id, user_id, account_id, phone) VALUES
  ('c1000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, '+100000000001'),
  ('c1000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, '+100000000002');

INSERT INTO public.tags (id, user_id, account_id, name) VALUES
  ('a2000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'TagA'),
  ('a2000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, 'TagB');

INSERT INTO public.custom_fields (id, user_id, account_id, field_name) VALUES
  ('f1000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'FieldA'),
  ('f1000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, 'FieldB');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE contype = 'f'
      AND confrelid = 'public.contacts'::regclass
    GROUP BY conrelid
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'two links from one table to contacts make every API request that joins them fail';
  END IF;
END
$$;

INSERT INTO public.conversations (id, user_id, account_id, contact_id) VALUES
  ('c0000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'c1000000-0000-4000-8000-0000000000a1'),
  ('c0000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, 'c1000000-0000-4000-8000-0000000000b1');

INSERT INTO public.messages (id, conversation_id, sender_type) VALUES
  ('a3000000-0000-4000-8000-0000000000a1', 'c0000000-0000-4000-8000-0000000000a1', 'agent'),
  ('a3000000-0000-4000-8000-0000000000b1', 'c0000000-0000-4000-8000-0000000000b1', 'agent');

INSERT INTO public.pipelines (id, user_id, account_id, name) VALUES
  ('d1000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'Sales');
INSERT INTO public.pipeline_stages (id, pipeline_id, name, position) VALUES
  ('e1000000-0000-4000-8000-0000000000a1', 'd1000000-0000-4000-8000-0000000000a1', 'New', 0);

DO $$
BEGIN
  BEGIN
    INSERT INTO public.conversations (user_id, account_id, contact_id)
    VALUES ('a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'c1000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a conversation was allowed to reference another account''s contact';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.deals (user_id, account_id, pipeline_id, stage_id, title, value, contact_id)
    VALUES ('a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID,
            'd1000000-0000-4000-8000-0000000000a1', 'e1000000-0000-4000-8000-0000000000a1', 'Deal', 1,
            'c1000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a deal was allowed to reference another account''s contact';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.contact_tags (contact_id, tag_id)
    VALUES ('c1000000-0000-4000-8000-0000000000a1', 'a2000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a contact was allowed a tag from another account';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.contact_custom_values (contact_id, custom_field_id, value)
    VALUES ('c1000000-0000-4000-8000-0000000000a1', 'f1000000-0000-4000-8000-0000000000b1', 'x');
    RAISE EXCEPTION 'a contact was allowed a custom field from another account';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.messages (conversation_id, sender_type, reply_to_message_id)
    VALUES ('c0000000-0000-4000-8000-0000000000a1', 'agent', 'a3000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a message was allowed to reply to another conversation''s message';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;
END
$$;

INSERT INTO public.contact_tags (contact_id, tag_id)
VALUES ('c1000000-0000-4000-8000-0000000000a1', 'a2000000-0000-4000-8000-0000000000a1');

INSERT INTO public.contact_custom_values (contact_id, custom_field_id, value)
VALUES ('c1000000-0000-4000-8000-0000000000a1', 'f1000000-0000-4000-8000-0000000000a1', 'ok');

INSERT INTO public.messages (conversation_id, sender_type, reply_to_message_id)
VALUES ('c0000000-0000-4000-8000-0000000000a1', 'agent', 'a3000000-0000-4000-8000-0000000000a1');

INSERT INTO public.deals (id, user_id, account_id, pipeline_id, stage_id, title, value, contact_id)
VALUES ('aa000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051',
        current_setting('ci.account_a')::UUID, 'd1000000-0000-4000-8000-0000000000a1',
        'e1000000-0000-4000-8000-0000000000a1', 'Deal', 1, 'c1000000-0000-4000-8000-0000000000a1');

DELETE FROM public.contacts WHERE id = 'c1000000-0000-4000-8000-0000000000a1';

DO $$
DECLARE
  v_contact UUID;
BEGIN
  SELECT contact_id INTO v_contact FROM public.deals WHERE id = 'aa000000-0000-4000-8000-0000000000a1';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'deleting a contact also deleted its deal instead of clearing the link';
  END IF;
  IF v_contact IS NOT NULL THEN
    RAISE EXCEPTION 'deleting a contact left the deal pointing at it (contact_id=%)', v_contact;
  END IF;
END
$$;

-- WhatsApp outbound queue links and kinds (migration 087).

INSERT INTO public.contacts (id, user_id, account_id, phone) VALUES
  ('c2000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, '+100000000011'),
  ('c2000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, '+100000000012');

INSERT INTO public.broadcasts (id, user_id, account_id, name, template_name) VALUES
  ('b2000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'Queue A1', 'promo'),
  ('b3000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'Queue A2', 'promo'),
  ('b2000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, 'Queue B1', 'promo');

INSERT INTO public.broadcast_recipients (id, broadcast_id, contact_id) VALUES
  ('b4000000-0000-4000-8000-0000000000a1', 'b2000000-0000-4000-8000-0000000000a1', 'c2000000-0000-4000-8000-0000000000a1'),
  ('b5000000-0000-4000-8000-0000000000a2', 'b3000000-0000-4000-8000-0000000000a1', 'c2000000-0000-4000-8000-0000000000a1'),
  ('b4000000-0000-4000-8000-0000000000b1', 'b2000000-0000-4000-8000-0000000000b1', 'c2000000-0000-4000-8000-0000000000b1');

DO $$
DECLARE
  v_queue_a UUID;
BEGIN
  BEGIN
    INSERT INTO public.whatsapp_outbound_queue (account_id, kind)
    VALUES (current_setting('ci.account_a')::UUID, 'media');
    RAISE EXCEPTION 'the queue accepted an unsupported media kind';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.whatsapp_outbound_queue (account_id, kind)
    VALUES (current_setting('ci.account_a')::UUID, 'interactive');
    RAISE EXCEPTION 'the queue accepted an unsupported interactive kind';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO public.whatsapp_outbound_queue (account_id, kind)
  VALUES (current_setting('ci.account_a')::UUID, 'text'),
         (current_setting('ci.account_a')::UUID, 'reaction');

  BEGIN
    INSERT INTO public.whatsapp_outbound_queue (account_id, kind, broadcast_id)
    VALUES (current_setting('ci.account_a')::UUID, 'template', 'b2000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a queue row was allowed to reference another account''s broadcast';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.whatsapp_outbound_queue (account_id, kind, recipient_id)
    VALUES (current_setting('ci.account_a')::UUID, 'template', 'b4000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a queue row was allowed to reference another account''s recipient';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.whatsapp_outbound_queue (account_id, kind, broadcast_id, recipient_id)
    VALUES (current_setting('ci.account_a')::UUID, 'template',
            'b2000000-0000-4000-8000-0000000000a1', 'b5000000-0000-4000-8000-0000000000a2');
    RAISE EXCEPTION 'a queue row was allowed to mix another broadcast''s recipient';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  INSERT INTO public.whatsapp_outbound_queue (account_id, kind, broadcast_id, recipient_id)
  VALUES (current_setting('ci.account_a')::UUID, 'template',
          'b2000000-0000-4000-8000-0000000000a1', 'b4000000-0000-4000-8000-0000000000a1')
  RETURNING id INTO v_queue_a;

  BEGIN
    UPDATE public.whatsapp_outbound_queue
    SET broadcast_id = 'b2000000-0000-4000-8000-0000000000b1', recipient_id = NULL
    WHERE id = v_queue_a;
    RAISE EXCEPTION 'a queue row was allowed to move to another account''s broadcast';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.whatsapp_outbound_queue
    SET recipient_id = 'b4000000-0000-4000-8000-0000000000b1'
    WHERE id = v_queue_a;
    RAISE EXCEPTION 'a queue row was allowed to move to another account''s recipient';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.whatsapp_outbound_queue
    SET account_id = current_setting('ci.account_b')::UUID
    WHERE id = v_queue_a;
    RAISE EXCEPTION 'a queue row was allowed to move to another account while linked';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;

  DELETE FROM public.broadcasts WHERE id = 'b2000000-0000-4000-8000-0000000000a1';

  IF NOT EXISTS (SELECT 1 FROM public.whatsapp_outbound_queue WHERE id = v_queue_a) THEN
    RAISE EXCEPTION 'deleting a broadcast deleted its queue row instead of clearing the link';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_outbound_queue
    WHERE id = v_queue_a AND (broadcast_id IS NOT NULL OR recipient_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'deleting a broadcast left its queue row pointing at it';
  END IF;
END
$$;

-- Broadcast messages in the inbox (migration 095): one row per recipient,
-- and links must stay inside one account and one broadcast.

INSERT INTO public.broadcasts (id, user_id, account_id, name, template_name) VALUES
  ('b6000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'Inbox A1', 'promo'),
  ('b6000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'Inbox A2', 'promo'),
  ('b6000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, 'Inbox B1', 'promo');

INSERT INTO public.conversations (id, user_id, account_id, contact_id) VALUES
  ('c9000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'c2000000-0000-4000-8000-0000000000a1'),
  ('c9000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, 'c2000000-0000-4000-8000-0000000000b1');

INSERT INTO public.broadcast_recipients (id, broadcast_id, contact_id) VALUES
  ('b7000000-0000-4000-8000-0000000000a1', 'b6000000-0000-4000-8000-0000000000a1', 'c2000000-0000-4000-8000-0000000000a1'),
  ('b7000000-0000-4000-8000-0000000000a2', 'b6000000-0000-4000-8000-0000000000a2', 'c2000000-0000-4000-8000-0000000000a1'),
  ('b7000000-0000-4000-8000-0000000000b1', 'b6000000-0000-4000-8000-0000000000b1', 'c2000000-0000-4000-8000-0000000000b1');

DO $$
DECLARE
  v_msg UUID;
  v_broadcast UUID;
BEGIN
  INSERT INTO public.messages (conversation_id, sender_type, broadcast_recipient_id)
  VALUES ('c9000000-0000-4000-8000-0000000000a1', 'agent', 'b7000000-0000-4000-8000-0000000000a1')
  RETURNING id, broadcast_id INTO v_msg, v_broadcast;

  IF v_broadcast IS DISTINCT FROM 'b6000000-0000-4000-8000-0000000000a1'::UUID THEN
    RAISE EXCEPTION 'a broadcast message did not get broadcast_id filled from its recipient';
  END IF;

  BEGIN
    INSERT INTO public.messages (conversation_id, sender_type, broadcast_recipient_id)
    VALUES ('c9000000-0000-4000-8000-0000000000a1', 'agent', 'b7000000-0000-4000-8000-0000000000a1');
    RAISE EXCEPTION 'a second message row was allowed for the same broadcast recipient';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.messages (conversation_id, sender_type, broadcast_recipient_id)
    VALUES ('c9000000-0000-4000-8000-0000000000a1', 'agent', 'b7000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a message was allowed to reference another account''s broadcast recipient';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.messages (conversation_id, sender_type, broadcast_id)
    VALUES ('c9000000-0000-4000-8000-0000000000a1', 'agent', 'b6000000-0000-4000-8000-0000000000b1');
    RAISE EXCEPTION 'a message was allowed to reference another account''s broadcast';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.messages (conversation_id, sender_type, broadcast_id, broadcast_recipient_id)
    VALUES ('c9000000-0000-4000-8000-0000000000a1', 'agent',
            'b6000000-0000-4000-8000-0000000000a1', 'b7000000-0000-4000-8000-0000000000a2');
    RAISE EXCEPTION 'a message was allowed to mix another broadcast''s recipient';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.messages
    SET broadcast_id = 'b6000000-0000-4000-8000-0000000000a2'
    WHERE id = v_msg;
    RAISE EXCEPTION 'a broadcast message was allowed to move to another broadcast';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO public.messages (conversation_id, sender_type, broadcast_id, broadcast_recipient_id)
  VALUES ('c9000000-0000-4000-8000-0000000000a1', 'agent',
          'b6000000-0000-4000-8000-0000000000a2', 'b7000000-0000-4000-8000-0000000000a2')
  RETURNING id INTO v_broadcast;

  BEGIN
    UPDATE public.messages
    SET conversation_id = 'c9000000-0000-4000-8000-0000000000b1'
    WHERE id = v_broadcast;
    RAISE EXCEPTION 'a broadcast message was allowed to move to another account''s conversation';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  DELETE FROM public.broadcasts WHERE id = 'b6000000-0000-4000-8000-0000000000a1';

  IF NOT EXISTS (SELECT 1 FROM public.messages WHERE id = v_msg) THEN
    RAISE EXCEPTION 'deleting a broadcast deleted its inbox message row';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.messages
    WHERE id = v_msg AND (broadcast_id IS NOT NULL OR broadcast_recipient_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'deleting a broadcast left its inbox message row pointing at it';
  END IF;
END
$$;

-- record_broadcast_message RPC (migration 095): conversation find/create,
-- idempotent message insert, preview update and parked status application.

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000053', 'links-c@ci.test');
UPDATE public.profiles
SET account_id = current_setting('ci.account_a')::UUID, account_role = 'agent'
WHERE user_id = 'a0000000-0000-4000-8000-000000000053';

INSERT INTO public.whatsapp_config (account_id, user_id)
VALUES (current_setting('ci.account_a')::UUID, 'a0000000-0000-4000-8000-000000000053');

INSERT INTO public.contacts (id, user_id, account_id, phone) VALUES
  ('c3000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, '+100000000021');

INSERT INTO public.broadcasts (id, user_id, account_id, name, template_name) VALUES
  ('b8000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'RPC A1', 'promo'),
  ('b8000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'RPC A2', 'promo'),
  ('b8000000-0000-4000-8000-0000000000a3', 'a0000000-0000-4000-8000-000000000051', current_setting('ci.account_a')::UUID, 'RPC A3', 'promo'),
  ('b8000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-000000000052', current_setting('ci.account_b')::UUID, 'RPC B1', 'promo');

INSERT INTO public.broadcast_recipients (id, broadcast_id, contact_id) VALUES
  ('b9000000-0000-4000-8000-0000000000a1', 'b8000000-0000-4000-8000-0000000000a1', 'c3000000-0000-4000-8000-0000000000a1'),
  ('b9000000-0000-4000-8000-0000000000a2', 'b8000000-0000-4000-8000-0000000000a2', 'c2000000-0000-4000-8000-0000000000a1'),
  ('b9000000-0000-4000-8000-0000000000a3', 'b8000000-0000-4000-8000-0000000000a3', 'c3000000-0000-4000-8000-0000000000a1'),
  ('b9000000-0000-4000-8000-0000000000b1', 'b8000000-0000-4000-8000-0000000000b1', 'c2000000-0000-4000-8000-0000000000b1');

DO $$
DECLARE
  v_row RECORD;
  v_conv UUID;
  v_msg UUID;
  v_created BOOLEAN;
  v_status TEXT;
  v_preview TEXT;
  v_count INTEGER;
  v_error_code INTEGER;
  v_error_title TEXT;
  v_error_details TEXT;
BEGIN
  -- 1) New conversation, owner = whatsapp_config owner (not the broadcast creator).
  SELECT * INTO v_row
  FROM public.record_broadcast_message(
    current_setting('ci.account_a')::UUID,
    'b8000000-0000-4000-8000-0000000000a1',
    'b9000000-0000-4000-8000-0000000000a1',
    'BC-PRIMARY-1',
    '{"remoteJid":"100000000021@s.whatsapp.net","id":"BC-PRIMARY-1","fromMe":true}'::JSONB,
    NULL,
    jsonb_build_object(
      'content_text', 'Hello Ada',
      'media_url', NULL,
      'template_header_text', 'Hi Ada',
      'template_name', 'promo',
      'interactive_payload', jsonb_build_object('kind', 'buttons', 'body', 'Hello Ada', 'buttons', jsonb_build_array(jsonb_build_object('id', 'quick_reply_1', 'title', 'Yes'))),
      'preview', 'Hello Ada',
      'sent_at', '2027-01-02T10:00:00Z'
    )
  );
  IF NOT v_row.created OR v_row.message_id IS NULL OR v_row.conversation_id IS NULL THEN
    RAISE EXCEPTION 'record_broadcast_message did not create a row: %', v_row;
  END IF;
  v_conv := v_row.conversation_id;
  v_msg := v_row.message_id;

  IF NOT EXISTS (
    SELECT 1 FROM public.conversations c
    WHERE c.id = v_conv
      AND c.account_id = current_setting('ci.account_a')::UUID
      AND c.contact_id = 'c3000000-0000-4000-8000-0000000000a1'
      AND c.user_id = 'a0000000-0000-4000-8000-000000000053'
      AND c.last_message_text = 'Hello Ada'
      AND c.last_message_at = '2027-01-02T10:00:00Z'::TIMESTAMPTZ
  ) THEN
    RAISE EXCEPTION 'record_broadcast_message did not create the conversation with the config owner and preview';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.messages m
    WHERE m.id = v_msg
      AND m.conversation_id = v_conv
      AND m.sender_type = 'agent'
      AND m.content_type = 'template'
      AND m.content_text = 'Hello Ada'
      AND m.template_header_text = 'Hi Ada'
      AND m.template_name = 'promo'
      AND m.interactive_payload->>'kind' = 'buttons'
      AND m.message_id = 'BC-PRIMARY-1'
      AND m.status = 'sent'
      AND m.whatsapp_message_key->>'id' = 'BC-PRIMARY-1'
      AND m.broadcast_id = 'b8000000-0000-4000-8000-0000000000a1'
      AND m.broadcast_recipient_id = 'b9000000-0000-4000-8000-0000000000a1'
  ) THEN
    RAISE EXCEPTION 'record_broadcast_message stored the wrong message row';
  END IF;

  -- 2) Replay: same recipient/provider id returns the existing row and does not
  --    duplicate it or overwrite the preview.
  SELECT * INTO v_row
  FROM public.record_broadcast_message(
    current_setting('ci.account_a')::UUID,
    'b8000000-0000-4000-8000-0000000000a1',
    'b9000000-0000-4000-8000-0000000000a1',
    'BC-PRIMARY-1',
    NULL,
    NULL,
    jsonb_build_object('preview', 'Changed', 'sent_at', '2027-01-02T11:00:00Z')
  );
  IF v_row.created OR v_row.message_id <> v_msg THEN
    RAISE EXCEPTION 'record_broadcast_message replay did not reuse the existing row: %', v_row;
  END IF;
  SELECT count(*) INTO v_count FROM public.messages m
  WHERE m.broadcast_recipient_id = 'b9000000-0000-4000-8000-0000000000a1';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'record_broadcast_message replay created a duplicate row';
  END IF;
  SELECT c.last_message_text INTO v_preview FROM public.conversations c WHERE c.id = v_conv;
  IF v_preview <> 'Hello Ada' THEN
    RAISE EXCEPTION 'record_broadcast_message replay overwrote the conversation preview';
  END IF;

  -- 3) Existing conversation, multi-part send, parked receipts (incl. another
  --    account's parked row that must stay untouched).
  INSERT INTO public.pending_message_statuses (account_id, wamid, status, status_at) VALUES
    (current_setting('ci.account_a')::UUID, 'BC-PART-1', 'delivered', '2027-01-02T10:01:00Z'),
    (current_setting('ci.account_a')::UUID, 'BC-PART-2', 'read', '2027-01-02T10:02:00Z'),
    (current_setting('ci.account_b')::UUID, 'BC-PART-1', 'read', '2027-01-02T10:02:00Z');

  SELECT * INTO v_row
  FROM public.record_broadcast_message(
    current_setting('ci.account_a')::UUID,
    'b8000000-0000-4000-8000-0000000000a2',
    'b9000000-0000-4000-8000-0000000000a2',
    'BC-PART-1',
    NULL,
    '[{"providerMessageId":"BC-PART-1"},{"providerMessageId":"BC-PART-2"}]'::JSONB,
    jsonb_build_object('content_text', 'Second', 'preview', 'Second', 'sent_at', '2027-01-02T10:00:00Z')
  );
  IF NOT v_row.created OR v_row.conversation_id <> 'c9000000-0000-4000-8000-0000000000a1' THEN
    RAISE EXCEPTION 'record_broadcast_message did not reuse the existing conversation: %', v_row;
  END IF;
  SELECT m.status, m.error_code INTO v_status, v_error_code
  FROM public.messages m WHERE m.id = v_row.message_id;
  IF v_status <> 'read' THEN
    RAISE EXCEPTION 'record_broadcast_message did not apply the furthest parked receipt (got %)', v_status;
  END IF;
  IF jsonb_array_length((SELECT m.whatsapp_message_parts FROM public.messages m WHERE m.id = v_row.message_id)) <> 2 THEN
    RAISE EXCEPTION 'record_broadcast_message did not store all message parts';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.pending_message_statuses p
    WHERE p.account_id = current_setting('ci.account_a')::UUID
      AND p.wamid IN ('BC-PART-1', 'BC-PART-2')
  ) THEN
    RAISE EXCEPTION 'record_broadcast_message did not clear the applied parked receipts';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.pending_message_statuses p
    WHERE p.account_id = current_setting('ci.account_b')::UUID AND p.wamid = 'BC-PART-1'
  ) THEN
    RAISE EXCEPTION 'record_broadcast_message cleared another account''s parked receipt';
  END IF;
  SELECT c.last_message_text INTO v_preview FROM public.conversations c WHERE c.id = 'c9000000-0000-4000-8000-0000000000a1';
  IF v_preview <> 'Second' THEN
    RAISE EXCEPTION 'record_broadcast_message did not update the existing conversation preview';
  END IF;

  -- 4) Parked failed receipt copies the failure columns onto the row.
  INSERT INTO public.pending_message_statuses (account_id, wamid, status, error_code, error_title, error_details, status_at) VALUES
    (current_setting('ci.account_a')::UUID, 'BC-FAIL-1', 'failed', 131049, 'Blocked', 'd', '2027-01-02T10:03:00Z');

  SELECT * INTO v_row
  FROM public.record_broadcast_message(
    current_setting('ci.account_a')::UUID,
    'b8000000-0000-4000-8000-0000000000a3',
    'b9000000-0000-4000-8000-0000000000a3',
    'BC-FAIL-1',
    NULL,
    NULL,
    jsonb_build_object('content_text', 'Third', 'preview', 'Third', 'sent_at', '2027-01-02T10:00:00Z')
  );
  SELECT m.status, m.error_code, m.error_title, m.error_details
  INTO v_status, v_error_code, v_error_title, v_error_details
  FROM public.messages m WHERE m.id = v_row.message_id;
  IF v_status <> 'failed' OR v_error_code <> 131049 OR v_error_title <> 'Blocked' OR v_error_details <> 'd' THEN
    RAISE EXCEPTION 'record_broadcast_message did not copy the parked failure (status %, code %, title %)', v_status, v_error_code, v_error_title;
  END IF;

  -- 5) Cross-account, mismatched broadcast and blank provider ids record nothing.
  SELECT count(*) INTO v_count
  FROM public.record_broadcast_message(
    current_setting('ci.account_a')::UUID,
    'b8000000-0000-4000-8000-0000000000b1',
    'b9000000-0000-4000-8000-0000000000b1',
    'BC-CROSS-1',
    NULL, NULL, '{"preview":"x"}'::JSONB
  );
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'record_broadcast_message recorded a row for another account''s broadcast';
  END IF;

  SELECT count(*) INTO v_count
  FROM public.record_broadcast_message(
    current_setting('ci.account_a')::UUID,
    'b8000000-0000-4000-8000-0000000000a1',
    'b9000000-0000-4000-8000-0000000000b1',
    'BC-CROSS-2',
    NULL, NULL, '{"preview":"x"}'::JSONB
  );
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'record_broadcast_message recorded a row for another broadcast''s recipient';
  END IF;

  SELECT count(*) INTO v_count
  FROM public.record_broadcast_message(
    current_setting('ci.account_a')::UUID,
    'b8000000-0000-4000-8000-0000000000a1',
    'b9000000-0000-4000-8000-0000000000a1',
    '   ',
    NULL, NULL, '{"preview":"x"}'::JSONB
  );
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'record_broadcast_message accepted a blank provider message id';
  END IF;
  IF EXISTS (SELECT 1 FROM public.messages m WHERE m.message_id IN ('BC-CROSS-1', 'BC-CROSS-2')) THEN
    RAISE EXCEPTION 'record_broadcast_message left rows behind for rejected calls';
  END IF;
END
$$;

ROLLBACK;
