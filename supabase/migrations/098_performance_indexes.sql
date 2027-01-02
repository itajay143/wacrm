-- 098_performance_indexes.sql
-- Phase 23.4: index-only ordered scans for the hot list/pagination paths,
-- and removal of indexes fully covered by the new composites.
--
-- Every query below is ordered by (created_at DESC, id DESC) with a
-- LIMIT (keyset pagination). A composite index on the equality column
-- plus both ordering columns lets Postgres walk the index in order and
-- stop after LIMIT rows — no sort, no reading the whole account slice.

-- Inbox thread + older-message pages + GET /api/v1/conversations/:id/messages:
--   WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT n
CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id
  ON public.messages (conversation_id, created_at DESC, id DESC);

-- GET /api/v1/conversations:
--   WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT n
CREATE INDEX IF NOT EXISTS idx_conversations_account_created_id
  ON public.conversations (account_id, created_at DESC, id DESC);

-- GET /api/v1/contacts:
--   WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT n
CREATE INDEX IF NOT EXISTS idx_contacts_account_created_id
  ON public.contacts (account_id, created_at DESC, id DESC);

-- Dashboard broadcasts list:
--   WHERE account_id = ? ORDER BY created_at DESC, id DESC
CREATE INDEX IF NOT EXISTS idx_broadcasts_account_created_id
  ON public.broadcasts (account_id, created_at DESC, id DESC);

-- Note: deliberately NO index on conversations.last_message_at. Every
-- message insert triggers an UPDATE of its conversation row
-- (track_conversation_message_times); indexing that column would
-- disqualify HOT updates and add an index write per message. The inbox
-- list index use is covered by explicitly filtering account_id.

-- Drop indexes now strictly covered by the composites above (same
-- leading columns): every query they served can use the new index, and
-- each dropped index saves a btree write on every message/conversation
-- insert.
DROP INDEX IF EXISTS public.idx_messages_conversation;
DROP INDEX IF EXISTS public.idx_messages_conversation_created;
DROP INDEX IF EXISTS public.idx_conversations_account_created;
