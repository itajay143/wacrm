import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const migration = readFileSync(
  join(ROOT, 'supabase', 'migrations', '085_broadcast_cancellation.sql'),
  'utf8'
);
const verifySchema = readFileSync(
  join(ROOT, 'supabase', 'ci', 'verify-schema.sql'),
  'utf8'
);

describe('migration 085 — broadcast cancellation schema', () => {
  it('extends broadcasts and broadcast_recipients status constraints with cancelled', () => {
    expect(migration).toContain("ALTER TABLE public.broadcasts\n  DROP CONSTRAINT IF EXISTS broadcasts_status_check");
    expect(migration).toContain(
      "CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'failed', 'cancelled'))"
    );
    expect(migration).toContain(
      "ALTER TABLE public.broadcast_recipients\n  DROP CONSTRAINT IF EXISTS broadcast_recipients_status_check"
    );
    expect(migration).toContain(
      "CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'replied', 'failed', 'cancelled'))"
    );
  });

  it('defines the atomic, account-scoped, idempotent cancel_broadcast RPC', () => {
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.cancel_broadcast(');
    expect(migration).toContain('WHERE b.id = p_broadcast_id\n    AND b.account_id = p_account_id\n  FOR UPDATE;');
    expect(migration).toContain("'already_cancelled'");
    expect(migration).toContain("v_status IN ('sent', 'failed')");
    expect(migration).toContain("AND r.status = 'pending'");
    expect(migration).toContain("AND q.status IN ('queued', 'processing')");
    expect(migration).toContain("status = 'cancelled',\n      delivery_locked_at = NULL");
    expect(migration).toContain(
      'REVOKE ALL ON FUNCTION public.cancel_broadcast(UUID, UUID) FROM PUBLIC, anon, authenticated;'
    );
    expect(migration).toContain(
      'GRANT EXECUTE ON FUNCTION public.cancel_broadcast(UUID, UUID) TO service_role;'
    );
  });

  it('makes the queue claim skip cancelled broadcasts', () => {
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.claim_whatsapp_outbound_queue(');
    expect(migration).toContain(
      "WHERE b.id = q.broadcast_id\n          AND b.status = 'cancelled'"
    );
  });

  it('handles in-flight cancellation in the atomic completion RPC', () => {
    expect(migration).toContain(
      'CREATE OR REPLACE FUNCTION public.complete_whatsapp_outbound_queue_broadcast('
    );
    expect(migration).toContain("AND q.status IN ('processing', 'cancelled')");
    expect(migration).toContain(
      "IF v_row_status = 'cancelled' AND p_status <> 'sent' THEN"
    );
    expect(migration).toContain("WHEN r.status = 'cancelled' AND p_recipient_status = 'failed' THEN r.status");
  });

  it('includes cancelled in dashboard_overview latestBroadcast', () => {
    expect(migration).toContain(
      "WHERE b.account_id = v_account AND b.status IN ('sending', 'sent', 'failed', 'cancelled')"
    );
  });

  it('asserts the new schema in the CI verification script', () => {
    expect(verifySchema).toContain('migration 085 did not apply');
    expect(verifySchema).toContain("to_regprocedure('public.cancel_broadcast(uuid,uuid)')");
    expect(verifySchema).toContain('broadcasts_status_check');
    expect(verifySchema).toContain('broadcast_recipients_status_check');
  });
});
