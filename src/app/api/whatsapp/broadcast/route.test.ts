import { beforeEach, describe, expect, it, vi } from 'vitest';

let callerRole: string | null = 'agent';
let configRow: Record<string, unknown> | null = null;
let templateRows: Record<string, unknown>[] = [];
let ownedBroadcast: Record<string, unknown> | null = {
  id: 'bc-1',
  account_id: 'acct-1',
};
let ownedRecipientIds: string[] = ['r-1', 'r-2'];

const h = vi.hoisted(() => ({
  enqueueBroadcastRecipients: vi.fn(async () => ({
    enqueued: 1,
    requeued: 0,
    skipped: 0,
  })),
  sendTemplate: vi.fn(async () => ({ providerMessageId: 'wamid.1' })),
  getTransport: vi.fn(),
}));

vi.mock('@/lib/whatsapp/broadcast-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-queue')>();
  return {
    ...actual,
    enqueueBroadcastRecipients: h.enqueueBroadcastRecipients,
  };
});

vi.mock('@/lib/whatsapp/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/transport')>();
  return {
    ...actual,
    getTransport: h.getTransport,
  };
});

function makeSupabaseMock() {
  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => {
      const b: Record<string, unknown> = {};
      const filters: [string, unknown][] = [];
      let inIds: string[] = [];
      b.select = () => b;
      b.eq = (col: string, val: unknown) => {
        filters.push([col, val]);
        return b;
      };
      b.in = (col: string, vals: unknown[]) => {
        if (col === 'id') inIds = vals.filter((v): v is string => typeof v === 'string');
        return b;
      };
      b.maybeSingle = async () => {
        if (table === 'profiles') {
          return {
            data: callerRole
              ? { account_id: 'acct-1', account_role: callerRole }
              : null,
            error: null,
          };
        }
        if (table === 'accounts') {
          return { data: { id: 'acct-1', name: 'Acme' }, error: null };
        }
        if (table === 'broadcasts') {
          const matches =
            ownedBroadcast !== null &&
            filters.every(([col, val]) => ownedBroadcast![col] === val);
          return { data: matches ? ownedBroadcast : null, error: null };
        }
        return { data: null, error: null };
      };
      b.single = async () => {
        if (table === 'whatsapp_config') {
          return { data: configRow, error: null };
        }
        return { data: null, error: null };
      };
      b.then = (resolve: (v: unknown) => unknown) => {
        if (table === 'message_templates') {
          return resolve({ data: templateRows, error: null });
        }
        if (table === 'broadcast_recipients') {
          return resolve({
            data: ownedRecipientIds
              .filter((id) => inIds.includes(id))
              .map((id) => ({ id })),
            error: null,
          });
        }
        return resolve({ data: null, error: null });
      };
      return b;
    }),
  };
}

let supabaseMock = makeSupabaseMock();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => supabaseMock }));

import { POST } from './route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://localhost/api/whatsapp/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

const LOCAL_TEMPLATE = {
  id: 'tpl-1',
  user_id: 'user-1',
  account_id: 'acct-1',
  name: 'promo',
  category: 'Marketing',
  language: 'en_US',
  body_text: 'Hello {{1}}',
  status: 'APPROVED',
  source: 'local',
  created_at: '2027-01-01T00:00:00Z',
};

beforeEach(() => {
  __resetRateLimitForTests();
  callerRole = 'agent';
  configRow = { account_id: 'acct-1', provider: 'baileys' };
  templateRows = [LOCAL_TEMPLATE];
  ownedBroadcast = { id: 'bc-1', account_id: 'acct-1' };
  ownedRecipientIds = ['r-1', 'r-2'];
  h.enqueueBroadcastRecipients.mockClear();
  h.sendTemplate.mockClear();
  h.getTransport.mockReset();
  supabaseMock = makeSupabaseMock();
});

describe('POST /api/whatsapp/broadcast — Baileys queue path', () => {
  it('refuses to enqueue recipients for a cancelled broadcast', async () => {
    ownedBroadcast = { id: 'bc-1', account_id: 'acct-1', status: 'cancelled' };
    const res = await post({
      broadcast_id: 'bc-1',
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ phone: '+14155550123', recipient_id: 'r-1', params: [] }],
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'broadcast_cancelled' });
    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
  });

  it('enqueues valid recipients and reports invalid phones as failed', async () => {
    const res = await post({
      broadcast_id: 'bc-1',
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [
        {
          phone: '+14155550123',
          recipient_id: 'r-1',
          params: ['Ann'],
          messageParams: {
            headerMediaUrl: 'https://cdn.example.com/a.png',
            junk: true,
          },
        },
        { phone: 'not-a-phone', recipient_id: 'r-2', params: [] },
      ],
    });
    const body = await res.json();

    expect(res.status).toBe(202);
    expect(h.getTransport).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      success: true,
      queued: 1,
      total: 2,
      sent: 0,
      failed: 1,
    });
    expect(body.results).toEqual([
      { phone: '+14155550123', status: 'queued' },
      {
        phone: 'not-a-phone',
        status: 'failed',
        error: expect.any(String),
      },
    ]);

    expect(h.enqueueBroadcastRecipients).toHaveBeenCalledTimes(1);
    const [dbArg, input] = h.enqueueBroadcastRecipients.mock.calls[0] as unknown as [
      unknown,
      Record<string, unknown>,
    ];
    expect(dbArg).toBeDefined();
    expect(input).toMatchObject({
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      templateRow: LOCAL_TEMPLATE,
    });
    expect(input.recipients).toEqual([
      {
        recipientRowId: 'r-1',
        phone: '14155550123',
        params: ['Ann'],
        messageParams: { headerMediaUrl: 'https://cdn.example.com/a.png' },
      },
    ]);
  });

  it('rejects a broadcast_id that belongs to another account', async () => {
    ownedBroadcast = null;
    const res = await post({
      broadcast_id: 'bc-victim',
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ phone: '+14155550123', recipient_id: 'r-1', params: [] }],
    });
    expect(res.status).toBe(404);
    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
  });

  it('rejects a recipient_id that does not belong to the broadcast', async () => {
    ownedRecipientIds = ['r-1'];
    const res = await post({
      broadcast_id: 'bc-1',
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ phone: '+14155550123', recipient_id: 'r-victim', params: [] }],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining('recipients') });
    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
  });

  it('rejects recipient_id without a broadcast_id to scope it', async () => {
    const res = await post({
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ phone: '+14155550123', recipient_id: 'r-victim', params: [] }],
    });
    expect(res.status).toBe(400);
    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
  });

  it('requires a local template row for Baileys', async () => {
    templateRows = [];
    const res = await post({
      template_name: 'missing',
      recipients: [{ phone: '+14155550123', params: [] }],
    });
    expect(res.status).toBe(400);
    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
  });

  it('uses local wording for a malformed template row', async () => {
    templateRows = [{ id: 'broken', language: 'en_US', source: 'local' }];
    const res = await post({
      template_name: 'promo',
      recipients: [{ phone: '+14155550123', params: [] }],
    });
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(body.error).toContain('Settings → Templates');
  });

  it('refuses viewers', async () => {
    callerRole = 'viewer';
    const res = await post({
      template_name: 'promo',
      recipients: [{ phone: '+14155550123', params: [] }],
    });
    expect(res.status).toBe(403);
    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
  });
});

describe('POST /api/whatsapp/broadcast — Cloud API path unchanged', () => {
  it('sends inline through the transport for provider=cloud_api', async () => {
    configRow = {
      account_id: 'acct-1',
      provider: 'cloud_api',
      phone_number_id: 'pn-1',
      access_token: 'enc',
    };
    h.getTransport.mockResolvedValue({
      provider: 'cloud_api',
      sendTemplate: h.sendTemplate,
    });
    const res = await post({
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ phone: '+14155550123', params: ['Ann'] }],
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
    expect(h.getTransport).toHaveBeenCalledWith('acct-1', { config: configRow });
    expect(h.sendTemplate).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ success: true, sent: 1, failed: 0 });
  });
});
