-- ============================================================
-- 085_whatsapp_outbound_queue_links_kinds
--
-- Hardens the Phase 2 outbound queue schema:
--
-- 1. Kinds: the worker dispatches only `text`, `template` and
--    `reaction` rows. Migration 078's check constraint also allowed
--    `media` and `interactive`, which the worker always failed as
--    unsupported (wasting retries/attempts). Non-terminal rows with an
--    unsupported kind are failed first; the constraint now allows only
--    the implemented kinds. It is added NOT VALID and then validated
--    when no historical terminal row violates it, so old sent/failed
--    media/interactive rows stay readable and are never re-sent.
--
-- 2. Same-account links: `broadcast_id` / `recipient_id` had plain
--    FKs, so a queue row could point at another account's broadcast or
--    recipient. A composite FK
--    `(broadcast_id, account_id) -> broadcasts(id, account_id)` and a
--    BEFORE INSERT/UPDATE trigger enforcing that `recipient_id` belongs
--    to the row's account and broadcast close that cross-tenant hole.
--    Mismatched historical rows are failed (if non-terminal) and
--    unlinked before the constraints are added.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- 1. Unsupported queue kinds -----------------------------------------

UPDATE public.whatsapp_outbound_queue
SET status = 'failed',
    error = COALESCE(error, 'Unsupported queue kind: ' || kind),
    lease_owner = NULL,
    lease_until = NULL,
    updated_at = NOW()
WHERE kind NOT IN ('text', 'template', 'reaction')
  AND status IN ('queued', 'processing');

ALTER TABLE public.whatsapp_outbound_queue
  DROP CONSTRAINT IF EXISTS whatsapp_outbound_queue_kind_check;

ALTER TABLE public.whatsapp_outbound_queue
  ADD CONSTRAINT whatsapp_outbound_queue_kind_check
  CHECK (kind IN ('text', 'template', 'reaction')) NOT VALID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.whatsapp_outbound_queue
    WHERE kind NOT IN ('text', 'template', 'reaction')
  ) THEN
    ALTER TABLE public.whatsapp_outbound_queue
      VALIDATE CONSTRAINT whatsapp_outbound_queue_kind_check;
  END IF;
END $$;

-- 2. Cross-account broadcast/recipient links -------------------------

UPDATE public.whatsapp_outbound_queue q
SET status = 'failed',
    error = COALESCE(q.error, 'Queue row links to another account''s broadcast'),
    lease_owner = NULL,
    lease_until = NULL,
    updated_at = NOW()
WHERE q.status IN ('queued', 'processing')
  AND (
    (
      q.broadcast_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.broadcasts b
        WHERE b.id = q.broadcast_id
          AND b.account_id = q.account_id
      )
    )
    OR (
      q.recipient_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.broadcast_recipients r
        JOIN public.broadcasts b ON b.id = r.broadcast_id
        WHERE r.id = q.recipient_id
          AND b.account_id = q.account_id
          AND (q.broadcast_id IS NULL OR r.broadcast_id = q.broadcast_id)
      )
    )
  );

UPDATE public.whatsapp_outbound_queue q
SET broadcast_id = NULL,
    recipient_id = NULL
WHERE (
    q.broadcast_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.broadcasts b
      WHERE b.id = q.broadcast_id
        AND b.account_id = q.account_id
    )
  )
  OR (
    q.recipient_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM public.broadcast_recipients r
      JOIN public.broadcasts b ON b.id = r.broadcast_id
      WHERE r.id = q.recipient_id
        AND b.account_id = q.account_id
        AND (q.broadcast_id IS NULL OR r.broadcast_id = q.broadcast_id)
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_broadcasts_id_account
  ON public.broadcasts (id, account_id);

ALTER TABLE public.whatsapp_outbound_queue
  DROP CONSTRAINT IF EXISTS whatsapp_outbound_queue_broadcast_id_fkey;

ALTER TABLE public.whatsapp_outbound_queue
  ADD CONSTRAINT whatsapp_outbound_queue_broadcast_id_fkey
  FOREIGN KEY (broadcast_id, account_id)
  REFERENCES public.broadcasts (id, account_id)
  ON DELETE SET NULL (broadcast_id);

CREATE OR REPLACE FUNCTION public.enforce_whatsapp_outbound_queue_links()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_broadcast_account UUID;
  v_recipient_broadcast UUID;
BEGIN
  -- Missing parent rows are left to the foreign keys: during a broadcast
  -- delete the ON DELETE SET NULL actions run while the parent is already
  -- gone, and the trigger must not turn that cleanup into an error.
  IF NEW.broadcast_id IS NOT NULL THEN
    SELECT account_id INTO v_broadcast_account
    FROM public.broadcasts
    WHERE id = NEW.broadcast_id;
    IF FOUND AND v_broadcast_account <> NEW.account_id THEN
      RAISE EXCEPTION 'broadcast % does not belong to account %', NEW.broadcast_id, NEW.account_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.recipient_id IS NOT NULL THEN
    SELECT r.broadcast_id, b.account_id
      INTO v_recipient_broadcast, v_broadcast_account
    FROM public.broadcast_recipients r
    JOIN public.broadcasts b ON b.id = r.broadcast_id
    WHERE r.id = NEW.recipient_id;
    IF FOUND THEN
      IF NEW.broadcast_id IS NOT NULL AND v_recipient_broadcast <> NEW.broadcast_id THEN
        RAISE EXCEPTION 'recipient % does not belong to broadcast %', NEW.recipient_id, NEW.broadcast_id
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_broadcast_account <> NEW.account_id THEN
        RAISE EXCEPTION 'recipient % belongs to another account', NEW.recipient_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_whatsapp_outbound_queue_links() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS whatsapp_outbound_queue_links_same_account ON public.whatsapp_outbound_queue;
CREATE TRIGGER whatsapp_outbound_queue_links_same_account
  BEFORE INSERT OR UPDATE OF account_id, broadcast_id, recipient_id
  ON public.whatsapp_outbound_queue
  FOR EACH ROW EXECUTE FUNCTION public.enforce_whatsapp_outbound_queue_links();
