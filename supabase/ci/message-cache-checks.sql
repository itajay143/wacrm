-- Message protocol-cache retention (migration 096): key metadata, write-time
-- row/byte caps, expired-row pruning and account isolation.
BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000061', 'cache-a@ci.test'),
  ('b0000000-0000-4000-8000-000000000062', 'cache-b@ci.test');

SELECT set_config('ci.account_a', (SELECT account_id::TEXT FROM public.profiles WHERE user_id = 'a0000000-0000-4000-8000-000000000061'), true),
       set_config('ci.account_b', (SELECT account_id::TEXT FROM public.profiles WHERE user_id = 'b0000000-0000-4000-8000-000000000062'), true);

DO $$
DECLARE
  v_account_a UUID := current_setting('ci.account_a')::UUID;
  v_account_b UUID := current_setting('ci.account_b')::UUID;
  v_now TIMESTAMPTZ := NOW();
  v_deleted INTEGER;
  v_count INTEGER;
  v_row RECORD;
BEGIN
  -- 1) Upsert stores key metadata.
  SELECT public.put_whatsapp_message_cache(
    v_account_a, 'MSG-1', '100@s.whatsapp.net', TRUE, NULL, 'payload-1', 600,
    v_now, v_now + INTERVAL '7 days', 3, 10000
  ) INTO v_deleted;
  IF v_deleted <> 0 THEN
    RAISE EXCEPTION 'fresh put pruned % rows', v_deleted;
  END IF;
  SELECT * INTO v_row FROM public.whatsapp_message_cache
  WHERE account_id = v_account_a AND message_id = 'MSG-1';
  IF v_row.remote_jid <> '100@s.whatsapp.net'
     OR v_row.from_me IS NOT TRUE
     OR v_row.participant IS NOT NULL THEN
    RAISE EXCEPTION 'put_whatsapp_message_cache did not store the key metadata';
  END IF;

  -- 2) Row cap prunes the oldest row for that account only.
  PERFORM public.put_whatsapp_message_cache(
    v_account_a, 'MSG-2', '100@s.whatsapp.net', FALSE, '200@lid', 'payload-2', 600,
    v_now + INTERVAL '1 second', v_now + INTERVAL '7 days', 3, 10000);
  PERFORM public.put_whatsapp_message_cache(
    v_account_b, 'B-MSG-1', '300@s.whatsapp.net', FALSE, NULL, 'payload-b', 600,
    v_now, v_now + INTERVAL '7 days', 3, 10000);
  PERFORM public.put_whatsapp_message_cache(
    v_account_a, 'MSG-3', '100@s.whatsapp.net', TRUE, NULL, 'payload-3', 600,
    v_now + INTERVAL '2 seconds', v_now + INTERVAL '7 days', 3, 10000);
  SELECT public.put_whatsapp_message_cache(
    v_account_a, 'MSG-4', '100@s.whatsapp.net', TRUE, NULL, 'payload-4', 600,
    v_now + INTERVAL '3 seconds', v_now + INTERVAL '7 days', 3, 10000
  ) INTO v_deleted;
  IF v_deleted <> 1 THEN
    RAISE EXCEPTION 'row cap prune deleted % rows (expected 1)', v_deleted;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_message_cache
    WHERE account_id = v_account_a AND message_id = 'MSG-1'
  ) THEN
    RAISE EXCEPTION 'row cap did not prune the oldest row';
  END IF;
  SELECT count(*) INTO v_count FROM public.whatsapp_message_cache
  WHERE account_id = v_account_a;
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'row cap left % rows for account A (expected 3)', v_count;
  END IF;
  SELECT count(*) INTO v_count FROM public.whatsapp_message_cache
  WHERE account_id = v_account_b;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'account A pruning touched account B''s cache';
  END IF;

  -- 3) Byte cap keeps the newest rows within p_max_bytes: MSG-5 + MSG-4
  --    (1200 bytes) fit under 1500; MSG-3 and MSG-2 do not.
  SELECT public.put_whatsapp_message_cache(
    v_account_a, 'MSG-5', '100@s.whatsapp.net', TRUE, NULL, 'payload-5', 600,
    v_now + INTERVAL '4 seconds', v_now + INTERVAL '7 days', 10, 1500
  ) INTO v_deleted;
  IF v_deleted <> 2 THEN
    RAISE EXCEPTION 'byte cap prune deleted % rows (expected 2)', v_deleted;
  END IF;
  SELECT count(*) INTO v_count FROM public.whatsapp_message_cache
  WHERE account_id = v_account_a;
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'byte cap left % rows (expected 2)', v_count;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_message_cache
    WHERE account_id = v_account_a AND message_id IN ('MSG-2', 'MSG-3')
  ) THEN
    RAISE EXCEPTION 'byte cap pruned the wrong rows';
  END IF;

  -- 4) An already-expired row is pruned on write.
  SELECT public.put_whatsapp_message_cache(
    v_account_a, 'MSG-EXPIRED', '100@s.whatsapp.net', TRUE, NULL, 'payload-x', 600,
    v_now - INTERVAL '8 days', v_now - INTERVAL '1 day', 10, 10000
  ) INTO v_deleted;
  IF v_deleted <> 1 OR EXISTS (
    SELECT 1 FROM public.whatsapp_message_cache WHERE message_id = 'MSG-EXPIRED'
  ) THEN
    RAISE EXCEPTION 'put_whatsapp_message_cache kept an expired row';
  END IF;

  -- 5) Blank ids or payloads are ignored.
  SELECT public.put_whatsapp_message_cache(
    v_account_a, '   ', NULL, FALSE, NULL, 'x', 1, v_now, v_now + INTERVAL '1 day', 10, 10000
  ) INTO v_deleted;
  IF v_deleted <> 0 THEN
    RAISE EXCEPTION 'blank message id pruned rows';
  END IF;
  SELECT public.put_whatsapp_message_cache(
    v_account_a, 'MSG-EMPTY', NULL, FALSE, NULL, '', 1, v_now, v_now + INTERVAL '1 day', 10, 10000
  ) INTO v_deleted;
  IF v_deleted <> 0 OR EXISTS (
    SELECT 1 FROM public.whatsapp_message_cache WHERE message_id = 'MSG-EMPTY'
  ) THEN
    RAISE EXCEPTION 'empty payload was cached';
  END IF;

  -- 6) Re-put of an existing id replaces the row instead of duplicating it.
  SELECT public.put_whatsapp_message_cache(
    v_account_a, 'MSG-5', '100@s.whatsapp.net', FALSE, '999@lid', 'payload-5b', 700,
    v_now + INTERVAL '5 seconds', v_now + INTERVAL '7 days', 10, 10000
  ) INTO v_deleted;
  SELECT * INTO v_row FROM public.whatsapp_message_cache
  WHERE account_id = v_account_a AND message_id = 'MSG-5';
  IF v_row.payload <> 'payload-5b'
     OR v_row.payload_bytes <> 700
     OR v_row.from_me IS NOT FALSE
     OR v_row.participant <> '999@lid' THEN
    RAISE EXCEPTION 're-put did not replace the cached row';
  END IF;
  SELECT count(*) INTO v_count FROM public.whatsapp_message_cache
  WHERE account_id = v_account_a AND message_id = 'MSG-5';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 're-put duplicated the cached row';
  END IF;

  -- 7) The periodic cleanup RPC stays as the backstop.
  INSERT INTO public.whatsapp_message_cache (
    account_id, message_id, payload, payload_bytes, created_at, expires_at
  ) VALUES (
    v_account_a, 'MSG-BACKSTOP', 'payload-z', 600, v_now - INTERVAL '9 days', v_now - INTERVAL '2 days'
  );
  SELECT public.cleanup_whatsapp_message_cache(10, 10000) INTO v_deleted;
  IF v_deleted < 1 OR EXISTS (
    SELECT 1 FROM public.whatsapp_message_cache WHERE message_id = 'MSG-BACKSTOP'
  ) THEN
    RAISE EXCEPTION 'cleanup_whatsapp_message_cache did not delete the expired row';
  END IF;
END
$$;

ROLLBACK;
