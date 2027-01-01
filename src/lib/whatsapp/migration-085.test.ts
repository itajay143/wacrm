import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8');

describe('migration 085 — queue links and kinds', () => {
  const sql = read('supabase/migrations/085_whatsapp_outbound_queue_links_kinds.sql');

  it('fails non-terminal rows with unsupported kinds before narrowing the check', () => {
    const failIndex = sql.indexOf("SET status = 'failed'");
    const narrowIndex = sql.indexOf('CHECK (kind IN (\'text\', \'template\', \'reaction\'))');
    expect(failIndex).toBeGreaterThan(-1);
    expect(narrowIndex).toBeGreaterThan(failIndex);
    expect(sql).toMatch(
      /WHERE kind NOT IN \('text', 'template', 'reaction'\)\s+AND status IN \('queued', 'processing'\);/
    );
  });

  it('adds the narrowed kind constraint NOT VALID and validates only when clean', () => {
    expect(sql).toMatch(
      /ADD CONSTRAINT whatsapp_outbound_queue_kind_check\s+CHECK \(kind IN \('text', 'template', 'reaction'\)\) NOT VALID;/
    );
    expect(sql).not.toMatch(
      /CHECK \(kind IN \('text', 'media', 'template', 'interactive', 'reaction'\)\)/
    );
    expect(sql).toMatch(/VALIDATE CONSTRAINT whatsapp_outbound_queue_kind_check;/);
    expect(sql).toMatch(
      /IF NOT EXISTS \(\s*SELECT 1\s+FROM public\.whatsapp_outbound_queue\s+WHERE kind NOT IN \('text', 'template', 'reaction'\)\s*\) THEN\s+ALTER TABLE public\.whatsapp_outbound_queue\s+VALIDATE CONSTRAINT whatsapp_outbound_queue_kind_check;/
    );
  });

  it('scopes the broadcast link with a composite foreign key', () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_broadcasts_id_account\s+ON public\.broadcasts \(id, account_id\);/
    );
    expect(sql).toMatch(
      /ADD CONSTRAINT whatsapp_outbound_queue_broadcast_id_fkey\s+FOREIGN KEY \(broadcast_id, account_id\)\s+REFERENCES public\.broadcasts \(id, account_id\)\s+ON DELETE SET NULL \(broadcast_id\);/
    );
  });

  it('enforces same-account broadcast and recipient links with a trigger', () => {
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.enforce_whatsapp_outbound_queue_links\(\)\s+RETURNS TRIGGER\s+LANGUAGE plpgsql\s+SECURITY DEFINER/
    );
    expect(sql).toMatch(
      /CREATE TRIGGER whatsapp_outbound_queue_links_same_account\s+BEFORE INSERT OR UPDATE OF account_id, broadcast_id, recipient_id\s+ON public\.whatsapp_outbound_queue\s+FOR EACH ROW EXECUTE FUNCTION public\.enforce_whatsapp_outbound_queue_links\(\);/
    );
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.enforce_whatsapp_outbound_queue_links\(\) FROM PUBLIC, anon, authenticated;/
    );
  });

  it('is asserted by verify-schema and exercised by the CI SQL checks', () => {
    const verify = read('supabase/ci/verify-schema.sql');
    expect(verify).toContain('idx_broadcasts_id_account');
    expect(verify).toContain('whatsapp_outbound_queue_links_same_account');
    expect(verify).toContain('enforce_whatsapp_outbound_queue_links()');
    expect(verify).toContain('migration 085 did not apply');

    const links = read('supabase/ci/cross-account-links-checks.sql');
    expect(links).toContain('unsupported media kind');
    expect(links).toContain('another account\'\'s broadcast');
    expect(links).toContain('another account\'\'s recipient');
    expect(links).toContain('deleting a broadcast left its queue row pointing at it');

    const tenant = read('supabase/ci/tenant-write-checks.sql');
    for (const table of [
      'whatsapp_sessions',
      'whatsapp_session_commands',
      'whatsapp_outbound_queue',
      'whatsapp_auth_creds',
      'whatsapp_auth_keys',
    ]) {
      expect(tenant).toContain(`'${table}'`);
    }
  });
});
