import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const migration092 = readFileSync(
  join(ROOT, 'supabase', 'migrations', '092_dashboard_overview_cancelled_and_setup.sql'),
  'utf8'
);
const migration094 = readFileSync(
  join(ROOT, 'supabase', 'migrations', '094_whatsapp_cloud_api_removal.sql'),
  'utf8'
);
const migration093 = readFileSync(
  join(ROOT, 'supabase', 'migrations', '093_message_template_header_text.sql'),
  'utf8'
);
const verifySchema = readFileSync(
  join(ROOT, 'supabase', 'ci', 'verify-schema.sql'),
  'utf8'
);

describe('migration 092 — dashboard_overview KPIs + setup connectivity', () => {
  it('includes cancelled broadcasts in all four delivered/read KPI filters', () => {
    const filters = migration092.match(
      /status IN \('sending', 'sent', 'cancelled'\)/g
    );
    expect(filters).toHaveLength(4);
    expect(migration092).not.toContain("status IN ('sending', 'sent')\n");
  });

  it('defines the pre-removal provider-aware setup expression superseded by 094', () => {
    expect(migration092).toContain('LEFT JOIN whatsapp_sessions s');
    expect(migration092).toContain(
      "WHEN COALESCE(c.provider, 'cloud_api') = 'baileys'"
    );
    expect(migration092).toContain("THEN s.status = 'connected'");
    expect(migration092).toContain("ELSE c.status = 'connected'");
    expect(migration092).toContain(
      'REVOKE ALL ON FUNCTION public.dashboard_overview(INTEGER, TEXT) FROM PUBLIC, anon;'
    );
    expect(migration092).toContain(
      'GRANT EXECUTE ON FUNCTION public.dashboard_overview(INTEGER, TEXT) TO authenticated;'
    );
  });

  it('094 replaces dashboard_overview so setup.whatsappConnected reads the Baileys session only', () => {
    expect(migration094).toContain('CREATE OR REPLACE FUNCTION public.dashboard_overview');
    expect(migration094).toContain("LEFT JOIN whatsapp_sessions s ON s.account_id = c.account_id");
    expect(migration094).toContain("s.status = 'connected'");
    const dashboardFn = migration094.slice(
      migration094.indexOf('CREATE OR REPLACE FUNCTION public.dashboard_overview')
    );
    expect(dashboardFn).not.toContain('cloud_api');
    expect(dashboardFn).not.toContain('.provider');
    expect(migration094).toContain(
      'REVOKE ALL ON FUNCTION public.dashboard_overview(INTEGER, TEXT) FROM PUBLIC, anon;'
    );
    expect(migration094).toContain(
      'GRANT EXECUTE ON FUNCTION public.dashboard_overview(INTEGER, TEXT) TO authenticated;'
    );
  });

  it('asserts the 092 behavior in the CI verification script', () => {
    expect(verifySchema).toContain('migration 092 did not apply');
    expect(verifySchema).toContain(
      "status IN (''sending'', ''sent'', ''cancelled'')"
    );
    expect(verifySchema).toContain('whatsapp_sessions');
  });
});

describe('migration 093 — resolved template text header', () => {
  it('adds a nullable messages.template_header_text column idempotently', () => {
    expect(migration093).toContain('ALTER TABLE public.messages');
    expect(migration093).toContain(
      'ADD COLUMN IF NOT EXISTS template_header_text TEXT;'
    );
  });

  it('asserts the column in the CI verification script', () => {
    expect(verifySchema).toContain('migration 093 did not apply');
    expect(verifySchema).toContain("column_name = 'template_header_text'");
  });
});
