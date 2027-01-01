import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Write = {
  kind: 'insert' | 'update' | 'delete';
  table: string;
  row?: Record<string, unknown>;
  filters: [string, string, unknown][];
};

const writes: Write[] = [];
let existingTemplate: Record<string, unknown> | null = null;
let configRow: Record<string, unknown> = { provider: 'baileys' };

const meta = vi.hoisted(() => ({
  submitMessageTemplate: vi.fn(async () => ({ id: 'meta-1', status: 'PENDING' })),
  editMessageTemplate: vi.fn(async () => ({})),
  deleteMessageTemplate: vi.fn(async () => ({})),
}));
vi.mock('@/lib/whatsapp/meta-api', () => meta);

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'token'),
}));

vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: vi.fn(async () => undefined),
}));

function makeSupabaseMock() {
  function builder(table: string) {
    let write: Write | null = null;
    const result = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: 'acct-1', account_role: 'admin' }, error: null };
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null };
        case 'whatsapp_config':
          return { data: configRow, error: null };
        case 'message_templates':
          return { data: existingTemplate, error: null };
        default:
          return { data: null, error: null };
      }
    };
    const b: Record<string, unknown> = {};
    b.select = vi.fn(() => b);
    for (const op of ['eq', 'is', 'in', 'order', 'limit']) {
      b[op] = vi.fn((column: string, value: unknown) => {
        write?.filters.push([op, column, value]);
        return b;
      });
    }
    for (const kind of ['insert', 'update'] as const) {
      b[kind] = vi.fn((row: Record<string, unknown>) => {
        write = { kind, table, row, filters: [] };
        writes.push(write);
        return b;
      });
    }
    b.delete = vi.fn(() => {
      write = { kind: 'delete', table, filters: [] };
      writes.push(write);
      return b;
    });
    b.single = vi.fn(async () => {
      if (write && table === 'message_templates') {
        return {
          data: { id: 'tpl-new', ...(write.row ?? {}) },
          error: null,
        };
      }
      return result();
    });
    b.maybeSingle = vi.fn(async () => result());
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve(write ? { data: null, error: null } : result());
    return b;
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } }, error: null })),
    },
    from: vi.fn((table: string) => builder(table)),
  };
}

let supabaseMock = makeSupabaseMock();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => supabaseMock }));

import { POST as submitTemplate } from './submit/route';
import { PATCH as patchTemplate, DELETE as deleteTemplate } from './[id]/route';
import { POST as syncTemplates } from './sync/route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const TEMPLATE_ID = '3f1c9d2e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';

function submit(body: Record<string, unknown> = {}) {
  return submitTemplate(
    new Request('http://localhost/api/whatsapp/templates/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'promo_local',
        category: 'Marketing',
        language: 'en_US',
        body_text: 'Hello {{1}}',
        ...body,
      }),
    }),
  );
}

function patch(body: Record<string, unknown> = {}) {
  return patchTemplate(
    new Request(`http://localhost/api/whatsapp/templates/${TEMPLATE_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'promo_local',
        category: 'Marketing',
        language: 'en_US',
        body_text: 'Updated {{1}}',
        ...body,
      }),
    }),
    { params: Promise.resolve({ id: TEMPLATE_ID }) },
  );
}

function del() {
  return deleteTemplate(
    new Request(`http://localhost/api/whatsapp/templates/${TEMPLATE_ID}`, {
      method: 'DELETE',
    }),
    { params: Promise.resolve({ id: TEMPLATE_ID }) },
  );
}

beforeEach(() => {
  __resetRateLimitForTests();
  writes.length = 0;
  existingTemplate = null;
  configRow = { provider: 'baileys' };
  meta.submitMessageTemplate.mockClear();
  meta.editMessageTemplate.mockClear();
  meta.deleteMessageTemplate.mockClear();
  supabaseMock = makeSupabaseMock();
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('POST /api/whatsapp/templates/submit — local (Baileys) mode', () => {
  it('saves a local template as active without calling Meta', async () => {
    const res = await submit();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, local: true, dry_run: false });
    expect(meta.submitMessageTemplate).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe('insert');
    expect(writes[0].row).toMatchObject({
      account_id: 'acct-1',
      user_id: 'user-1',
      name: 'promo_local',
      status: 'APPROVED',
      source: 'local',
      meta_template_id: null,
      submission_error: null,
      last_submitted_at: null,
    });
  });

  it('accepts the Authentication category locally', async () => {
    const res = await submit({ category: 'Authentication' });
    expect(res.status).toBe(200);
    expect(writes[0].row).toMatchObject({ category: 'Authentication' });
  });

  it('drops Meta-review-only requirements (sample values, URL example)', async () => {
    const res = await submit({
      body_text: 'Hello {{1}}',
      header_type: 'image',
      header_media_url: 'https://cdn.example.com/promo.png',
      buttons: [
        { type: 'URL', text: 'Open', url: 'https://acme.test/{{1}}' },
      ],
    });
    expect(res.status).toBe(200);
    expect(meta.submitMessageTemplate).not.toHaveBeenCalled();
  });

  it('requires a media URL (not a Meta upload handle) for local media headers', async () => {
    const res = await submit({
      header_type: 'image',
      header_handle: '4::handle',
    });
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.error).toContain('media URL');
    expect(writes).toHaveLength(0);
  });

  it('still enforces product limits (body length, button count)', async () => {
    const tooLong = await submit({ body_text: 'x'.repeat(1025) });
    expect(tooLong.status).toBe(400);

    const tooManyButtons = await submit({
      buttons: Array.from({ length: 11 }, () => ({
        type: 'QUICK_REPLY',
        text: 'Yes',
      })),
    });
    expect(tooManyButtons.status).toBe(400);
    expect(writes).toHaveLength(0);
  });

  it('refuses a duplicate name + language', async () => {
    existingTemplate = {
      id: 'tpl-existing',
      status: 'APPROVED',
      meta_template_id: null,
      source: 'local',
    };
    const res = await submit();
    expect(res.status).toBe(409);
    expect(writes).toHaveLength(0);
  });

  it('keeps Cloud API behavior identical for provider=cloud_api', async () => {
    configRow = { provider: 'cloud_api', waba_id: 'waba-1', access_token: 'enc' };
    const res = await submit({
      body_text: 'Hello {{1}}',
      sample_values: { body: ['Ann'] },
    });
    expect(res.status).toBe(200);
    expect(meta.submitMessageTemplate).toHaveBeenCalledTimes(1);
    expect(writes[0].row).not.toHaveProperty('source');
    expect(writes[0].row).toMatchObject({
      status: 'PENDING',
      meta_template_id: 'meta-1',
    });
  });
});

describe('PATCH/DELETE /api/whatsapp/templates/[id] — local (Baileys) mode', () => {
  beforeEach(() => {
    existingTemplate = {
      id: TEMPLATE_ID,
      name: 'promo_local',
      status: 'APPROVED',
      category: 'Marketing',
      meta_template_id: null,
      language: 'en_US',
      source: 'local',
    };
  });

  it('edits a local template in place without Meta and keeps it active', async () => {
    const res = await patch({ category: 'Utility', body_text: 'Updated {{1}}' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, local: true, dry_run: false });
    expect(meta.editMessageTemplate).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe('update');
    expect(writes[0].row).toMatchObject({
      category: 'Utility',
      status: 'APPROVED',
      source: 'local',
      meta_template_id: null,
    });
  });

  it('deletes a local template locally without calling Meta', async () => {
    const res = await del();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, local: true });
    expect(meta.deleteMessageTemplate).not.toHaveBeenCalled();
    expect(writes.some((w) => w.kind === 'delete')).toBe(true);
  });

  it('still routes Cloud API templates through Meta', async () => {
    configRow = {
      provider: 'cloud_api',
      waba_id: 'waba-1',
      access_token: 'enc',
    };
    existingTemplate = {
      ...existingTemplate,
      meta_template_id: 'meta-1',
      source: 'meta',
    };
    const res = await patch({ sample_values: { body: ['Ann'] } });
    expect(res.status).toBe(200);
    expect(meta.editMessageTemplate).toHaveBeenCalledTimes(1);
    expect(writes[0].row).toMatchObject({ status: 'PENDING' });
  });
});

describe('POST /api/whatsapp/templates/sync — local (Baileys) mode', () => {
  it('is a no-op and never calls Meta', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await syncTemplates();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      skipped: true,
      local: true,
      total: 0,
      inserted: 0,
      updated: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });
});
