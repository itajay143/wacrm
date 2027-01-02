-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
DECLARE
  v_table TEXT;
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- Phase 22.3 (097): the obsolete Meta BSUID columns/index must be
  -- gone. A guarded DROP that silently no-ops (or a re-added column)
  -- would leave dead identity keys behind.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name IN ('wa_user_id', 'wa_parent_user_id')
  ) THEN
    RAISE EXCEPTION
      'contacts.wa_user_id/wa_parent_user_id still exist — migration 097 did not apply';
  END IF;
  IF to_regclass('public.idx_contacts_account_wa_user_id') IS NOT NULL THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_user_id still exists — migration 097 did not apply';
  END IF;

  -- 041 repairs create_broadcast_with_recipients, which 037/038 shipped
  -- with an ambiguous bare `RETURNING id, contact_id` (SQLSTATE 42702 on
  -- first call — plpgsql resolves names at execution, not CREATE, so a
  -- plain replay can't catch it). Assert the qualified form is what's
  -- actually installed.
  IF pg_get_functiondef(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb)'::regprocedure
     ) NOT LIKE '%RETURNING id, broadcast_recipients.contact_id%' THEN
    RAISE EXCEPTION
      'create_broadcast_with_recipients still has the ambiguous RETURNING — migration 041 did not apply';
  END IF;

  IF to_regprocedure(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb[])'
     ) IS NOT NULL THEN
    RAISE EXCEPTION
      'the JSONB[] overload of create_broadcast_with_recipients still exists — migration 049 did not apply';
  END IF;

  -- The failure-reason columns (042) are only ever written by the
  -- status webhook, which uses an untyped update — a missing column
  -- there is a runtime PostgREST error on every failed send, not a
  -- compile error.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name IN ('error_code', 'error_title', 'error_details')
  ) <> 3 THEN
    RAISE EXCEPTION
      'messages.error_code/error_title/error_details are missing — migration 042 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND cmd IN ('SELECT', 'ALL')
      AND (roles && ARRAY['public', 'anon']::name[])
      AND (qual LIKE '%avatars%' OR qual LIKE '%flow-media%' OR qual LIKE '%chat-media%')
  ) THEN
    RAISE EXCEPTION
      'a storage SELECT policy on avatars/flow-media/chat-media still applies to anon — migration 043 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
      AND policyname IN (
        'Users can read their own avatar',
        'Members can read flow media',
        'Members can read chat media'
      )
  ) <> 3 THEN
    RAISE EXCEPTION
      'the scoped storage SELECT policies are missing — migration 043 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public._bcast_bump(uuid,text,integer)',
      'public.recompute_broadcast_counts(uuid)',
      'public.claim_ai_reply_slot(uuid,integer)',
      'public.record_webhook_failure(uuid,integer)',
      'public.merge_duplicate_contacts()',
      'public.merge_duplicate_conversations()'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION
      'an internal SECURITY DEFINER function is still executable by anon/authenticated — migration 044 did not apply';
  END IF;

  -- 045 widens the automation_pending_executions status CHECK. It is a
  -- DROP + ADD by name, so a wrong constraint name would leave the old
  -- CHECK in place and every "wait for reply" park would be rejected at
  -- runtime, not at migration time.
  IF pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'automation_pending_executions_status_check')
     ) NOT LIKE '%awaiting_reply%' THEN
    RAISE EXCEPTION
      'automation_pending_executions_status_check does not allow awaiting_reply — migration 045 did not apply';
  END IF;
  IF to_regclass('public.idx_automation_pending_awaiting_reply') IS NULL THEN
    RAISE EXCEPTION
      'idx_automation_pending_awaiting_reply is missing — migration 045 did not apply';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND column_default LIKE '%uuid_generate_v%'
  ) THEN
    RAISE EXCEPTION
      'a public column default still calls uuid-ossp; use gen_random_uuid() so a fresh hosted db push does not hit 42883';
  END IF;

  IF to_regprocedure('public.dashboard_overview(integer,text)') IS NULL THEN
    RAISE EXCEPTION 'public.dashboard_overview(integer, text) is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'messages_track_conversation_times') THEN
    RAISE EXCEPTION 'messages_track_conversation_times trigger is missing — migration 059 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'conversations_stamp_closed_at')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_stamp_closed_at') THEN
    RAISE EXCEPTION 'closed_at triggers are missing — migration 059 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.dashboard_overview(integer,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute dashboard_overview — migration 059 grants are wrong';
  END IF;

  IF to_regprocedure('public.leave_account()') IS NULL THEN
    RAISE EXCEPTION 'public.leave_account() is missing — migration 061 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.leave_account()', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon can execute leave_account — migration 061 grants are wrong';
  END IF;
  IF has_function_privilege('authenticated', 'public.detach_member_to_personal_account(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated can execute detach_member_to_personal_account — migration 061 grants are wrong';
  END IF;
  IF pg_get_functiondef('public.remove_account_member(uuid)'::regprocedure)
     NOT LIKE '%detach_member_to_personal_account%' THEN
    RAISE EXCEPTION 'remove_account_member does not use the shared detach helper — migration 061 did not apply';
  END IF;
  IF to_regprocedure('public.filter_contacts_by_tags(uuid[],text,integer,integer,text)') IS NULL THEN
    RAISE EXCEPTION 'public.filter_contacts_by_tags with p_phone_pattern is missing — migration 062 did not apply';
  END IF;
  IF to_regprocedure('public.filter_contacts_by_tags(uuid[],text,integer,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'the four-argument filter_contacts_by_tags still exists — migration 062 did not drop it';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name IN ('referral_source', 'referral_received_at')
  ) <> 2 THEN
    RAISE EXCEPTION 'contacts referral columns are missing — migration 063 did not apply';
  END IF;
  IF to_regclass('public.uq_automation_pending_wait_per_contact_step') IS NULL THEN
    RAISE EXCEPTION 'uq_automation_pending_wait_per_contact_step is missing — migration 065 did not apply';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'messages' AND policyname = 'messages_modify') THEN
    RAISE EXCEPTION 'messages_modify still exists — migration 066 did not apply';
  END IF;
  IF has_table_privilege('authenticated', 'public.whatsapp_config', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.whatsapp_config', 'INSERT') THEN
    RAISE EXCEPTION 'authenticated can still write whatsapp_config directly — migration 067 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'deals_enforce_pipeline_account') THEN
    RAISE EXCEPTION 'deals_enforce_pipeline_account trigger is missing — migration 068 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
  ) <> 3 THEN
    RAISE EXCEPTION 'the avatars, flow-media and chat-media bucket rows are not all present';
  END IF;
  IF EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id IN ('avatars', 'flow-media', 'chat-media')
      AND public IS DISTINCT FROM FALSE
  ) THEN
    RAISE EXCEPTION 'a media bucket is still public — migration 069 did not apply';
  END IF;
  IF public.storage_media_proxy_url(
       'https://ci.example.supabase.co/storage/v1/object/public/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     ) IS DISTINCT FROM
       '/api/media/chat-media/account-11111111-2222-3333-4444-555555555555/1700000000000-photo.png'
     OR public.storage_media_proxy_url('https://cdn.example.com/photo.png')
       IS DISTINCT FROM 'https://cdn.example.com/photo.png' THEN
    RAISE EXCEPTION 'storage_media_proxy_url does not rewrite public bucket URLs — migration 069 did not apply';
  END IF;
  IF (
    SELECT COUNT(DISTINCT tgrelid) FROM pg_trigger
    WHERE tgname = 'normalize_storage_media_urls'
      AND tgrelid IN (
        'public.messages'::regclass,
        'public.profiles'::regclass,
        'public.message_templates'::regclass,
        'public.flow_nodes'::regclass
      )
  ) <> 4 THEN
    RAISE EXCEPTION 'normalize_storage_media_urls triggers are missing — migration 069 did not apply';
  END IF;

  -- 080/094: Baileys message addressing key (the provider column was
  -- dropped by the final removal migration 094).
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'whatsapp_message_key'
      AND data_type = 'jsonb'
  ) THEN
    RAISE EXCEPTION
      'messages.whatsapp_message_key is missing — migration 080 did not apply';
  END IF;
  IF to_regclass('public.idx_messages_whatsapp_message_key_id') IS NULL THEN
    RAISE EXCEPTION
      'idx_messages_whatsapp_message_key_id is missing — migration 080 did not apply';
  END IF;

  -- 076: WhatsApp Web session state (service-role only, QR never stored).
  IF to_regclass('public.whatsapp_sessions') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_sessions is missing — migration 076 did not apply';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_sessions'::regclass) THEN
    RAISE EXCEPTION 'whatsapp_sessions has RLS disabled — migration 076 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_sessions'
      AND column_name IN ('qr_code', 'qr_expires_at', 'qr')
  ) THEN
    RAISE EXCEPTION 'whatsapp_sessions stores a QR column — the QR must stay in worker memory only';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_sessions'
      AND column_name IN (
        'account_id', 'status', 'me_jid', 'me_lid', 'phone_e164',
        'push_name', 'device_info', 'last_connected_at', 'last_disconnect_code',
        'last_error', 'reconnect_attempts', 'lock_owner', 'locked_until',
        'created_at', 'updated_at'
      )
  ) <> 15 THEN
    RAISE EXCEPTION 'whatsapp_sessions is missing columns — migration 076 did not apply';
  END IF;
  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_sessions_status_check'
          AND conrelid = 'public.whatsapp_sessions'::regclass)
     ), '') NOT LIKE '%logged_out%'
     OR pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_sessions_status_check'
          AND conrelid = 'public.whatsapp_sessions'::regclass)
     ) NOT LIKE '%conflict%' THEN
    RAISE EXCEPTION 'whatsapp_sessions_status_check is missing states — migration 076 did not apply';
  END IF;
  IF has_table_privilege('anon', 'public.whatsapp_sessions', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_sessions', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_sessions', 'INSERT')
     OR has_table_privilege('authenticated', 'public.whatsapp_sessions', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.whatsapp_sessions', 'DELETE') THEN
    RAISE EXCEPTION 'whatsapp_sessions is readable/writable by client roles — migration 076 grants are wrong';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.whatsapp_sessions', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.whatsapp_sessions', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role lacks access to whatsapp_sessions — migration 076 grants are wrong';
  END IF;
  IF to_regprocedure('public.claim_whatsapp_session(uuid,text,integer)') IS NULL
     OR to_regprocedure('public.renew_whatsapp_session_lease(uuid,text,integer)') IS NULL
     OR to_regprocedure('public.release_whatsapp_session_lock(uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'whatsapp session lease RPCs are missing — migration 076 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public.claim_whatsapp_session(uuid,text,integer)',
      'public.renew_whatsapp_session_lease(uuid,text,integer)',
      'public.release_whatsapp_session_lock(uuid,text)'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
       OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = f.fn)
       OR NOT EXISTS (
         SELECT 1 FROM pg_proc WHERE oid = f.fn
           AND 'search_path=public' = ANY(proconfig)
       )
  ) THEN
    RAISE EXCEPTION 'whatsapp session lease RPC grants/definer settings are wrong — migration 076';
  END IF;

  -- 077: auth-state schema + fallback encrypted tables.
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'whatsapp_auth') THEN
    RAISE EXCEPTION 'schema whatsapp_auth is missing — migration 077 did not apply';
  END IF;
  IF has_schema_privilege('anon', 'whatsapp_auth', 'USAGE')
     OR has_schema_privilege('authenticated', 'whatsapp_auth', 'USAGE') THEN
    RAISE EXCEPTION 'whatsapp_auth schema is usable by client roles — migration 077 did not apply';
  END IF;
  IF to_regclass('public.whatsapp_auth_creds') IS NULL
     OR to_regclass('public.whatsapp_auth_keys') IS NULL THEN
    RAISE EXCEPTION 'whatsapp_auth_creds/keys are missing — migration 077 did not apply';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_auth_creds'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_auth_keys'::regclass) THEN
    RAISE EXCEPTION 'whatsapp_auth_creds/keys have RLS disabled — migration 077 did not apply';
  END IF;
  IF has_table_privilege('anon', 'public.whatsapp_auth_creds', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_auth_creds', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_auth_creds', 'INSERT')
     OR has_table_privilege('authenticated', 'public.whatsapp_auth_creds', 'UPDATE')
     OR has_table_privilege('anon', 'public.whatsapp_auth_keys', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_auth_keys', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_auth_keys', 'INSERT')
     OR has_table_privilege('authenticated', 'public.whatsapp_auth_keys', 'UPDATE') THEN
    RAISE EXCEPTION 'whatsapp_auth_creds/keys are readable/writable by client roles — migration 077 grants are wrong';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.whatsapp_auth_creds', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.whatsapp_auth_keys', 'INSERT') THEN
    RAISE EXCEPTION 'service_role lacks access to whatsapp_auth_creds/keys — migration 077 grants are wrong';
  END IF;

  -- 078: durable session commands + outbound queue foundation.
  IF to_regclass('public.whatsapp_session_commands') IS NULL
     OR to_regclass('public.whatsapp_outbound_queue') IS NULL THEN
    RAISE EXCEPTION 'whatsapp_session_commands/outbound_queue are missing — migration 078 did not apply';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_session_commands'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_outbound_queue'::regclass) THEN
    RAISE EXCEPTION 'whatsapp_session_commands/outbound_queue have RLS disabled — migration 078 did not apply';
  END IF;
  IF has_table_privilege('anon', 'public.whatsapp_session_commands', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_session_commands', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_session_commands', 'INSERT')
     OR has_table_privilege('authenticated', 'public.whatsapp_session_commands', 'UPDATE')
     OR has_table_privilege('anon', 'public.whatsapp_outbound_queue', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_outbound_queue', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_outbound_queue', 'INSERT')
     OR has_table_privilege('authenticated', 'public.whatsapp_outbound_queue', 'UPDATE') THEN
    RAISE EXCEPTION 'whatsapp_session_commands/outbound_queue are readable/writable by client roles — migration 078 grants are wrong';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.whatsapp_session_commands', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.whatsapp_outbound_queue', 'UPDATE') THEN
    RAISE EXCEPTION 'service_role lacks access to whatsapp_session_commands/outbound_queue — migration 078 grants are wrong';
  END IF;
  IF to_regclass('public.whatsapp_outbound_queue_idempotency_key_key') IS NULL THEN
    RAISE EXCEPTION 'whatsapp_outbound_queue.idempotency_key unique constraint is missing — migration 078 did not apply';
  END IF;
  IF to_regprocedure('public.claim_whatsapp_session_commands(integer)') IS NULL
     OR to_regprocedure('public.claim_whatsapp_session_command(uuid)') IS NULL
     OR to_regprocedure('public.complete_whatsapp_session_command(uuid,text,text)') IS NULL
     OR to_regprocedure('public.claim_whatsapp_outbound_queue(text,integer,integer)') IS NULL
     OR to_regprocedure('public.complete_whatsapp_outbound_queue(uuid,text,text,jsonb,text,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'whatsapp command/queue RPCs are missing — migration 078 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public.claim_whatsapp_session_commands(integer)',
      'public.claim_whatsapp_session_command(uuid)',
      'public.complete_whatsapp_session_command(uuid,text,text)',
      'public.claim_whatsapp_outbound_queue(text,integer,integer)',
      'public.complete_whatsapp_outbound_queue(uuid,text,text,jsonb,text,timestamptz)'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
       OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = f.fn)
       OR NOT EXISTS (
         SELECT 1 FROM pg_proc WHERE oid = f.fn
           AND 'search_path=public' = ANY(proconfig)
       )
  ) THEN
    RAISE EXCEPTION 'whatsapp command/queue RPC grants/definer settings are wrong — migration 078';
  END IF;

  -- 081: WhatsApp Web contact identity columns + partial unique indexes.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name IN ('wa_jid', 'wa_lid')
  ) <> 2 THEN
    RAISE EXCEPTION
      'contacts.wa_jid/wa_lid are missing — migration 081 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.idx_contacts_account_wa_jid')
      AND i.indisunique
      AND pg_get_expr(i.indpred, i.indrelid) LIKE '%wa_jid IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_jid (partial UNIQUE) is missing — migration 081 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.idx_contacts_account_wa_lid')
      AND i.indisunique
      AND pg_get_expr(i.indpred, i.indrelid) LIKE '%wa_lid IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_lid (partial UNIQUE) is missing — migration 081 did not apply';
  END IF;

  -- 079: 24h guardrail setting (the template source column added in 079
  -- was dropped by the final removal migration 094).
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name = 'enforce_24h_window'
      AND is_nullable = 'NO'
      AND column_default = 'true'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_config.enforce_24h_window is missing or not NOT NULL DEFAULT true — migration 079 did not apply';
  END IF;

  -- 084: worker command lease/reclaim + atomic broadcast queue completion.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_session_commands'
      AND column_name = 'lease_until'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_session_commands'
      AND column_name = 'attempts'
      AND is_nullable = 'NO'
      AND column_default = '0'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_session_commands lease_until/attempts missing — migration 084 did not apply';
  END IF;
  IF to_regprocedure('public.renew_whatsapp_outbound_queue_lease(uuid,text,integer)') IS NULL
     OR to_regprocedure('public.defer_whatsapp_outbound_queue(uuid,text,text,timestamptz)') IS NULL
     OR to_regprocedure('public.complete_whatsapp_outbound_queue_broadcast(uuid,text,text,jsonb,text,timestamptz,uuid,uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION
      'worker reliability queue RPCs are missing — migration 084 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.complete_whatsapp_outbound_queue_broadcast(uuid,text,text,jsonb,text,timestamptz,uuid,uuid,uuid,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.complete_whatsapp_outbound_queue_broadcast(uuid,text,text,jsonb,text,timestamptz,uuid,uuid,uuid,text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.complete_whatsapp_outbound_queue_broadcast(uuid,text,text,jsonb,text,timestamptz,uuid,uuid,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'complete_whatsapp_outbound_queue_broadcast grants are wrong — migration 084 did not apply';
  END IF;

  -- 076/077/078 constraint + role + account-link assertions (GAP-56).

  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_session_commands_type_check'
          AND conrelid = 'public.whatsapp_session_commands'::regclass)
     ), '') NOT LIKE '%connect%'
     OR coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_session_commands_type_check'
          AND conrelid = 'public.whatsapp_session_commands'::regclass)
     ), '') NOT LIKE '%restart%' THEN
    RAISE EXCEPTION
      'whatsapp_session_commands_type_check is missing command types — migration 078 did not apply';
  END IF;

  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_session_commands_status_check'
          AND conrelid = 'public.whatsapp_session_commands'::regclass)
     ), '') NOT LIKE '%processing%'
     OR coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_session_commands_status_check'
          AND conrelid = 'public.whatsapp_session_commands'::regclass)
     ), '') NOT LIKE '%failed%' THEN
    RAISE EXCEPTION
      'whatsapp_session_commands_status_check is missing statuses — migration 078 did not apply';
  END IF;

  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_kind_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') NOT LIKE '%template%'
     OR coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_kind_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') NOT LIKE '%reaction%' THEN
    RAISE EXCEPTION
      'whatsapp_outbound_queue_kind_check is missing kinds — migration 078 did not apply';
  END IF;

  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_status_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') NOT LIKE '%cancelled%'
     OR coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_status_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') NOT LIKE '%processing%' THEN
    RAISE EXCEPTION
      'whatsapp_outbound_queue_status_check is missing statuses — migration 078 did not apply';
  END IF;

  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_attempts_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') NOT LIKE '%attempts >= 0%' THEN
    RAISE EXCEPTION
      'whatsapp_outbound_queue_attempts_check is missing — migration 078 did not apply';
  END IF;

  -- Migration 087 narrowed queue kinds to the three the worker dispatches.
  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_kind_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') NOT LIKE '%text%'
     OR coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_kind_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') LIKE '%media%'
     OR coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_outbound_queue_kind_check'
          AND conrelid = 'public.whatsapp_outbound_queue'::regclass)
     ), '') LIKE '%interactive%' THEN
    RAISE EXCEPTION
      'whatsapp_outbound_queue_kind_check must allow only text/template/reaction — migration 087 did not apply';
  END IF;

  -- Migration 087 scopes queue broadcast/recipient links to the account.
  IF to_regclass('public.idx_broadcasts_id_account') IS NULL THEN
    RAISE EXCEPTION
      'idx_broadcasts_id_account is missing — migration 087 did not apply';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conname = 'whatsapp_outbound_queue_broadcast_id_fkey'
      AND c.conrelid = 'public.whatsapp_outbound_queue'::regclass
      AND c.contype = 'f'
      AND c.confrelid = 'public.broadcasts'::regclass
      AND pg_get_constraintdef(c.oid) LIKE
        '%(broadcast_id, account_id)%REFERENCES broadcasts(id, account_id)%'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_outbound_queue broadcast link must be account-scoped — migration 087 did not apply';
  END IF;

  IF to_regprocedure('public.enforce_whatsapp_outbound_queue_links()') IS NULL THEN
    RAISE EXCEPTION
      'enforce_whatsapp_outbound_queue_links() is missing — migration 087 did not apply';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgname = 'whatsapp_outbound_queue_links_same_account'
      AND t.tgrelid = 'public.whatsapp_outbound_queue'::regclass
      AND NOT t.tgisinternal
  ) THEN
    RAISE EXCEPTION
      'whatsapp_outbound_queue_links_same_account trigger is missing — migration 087 did not apply';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wacrm_worker') THEN
    RAISE EXCEPTION
      'wacrm_worker role is missing — migration 077 did not create it';
  END IF;
  IF NOT has_schema_privilege('wacrm_worker', 'whatsapp_auth', 'USAGE')
     OR NOT has_schema_privilege('wacrm_worker', 'whatsapp_auth', 'CREATE') THEN
    RAISE EXCEPTION
      'wacrm_worker lacks USAGE/CREATE on schema whatsapp_auth — migration 077 grants are wrong';
  END IF;

  -- The five account-scoped WhatsApp tables must stay linked to accounts.
  FOREACH v_table IN ARRAY ARRAY[
    'whatsapp_sessions',
    'whatsapp_session_commands',
    'whatsapp_outbound_queue',
    'whatsapp_auth_creds',
    'whatsapp_auth_keys'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.conrelid = ('public.' || v_table)::regclass
        AND c.confrelid = 'public.accounts'::regclass
        AND pg_get_constraintdef(c.oid) LIKE '%account_id%REFERENCES accounts(id)%'
    ) THEN
      RAISE EXCEPTION
        'public.% has no account_id foreign key to accounts', v_table;
    END IF;
  END LOOP;

  -- 085: broadcast cancellation end to end.
  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'broadcasts_status_check'
          AND conrelid = 'public.broadcasts'::regclass)
     ), '') NOT LIKE '%cancelled%' THEN
    RAISE EXCEPTION
      'broadcasts_status_check does not allow cancelled — migration 085 did not apply';
  END IF;
  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'broadcast_recipients_status_check'
          AND conrelid = 'public.broadcast_recipients'::regclass)
     ), '') NOT LIKE '%cancelled%' THEN
    RAISE EXCEPTION
      'broadcast_recipients_status_check does not allow cancelled — migration 085 did not apply';
  END IF;
  IF to_regprocedure('public.cancel_broadcast(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION
      'cancel_broadcast(uuid,uuid) is missing — migration 085 did not apply';
  END IF;
  IF pg_get_functiondef('public.cancel_broadcast(uuid,uuid)'::regprocedure)
       NOT LIKE '%already_cancelled%' THEN
    RAISE EXCEPTION
      'cancel_broadcast is missing its idempotent already_cancelled path — migration 085 did not apply';
  END IF;
  IF pg_get_functiondef('public.claim_whatsapp_outbound_queue(text,integer,integer)'::regprocedure)
       NOT LIKE '%cancelled%' THEN
    RAISE EXCEPTION
      'claim_whatsapp_outbound_queue does not skip cancelled broadcasts — migration 085 did not apply';
  END IF;
  IF pg_get_functiondef('public.complete_whatsapp_outbound_queue_broadcast(uuid,text,text,jsonb,text,timestamptz,uuid,uuid,uuid,text)'::regprocedure)
       NOT LIKE '%v_effective_status%' THEN
    RAISE EXCEPTION
      'complete_whatsapp_outbound_queue_broadcast does not handle cancelled in-flight rows — migration 085 did not apply';
  END IF;
  IF pg_get_functiondef('public.dashboard_overview(integer,text)'::regprocedure)
       NOT LIKE '%cancelled%' THEN
    RAISE EXCEPTION
      'dashboard_overview latestBroadcast does not include cancelled — migration 085 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.cancel_broadcast(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.cancel_broadcast(uuid,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.cancel_broadcast(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'cancel_broadcast grants are wrong — migration 085 did not apply';
  END IF;
  -- 094: final Baileys-only schema — Meta-only columns, provider/source
  -- discriminators, their indexes and CHECK constraints are gone.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name IN (
        'phone_number_id', 'waba_id', 'access_token', 'verify_token',
        'app_secret_binding', 'registered_at', 'subscribed_apps_at',
        'last_registration_error', 'connected_at', 'mirror_inbound_media',
        'provider'
      )
  ) THEN
    RAISE EXCEPTION
      'whatsapp_config still has Meta-only or provider columns — migration 094 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'provider'
  ) THEN
    RAISE EXCEPTION
      'messages.provider still exists — migration 094 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_sessions'
      AND column_name = 'provider'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_sessions.provider still exists — migration 094 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'message_templates'
      AND column_name IN (
        'meta_template_id', 'quality_score', 'rejection_reason',
        'submission_error', 'header_handle', 'sample_values',
        'last_submitted_at', 'source'
      )
  ) THEN
    RAISE EXCEPTION
      'message_templates still has Meta-only or source columns — migration 094 did not apply';
  END IF;
  IF to_regclass('public.uq_whatsapp_config_phone_number_id') IS NOT NULL
     OR to_regclass('public.idx_whatsapp_config_registered_at') IS NOT NULL
     OR to_regclass('public.idx_message_templates_meta_template_id') IS NOT NULL THEN
    RAISE EXCEPTION 'a Meta-only index still exists — migration 094 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname IN (
      'whatsapp_config_provider_check',
      'messages_provider_check',
      'whatsapp_sessions_provider_check',
      'message_templates_source_check',
      'message_templates_quality_score_check',
      'message_templates_status_meta_check'
    )
      AND conrelid IN (
        'public.whatsapp_config'::regclass,
        'public.messages'::regclass,
        'public.whatsapp_sessions'::regclass,
        'public.message_templates'::regclass
      )
  ) THEN
    RAISE EXCEPTION
      'a Meta-only/provider/source CHECK constraint still exists — migration 094 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'message_templates'
      AND column_name = 'status'
      AND column_default = '''APPROVED''::text'
  ) THEN
    RAISE EXCEPTION
      'message_templates.status is not DEFAULT APPROVED — migration 094 did not apply';
  END IF;

  -- 086: contact identity map (aliases, LID↔PN mappings, merge RPC).
  IF to_regclass('public.contact_identities') IS NULL THEN
    RAISE EXCEPTION 'contact_identities table is missing — migration 086 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contact_identities'
      AND column_name IN ('account_id', 'contact_id', 'kind', 'value', 'created_at')
  ) <> 5 THEN
    RAISE EXCEPTION 'contact_identities columns are missing — migration 086 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_identities'::regclass
      AND conname = 'contact_identities_account_kind_value_key'
      AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'contact_identities UNIQUE(account_id, kind, value) is missing — migration 086';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_identities'::regclass
      AND conname = 'contact_identities_contact_account_fkey'
      AND contype = 'f'
      AND confrelid = 'public.contacts'::regclass
  ) THEN
    RAISE EXCEPTION 'contact_identities account-scoped contact FK is missing — migration 086';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_identities'::regclass
      AND conname = 'contact_identities_kind_check'
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%jid%'
      AND pg_get_constraintdef(oid) LIKE '%lid%'
      AND pg_get_constraintdef(oid) LIKE '%phone%'
      AND pg_get_constraintdef(oid) NOT LIKE '%bsuid%'
  ) THEN
    RAISE EXCEPTION 'contact_identities kind CHECK still allows bsuid — migration 097 did not apply';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.contact_identities'::regclass) THEN
    RAISE EXCEPTION 'contact_identities has RLS disabled — migration 086';
  END IF;
  IF (SELECT COUNT(*) FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'contact_identities') < 4 THEN
    RAISE EXCEPTION 'contact_identities RLS policies are missing — migration 086';
  END IF;
  IF to_regclass('public.contact_lid_mappings') IS NULL THEN
    RAISE EXCEPTION 'contact_lid_mappings table is missing — migration 086 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_lid_mappings'::regclass
      AND conname = 'contact_lid_mappings_account_lid_key' AND contype = 'u'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_lid_mappings'::regclass
      AND conname = 'contact_lid_mappings_account_pn_key' AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'contact_lid_mappings unique constraints are missing — migration 086';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.contact_lid_mappings'::regclass) THEN
    RAISE EXCEPTION 'contact_lid_mappings has RLS disabled — migration 086';
  END IF;
  IF has_table_privilege('authenticated', 'public.contact_lid_mappings', 'SELECT')
     OR has_table_privilege('anon', 'public.contact_lid_mappings', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.contact_lid_mappings', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.contact_lid_mappings', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.contact_lid_mappings', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.contact_lid_mappings', 'DELETE') THEN
    RAISE EXCEPTION 'contact_lid_mappings grants are wrong — migration 086';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.contacts'::regclass
      AND tgname = 'sync_contact_identity_rows'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'contacts identity sync trigger is missing — migration 086';
  END IF;
  IF to_regprocedure('public.merge_contacts(uuid,uuid,uuid)') IS NULL
     OR to_regprocedure('public.record_contact_lid_mapping(uuid,text,text)') IS NULL
     OR to_regprocedure('public.canonical_contact_identity(text,text)') IS NULL
     OR to_regprocedure('public.is_placeholder_contact_name(text,text,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'contact identity RPC/helper functions are missing — migration 086/097';
  END IF;
  IF to_regprocedure('public.is_placeholder_contact_name(text,text,text,text,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION '6-arg is_placeholder_contact_name still exists — migration 097 did not apply';
  END IF;
  IF public.canonical_contact_identity('bsuid', 'US.1234567890') IS NOT NULL THEN
    RAISE EXCEPTION 'canonical_contact_identity still accepts bsuid — migration 097 did not apply';
  END IF;
  IF has_function_privilege('anon', 'public.merge_contacts(uuid,uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.merge_contacts(uuid,uuid,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.merge_contacts(uuid,uuid,uuid)', 'EXECUTE')
     OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.merge_contacts(uuid,uuid,uuid)'::regprocedure)
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
       WHERE oid = 'public.merge_contacts(uuid,uuid,uuid)'::regprocedure
         AND 'search_path=public' = ANY(proconfig)
     ) THEN
    RAISE EXCEPTION 'merge_contacts definer/grant settings are wrong — migration 086';
  END IF;
  IF has_function_privilege('anon', 'public.record_contact_lid_mapping(uuid,text,text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.record_contact_lid_mapping(uuid,text,text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.record_contact_lid_mapping(uuid,text,text)', 'EXECUTE')
     OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.record_contact_lid_mapping(uuid,text,text)'::regprocedure)
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
       WHERE oid = 'public.record_contact_lid_mapping(uuid,text,text)'::regprocedure
         AND 'search_path=public' = ANY(proconfig)
     ) THEN
    RAISE EXCEPTION 'record_contact_lid_mapping definer/grant settings are wrong — migration 086';
  END IF;

  -- 088: durable inbound events, persisted message cache, pending reactions.
  IF to_regclass('public.whatsapp_inbound_events') IS NULL
     OR to_regclass('public.whatsapp_message_cache') IS NULL
     OR to_regclass('public.whatsapp_pending_reactions') IS NULL THEN
    RAISE EXCEPTION
      'whatsapp_inbound_events/message_cache/pending_reactions are missing — migration 088 did not apply';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_inbound_events'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_message_cache'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_pending_reactions'::regclass) THEN
    RAISE EXCEPTION
      'whatsapp inbound reliability tables have RLS disabled — migration 088 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public.whatsapp_inbound_events',
      'public.whatsapp_message_cache',
      'public.whatsapp_pending_reactions'
    ]::regclass[]) AS t(tbl)
    WHERE has_table_privilege('anon', t.tbl, 'SELECT')
       OR has_table_privilege('authenticated', t.tbl, 'SELECT')
       OR has_table_privilege('authenticated', t.tbl, 'INSERT')
       OR has_table_privilege('authenticated', t.tbl, 'UPDATE')
       OR has_table_privilege('authenticated', t.tbl, 'DELETE')
       OR NOT has_table_privilege('service_role', t.tbl, 'SELECT')
       OR NOT has_table_privilege('service_role', t.tbl, 'INSERT')
       OR NOT has_table_privilege('service_role', t.tbl, 'UPDATE')
       OR NOT has_table_privilege('service_role', t.tbl, 'DELETE')
  ) THEN
    RAISE EXCEPTION
      'whatsapp inbound reliability table grants are wrong — migration 088 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_inbound_events'
      AND column_name IN (
        'id', 'seq', 'account_id', 'event_type', 'dedupe_key', 'chat_key',
        'payload', 'status', 'attempts', 'max_attempts', 'available_at',
        'lease_owner', 'lease_until', 'last_error', 'created_at',
        'processed_at', 'updated_at'
      )
  ) <> 17 THEN
    RAISE EXCEPTION
      'whatsapp_inbound_events is missing columns — migration 088 did not apply';
  END IF;
  IF coalesce(pg_get_constraintdef(
       (SELECT oid FROM pg_constraint
        WHERE conname = 'whatsapp_inbound_events_status_check'
          AND conrelid = 'public.whatsapp_inbound_events'::regclass)
     ), '') NOT LIKE '%dead_letter%' THEN
    RAISE EXCEPTION
      'whatsapp_inbound_events_status_check is missing dead_letter — migration 088 did not apply';
  END IF;
  IF to_regclass('public.whatsapp_inbound_events_dedupe_key_key') IS NULL
     OR to_regclass('public.idx_whatsapp_inbound_events_seq') IS NULL THEN
    RAISE EXCEPTION
      'whatsapp_inbound_events dedupe/seq indexes are missing — migration 088 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class WHERE oid = 'public.whatsapp_inbound_events_seq'::regclass
  ) OR NOT has_sequence_privilege(
    'service_role', 'public.whatsapp_inbound_events_seq', 'USAGE'
  ) OR has_sequence_privilege(
    'anon', 'public.whatsapp_inbound_events_seq', 'USAGE'
  ) OR has_sequence_privilege(
    'authenticated', 'public.whatsapp_inbound_events_seq', 'USAGE'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_inbound_events_seq is missing or its grants are wrong — migration 088 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_message_cache'
      AND column_name IN (
        'id', 'account_id', 'message_id', 'remote_jid', 'payload',
        'payload_bytes', 'created_at', 'expires_at'
      )
  ) <> 8 THEN
    RAISE EXCEPTION
      'whatsapp_message_cache is missing columns — migration 088 did not apply';
  END IF;
  IF to_regclass('public.whatsapp_message_cache_account_id_message_id_key') IS NULL
     OR to_regclass('public.idx_whatsapp_message_cache_expires') IS NULL THEN
    RAISE EXCEPTION
      'whatsapp_message_cache unique/expiry indexes are missing — migration 088 did not apply';
  END IF;
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_pending_reactions'
      AND column_name IN (
        'id', 'account_id', 'conversation_id', 'contact_id', 'chat_jid',
        'sender_jid', 'target_message_id', 'provider_message_id', 'emoji',
        'payload', 'created_at', 'expires_at'
      )
  ) <> 12 THEN
    RAISE EXCEPTION
      'whatsapp_pending_reactions is missing columns — migration 088 did not apply';
  END IF;
  IF to_regclass('public.idx_whatsapp_pending_reactions_target') IS NULL
     OR to_regclass('public.idx_whatsapp_pending_reactions_expires') IS NULL THEN
    RAISE EXCEPTION
      'whatsapp_pending_reactions indexes are missing — migration 088 did not apply';
  END IF;
  IF to_regprocedure('public.claim_whatsapp_inbound_events(text,integer,integer)') IS NULL
     OR to_regprocedure('public.complete_whatsapp_inbound_event(uuid,text,text,text,integer)') IS NULL
     OR to_regprocedure('public.release_whatsapp_inbound_event(uuid,text,text)') IS NULL
     OR to_regprocedure('public.cleanup_whatsapp_inbound_events(integer,integer,integer)') IS NULL
     OR to_regprocedure('public.cleanup_whatsapp_message_cache(integer,bigint)') IS NULL THEN
    RAISE EXCEPTION
      'whatsapp inbound reliability RPCs are missing — migration 088 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM unnest(ARRAY[
      'public.claim_whatsapp_inbound_events(text,integer,integer)',
      'public.complete_whatsapp_inbound_event(uuid,text,text,text,integer)',
      'public.release_whatsapp_inbound_event(uuid,text,text)',
      'public.cleanup_whatsapp_inbound_events(integer,integer,integer)',
      'public.cleanup_whatsapp_message_cache(integer,bigint)'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
       OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
       OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = f.fn)
       OR NOT EXISTS (
         SELECT 1 FROM pg_proc WHERE oid = f.fn
           AND 'search_path=public' = ANY(proconfig)
       )
  ) THEN
    RAISE EXCEPTION
      'whatsapp inbound reliability RPC grants/definer settings are wrong — migration 088';
  END IF;

  -- 089: multi-part template key/id persistence.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'whatsapp_message_parts'
      AND data_type = 'jsonb'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'broadcast_recipients'
      AND column_name = 'whatsapp_message_ids'
      AND data_type = 'jsonb'
  ) THEN
    RAISE EXCEPTION
      'messages.whatsapp_message_parts / broadcast_recipients.whatsapp_message_ids missing — migration 089 did not apply';
  END IF;
  IF to_regclass('public.idx_messages_whatsapp_message_parts') IS NULL
     OR to_regclass('public.idx_broadcast_recipients_message_ids') IS NULL THEN
    RAISE EXCEPTION
      'multi-part message key indexes missing — migration 089 did not apply';
  END IF;
  IF coalesce(
       pg_get_functiondef(
         'public.complete_whatsapp_outbound_queue_broadcast(uuid,text,text,jsonb,text,timestamptz,uuid,uuid,uuid,text)'::regprocedure
       ),
       ''
     ) NOT LIKE '%whatsapp_message_ids%' THEN
    RAISE EXCEPTION
      'complete_whatsapp_outbound_queue_broadcast does not persist all part ids — migration 089 did not apply';
  END IF;

  -- 092/094: dashboard_overview counts cancelled broadcasts in the
  -- delivered/read KPIs and derives setup connectivity from the Baileys
  -- session only.
  IF pg_get_functiondef('public.dashboard_overview(integer,text)'::regprocedure)
       NOT LIKE '%status IN (''sending'', ''sent'', ''cancelled'')%' THEN
    RAISE EXCEPTION
      'dashboard_overview broadcast KPIs do not include cancelled — migration 092 did not apply';
  END IF;
  IF pg_get_functiondef('public.dashboard_overview(integer,text)'::regprocedure)
       NOT LIKE '%whatsapp_sessions%'
     OR pg_get_functiondef('public.dashboard_overview(integer,text)'::regprocedure)
       LIKE '%provider%' THEN
    RAISE EXCEPTION
      'dashboard_overview setup connectivity is not Baileys-session-only — migration 094 did not apply';
  END IF;

  -- 093: resolved template text-header persistence.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'template_header_text'
      AND data_type = 'text'
  ) THEN
    RAISE EXCEPTION
      'messages.template_header_text is missing — migration 093 did not apply';
  END IF;

  -- 095: broadcast messages in the contact's inbox history (columns,
  -- one-row-per-recipient unique index, same-account link trigger).
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'broadcast_id'
      AND data_type = 'uuid'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name = 'broadcast_recipient_id'
      AND data_type = 'uuid'
  ) THEN
    RAISE EXCEPTION
      'messages.broadcast_id / broadcast_recipient_id missing — migration 095 did not apply';
  END IF;
  IF to_regclass('public.idx_messages_broadcast_recipient') IS NULL
     OR to_regclass('public.idx_messages_broadcast') IS NULL THEN
    RAISE EXCEPTION
      'broadcast message indexes missing — migration 095 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'messages_broadcast_same_account'
      AND tgrelid = 'public.messages'::regclass
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION
      'messages_broadcast_same_account trigger is missing — migration 095 did not apply';
  END IF;
  IF has_function_privilege(
       'anon',
       'public.record_broadcast_message(uuid,uuid,uuid,text,jsonb,jsonb,jsonb)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'authenticated',
       'public.record_broadcast_message(uuid,uuid,uuid,text,jsonb,jsonb,jsonb)',
       'EXECUTE'
     )
     OR NOT has_function_privilege(
       'service_role',
       'public.record_broadcast_message(uuid,uuid,uuid,text,jsonb,jsonb,jsonb)',
       'EXECUTE'
     )
     OR NOT (
       SELECT prosecdef FROM pg_proc
       WHERE oid = 'public.record_broadcast_message(uuid,uuid,uuid,text,jsonb,jsonb,jsonb)'::regprocedure
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
       WHERE oid = 'public.record_broadcast_message(uuid,uuid,uuid,text,jsonb,jsonb,jsonb)'::regprocedure
         AND 'search_path=public' = ANY(proconfig)
     ) THEN
    RAISE EXCEPTION
      'record_broadcast_message definer/grant settings are wrong — migration 095';
  END IF;

  -- 096: message-cache retention (key metadata columns + write-time caps RPC).
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_message_cache'
      AND column_name = 'from_me'
      AND data_type = 'boolean'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_message_cache'
      AND column_name = 'participant'
      AND data_type = 'text'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_message_cache.from_me / participant missing — migration 096 did not apply';
  END IF;
  IF has_function_privilege(
       'anon',
       'public.put_whatsapp_message_cache(uuid,text,text,boolean,text,text,integer,timestamptz,timestamptz,integer,bigint)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'authenticated',
       'public.put_whatsapp_message_cache(uuid,text,text,boolean,text,text,integer,timestamptz,timestamptz,integer,bigint)',
       'EXECUTE'
     )
     OR NOT has_function_privilege(
       'service_role',
       'public.put_whatsapp_message_cache(uuid,text,text,boolean,text,text,integer,timestamptz,timestamptz,integer,bigint)',
       'EXECUTE'
     )
     OR NOT (
       SELECT prosecdef FROM pg_proc
       WHERE oid = 'public.put_whatsapp_message_cache(uuid,text,text,boolean,text,text,integer,timestamptz,timestamptz,integer,bigint)'::regprocedure
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
       WHERE oid = 'public.put_whatsapp_message_cache(uuid,text,text,boolean,text,text,integer,timestamptz,timestamptz,integer,bigint)'::regprocedure
         AND 'search_path=public' = ANY(proconfig)
     ) THEN
    RAISE EXCEPTION
      'put_whatsapp_message_cache definer/grant settings are wrong — migration 096';
  END IF;

  -- 098: ordered-pagination composite indexes exist; superseded ones are gone.
  IF to_regclass('public.idx_messages_conversation_created_id') IS NULL
     OR to_regclass('public.idx_conversations_account_created_id') IS NULL
     OR to_regclass('public.idx_contacts_account_created_id') IS NULL
     OR to_regclass('public.idx_broadcasts_account_created_id') IS NULL THEN
    RAISE EXCEPTION
      'performance indexes missing — migration 098 did not apply';
  END IF;
  IF to_regclass('public.idx_messages_conversation') IS NOT NULL
     OR to_regclass('public.idx_messages_conversation_created') IS NOT NULL
     OR to_regclass('public.idx_conversations_account_created') IS NOT NULL
     OR to_regclass('public.idx_conversations_account_last_message') IS NOT NULL THEN
    RAISE EXCEPTION
      'superseded indexes still exist — migration 098 did not apply';
  END IF;

  -- Migration 099 removes historical terminal media/interactive rows and
  -- validates the narrowed queue kind CHECK on every database.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_outbound_queue_kind_check'
      AND conrelid = 'public.whatsapp_outbound_queue'::regclass
      AND convalidated
  ) THEN
    RAISE EXCEPTION
      'whatsapp_outbound_queue_kind_check is not validated — migration 099 did not apply';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_outbound_queue
    WHERE kind NOT IN ('text', 'template', 'reaction')
  ) THEN
    RAISE EXCEPTION
      'legacy media/interactive queue rows still exist — migration 099 did not apply';
  END IF;

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
