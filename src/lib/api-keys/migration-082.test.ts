import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('migration 082 — hide api_keys.key_hash', () => {
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/082_hide_api_key_hashes.sql'),
    'utf8'
  );

  it('revokes table-level SELECT and grants only safe columns to authenticated', () => {
    expect(sql).toMatch(
      /REVOKE SELECT ON TABLE public\.api_keys FROM anon, authenticated;/
    );
    const grant = sql.match(
      /GRANT SELECT \(([\s\S]*?)\) ON TABLE public\.api_keys TO authenticated;/
    );
    expect(grant).toBeTruthy();
    const columns = grant![1];
    expect(columns).toMatch(/\bkey_prefix\b/);
    expect(columns).toMatch(/\bscopes\b/);
    expect(columns).not.toMatch(/\bkey_hash\b/);
  });
});
