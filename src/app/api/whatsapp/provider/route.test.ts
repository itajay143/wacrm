import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let callerRole: string | null = 'admin';
let signedIn = true;
let configRow: Record<string, unknown> | null = {
  account_id: 'acct-1',
  provider: 'cloud_api',
  enforce_24h_window: true,
};
const configUpdates: Record<string, unknown>[] = [];
const configInserts: Record<string, unknown>[] = [];

function makeSupabaseMock() {
  function builder(table: string) {
    let pendingUpdate: Record<string, unknown> | null = null;
    const filters: [string, unknown][] = [];
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: callerRole
              ? { account_id: 'acct-1', account_role: callerRole }
              : null,
            error: null,
          };
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null };
        case 'whatsapp_config':
          return { data: configRow, error: null };
        default:
          return { data: null, error: null };
      }
    };
    const b: Record<string, unknown> = {};
    b.select = vi.fn(() => b);
    b.eq = vi.fn((col: string, val: unknown) => {
      filters.push([col, val]);
      return b;
    });
    b.update = vi.fn((patch: Record<string, unknown>) => {
      pendingUpdate = patch;
      if (table === 'whatsapp_config') {
        configUpdates.push(patch);
        if (configRow) configRow = { ...configRow, ...patch };
      }
      return b;
    });
    b.insert = vi.fn((row: Record<string, unknown>) => {
      if (table === 'whatsapp_config') {
        configInserts.push(row);
        configRow = { ...row };
      }
      return b;
    });
    b.maybeSingle = vi.fn(async () => result());
    b.single = vi.fn(async () => result());
    b.then = (resolve: (v: { error: null }) => unknown) => {
      void pendingUpdate;
      void filters;
      return resolve({ error: null });
    };
    return b;
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: signedIn ? { id: 'user-1' } : null },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  };
}

let supabaseMock = makeSupabaseMock();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => supabaseMock }));

import { GET, PATCH } from './route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

beforeEach(() => {
  __resetRateLimitForTests();
  callerRole = 'admin';
  signedIn = true;
  configUpdates.length = 0;
  configInserts.length = 0;
  configRow = {
    account_id: 'acct-1',
    provider: 'cloud_api',
    enforce_24h_window: true,
  };
  supabaseMock = makeSupabaseMock();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/whatsapp/provider', () => {
  it('returns the WhatsApp Web view by default', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      provider: 'baileys',
      local_templates: true,
      enforce_24h_window: true,
    });
  });

  it('returns the WhatsApp Web view for a legacy cloud_api row', async () => {
    callerRole = 'viewer';
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      provider: 'baileys',
      local_templates: true,
      enforce_24h_window: true,
    });
  });

  it('reflects the per-account 24h guardrail switch', async () => {
    configRow = {
      account_id: 'acct-1',
      provider: 'baileys',
      enforce_24h_window: false,
    };
    const res = await GET();
    expect((await res.json()).enforce_24h_window).toBe(false);
  });

  it('honours the global WHATSAPP_ENFORCE_24H_WINDOW switch', async () => {
    vi.stubEnv('WHATSAPP_ENFORCE_24H_WINDOW', 'false');
    const res = await GET();
    expect((await res.json()).enforce_24h_window).toBe(false);
  });

  it('falls back to WhatsApp Web defaults when no config exists', async () => {
    configRow = null;
    const res = await GET();
    expect(await res.json()).toEqual({
      provider: 'baileys',
      local_templates: true,
      enforce_24h_window: true,
    });
  });

  it('requires a signed-in user', async () => {
    signedIn = false;
    const res = await GET();
    expect(res.status).toBe(401);
  });
});

describe('PATCH /api/whatsapp/provider', () => {
  function patch(body: unknown) {
    return PATCH(
      new Request('http://localhost/api/whatsapp/provider', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  }

  it('lets an admin toggle the 24h guardrail for a Baileys account', async () => {
    configRow = {
      account_id: 'acct-1',
      provider: 'baileys',
      enforce_24h_window: true,
    };
    const res = await patch({ enforce_24h_window: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enforce_24h_window: false });
    expect(configUpdates).toEqual([{ enforce_24h_window: false }]);
  });

  it('allows disabling the guardrail for a legacy cloud_api config row', async () => {
    const res = await patch({ enforce_24h_window: false });
    expect(res.status).toBe(200);
    expect(configUpdates).toEqual([{ enforce_24h_window: false }]);
  });

  it('creates a config row when toggling the guardrail on a fresh account', async () => {
    configRow = null;
    const res = await patch({ enforce_24h_window: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enforce_24h_window: false });
    expect(configInserts).toEqual([
      {
        account_id: 'acct-1',
        user_id: 'user-1',
        provider: 'baileys',
        status: 'disconnected',
        enforce_24h_window: false,
      },
    ]);
    expect(configUpdates).toHaveLength(0);
  });

  it('rejects non-admin callers', async () => {
    for (const role of ['agent', 'viewer']) {
      callerRole = role;
      const res = await patch({ enforce_24h_window: false });
      expect(res.status).toBe(403);
      expect(configUpdates).toHaveLength(0);
    }
  });

  it('rejects a non-boolean payload', async () => {
    const res = await patch({ enforce_24h_window: 'off' });
    expect(res.status).toBe(400);
    expect(configUpdates).toHaveLength(0);
  });

  it('rejects malformed JSON', async () => {
    const res = await PATCH(
      new Request('http://localhost/api/whatsapp/provider', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: 'not json',
      }),
    );
    expect(res.status).toBe(400);
  });
});
