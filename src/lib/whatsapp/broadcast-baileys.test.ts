import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';

const h = vi.hoisted(() => ({
  enqueueBroadcastRecipients: vi.fn(async () => ({
    enqueued: 1,
    requeued: 0,
    skipped: 0,
  })),
  sendTemplate: vi.fn(async () => ({ providerMessageId: 'wamid.1' })),
  getTransport: vi.fn(),
  adminConfig: null as Record<string, unknown> | null,
  decryptThrows: false,
}));

vi.mock('@/lib/whatsapp/broadcast-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./broadcast-queue')>();
  return {
    ...actual,
    enqueueBroadcastRecipients: h.enqueueBroadcastRecipients,
  };
});

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => {
    if (h.decryptThrows) throw new Error('keyring unavailable');
    return `dec:${v}`;
  },
}));

vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));

vi.mock('@/lib/whatsapp/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./transport')>();
  return {
    ...actual,
    getTransport: h.getTransport,
  };
});

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.single = async () => ({ data: h.adminConfig, error: null });
      b.maybeSingle = async () => ({ data: h.adminConfig, error: null });
      return b;
    },
  }),
}));

import {
  BroadcastError,
  createBroadcast,
  deliverBroadcast,
} from './broadcast-core';
import { planBroadcastResume } from './broadcast-resume';

const TEMPLATE: MessageTemplate = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'promo',
  category: 'Marketing',
  language: 'en_US',
  body_text: 'Hello {{1}}',
  created_at: '2027-01-01T00:00:00Z',
};

function createDb(opts: {
  config: Record<string, unknown>;
  templates: Record<string, unknown>[];
  rpcResult?: unknown;
}) {
  const rpcCalls: { name: string; args: unknown }[] = [];
  const db = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({ data: opts.config, error: null }),
              maybeSingle: async () => ({ data: opts.config, error: null }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({
            data: opts.templates[0] ?? null,
            error: null,
          }),
          then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
            resolve({ data: opts.templates, error: null }),
        };
        return chain;
      }
      if (table === 'contacts') {
        let insertedRows: { phone: string }[] = [];
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          insert: (rows: { phone: string }[]) => {
            insertedRows = rows;
            return chain;
          },
          then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
            resolve({
              data: insertedRows.map((row) => ({ id: 'c1', phone: row.phone })),
              error: null,
            }),
        };
        return chain;
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc(name: string, args: unknown) {
      rpcCalls.push({ name, args });
      return Promise.resolve({
        data: opts.rpcResult ?? null,
        error: opts.rpcResult ? null : { message: 'rpc failed' },
      });
    },
  } as unknown as SupabaseClient;
  return { db, rpcCalls };
}

beforeEach(() => {
  h.enqueueBroadcastRecipients.mockClear();
  h.sendTemplate.mockClear();
  h.getTransport.mockReset();
  h.adminConfig = null;
  h.decryptThrows = false;
});

describe('createBroadcast — Baileys provider', () => {
  it('fails fast when the local template row is missing', async () => {
    const { db, rpcCalls } = createDb({
      config: { provider: 'baileys', phone_number_id: null, access_token: null },
      templates: [],
      rpcResult: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
    });

    await expect(
      createBroadcast(db, 'acct-1', 'user-1', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      }),
    ).rejects.toMatchObject({
      code: 'template_not_found',
      status: 400,
    });
    expect(rpcCalls).toHaveLength(0);
  });

  it('plans a Baileys broadcast with the local template row', async () => {
    const { db } = createDb({
      config: { provider: 'baileys', phone_number_id: null, access_token: null },
      templates: [{ ...TEMPLATE, account_id: 'acct-1', source: 'local' }],
      rpcResult: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
    });

    const plan = await createBroadcast(db, 'acct-1', 'user-1', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });
    expect(plan.provider).toBe('baileys');
    expect(plan.templateRow?.name).toBe('promo');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
    ]);
  });

  it('never decrypts a retained Meta token for a Baileys account', async () => {
    h.decryptThrows = true;
    const { db } = createDb({
      config: {
        provider: 'baileys',
        phone_number_id: null,
        access_token: 'retained-meta-token',
      },
      templates: [{ ...TEMPLATE, account_id: 'acct-1', source: 'local' }],
      rpcResult: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
    });

    const plan = await createBroadcast(db, 'acct-1', 'user-1', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });
    expect(plan.provider).toBe('baileys');
    expect(plan.accessToken).toBe('');
  });
});

describe('deliverBroadcast — Baileys provider', () => {
  const plan = {
    broadcastId: 'b-1',
    accountId: 'acct-1',
    provider: 'baileys' as const,
    templateName: 'promo',
    templateLanguage: 'en_US',
    phoneNumberId: '',
    accessToken: '',
    templateRow: TEMPLATE,
    planned: [
      { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
      { recipientRowId: 'r-2', phone: '14155550124', params: ['Bob'] },
    ],
    rejected: 0,
  };

  it('enqueues recipients instead of sending inline', async () => {
    await deliverBroadcast({} as SupabaseClient, plan);

    expect(h.getTransport).not.toHaveBeenCalled();
    expect(h.enqueueBroadcastRecipients).toHaveBeenCalledTimes(1);
    const [dbArg, input] = h.enqueueBroadcastRecipients.mock.calls[0] as unknown as [
      unknown,
      Record<string, unknown>,
    ];
    expect(dbArg).toBeDefined();
    expect(input).toMatchObject({
      accountId: 'acct-1',
      broadcastId: 'b-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      templateRow: TEMPLATE,
      resetRecipientsToPending: true,
    });
    expect(input.recipients).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
      { recipientRowId: 'r-2', phone: '14155550124', params: ['Bob'] },
    ]);
  });

  it('keeps the inline Meta fan-out for cloud_api plans', async () => {
    h.getTransport.mockResolvedValue({
      provider: 'cloud_api',
      sendTemplate: h.sendTemplate,
    });
    const updates: Record<string, unknown>[] = [];
    const db = {
      from: (table: string) => {
        const b: Record<string, unknown> = {};
        b.update = (row: Record<string, unknown>) => {
          if (table === 'broadcast_recipients') updates.push(row);
          return b;
        };
        b.eq = () => b;
        b.neq = () => b;
        b.select = () => b;
        b.maybeSingle = async () => ({
          data: table === 'broadcasts' ? { status: 'sending' } : null,
          error: null,
        });
        b.then = (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({ count: 0, error: null });
        return b;
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(db, {
      ...plan,
      provider: 'cloud_api',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
    });

    expect(h.enqueueBroadcastRecipients).not.toHaveBeenCalled();
    expect(h.getTransport).toHaveBeenCalledWith('acct-1', {
      credentials: {
        provider: 'cloud_api',
        phoneNumberId: 'pn-1',
        accessToken: 'tok',
      },
    });
    expect(h.sendTemplate).toHaveBeenCalledTimes(2);
    expect(updates[0]).toMatchObject({
      status: 'sent',
      whatsapp_message_id: 'wamid.1',
    });
  });

  it('stops the Cloud API fan-out when the broadcast is cancelled', async () => {
    h.getTransport.mockResolvedValue({
      provider: 'cloud_api',
      sendTemplate: h.sendTemplate,
    });
    const updates: Record<string, unknown>[] = [];
    const db = {
      from: (table: string) => {
        const b: Record<string, unknown> = {};
        b.update = (row: Record<string, unknown>) => {
          if (table === 'broadcast_recipients') updates.push(row);
          return b;
        };
        b.eq = () => b;
        b.neq = () => b;
        b.select = () => b;
        b.maybeSingle = async () => ({
          data: table === 'broadcasts' ? { status: 'cancelled' } : null,
          error: null,
        });
        b.then = (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({ count: 0, error: null });
        return b;
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(db, {
      ...plan,
      provider: 'cloud_api',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
    });

    expect(h.sendTemplate).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('stops before the next Cloud API recipient when cancel lands mid-pass', async () => {
    h.getTransport.mockResolvedValue({
      provider: 'cloud_api',
      sendTemplate: h.sendTemplate,
    });
    let statusReads = 0;
    const updates: Record<string, unknown>[] = [];
    const db = {
      from: (table: string) => {
        const b: Record<string, unknown> = {};
        b.update = (row: Record<string, unknown>) => {
          if (table === 'broadcast_recipients') updates.push(row);
          return b;
        };
        b.eq = () => b;
        b.neq = () => b;
        b.select = () => b;
        b.maybeSingle = async () => {
          if (table !== 'broadcasts') return { data: null, error: null };
          statusReads++;
          return {
            data: { status: statusReads === 1 ? 'sending' : 'cancelled' },
            error: null,
          };
        };
        b.then = (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({ count: 0, error: null });
        return b;
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(db, {
      ...plan,
      provider: 'cloud_api',
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
    });

    expect(h.sendTemplate).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: 'sent' });
  });
});

describe('planBroadcastResume — Baileys provider', () => {
  function resumeDb(opts: {
    config: Record<string, unknown>;
    templates: Record<string, unknown>[];
    recipients?: Record<string, unknown>[];
  }) {
    h.adminConfig = opts.config;
    return {
      from(table: string) {
        const b: Record<string, unknown> = {};
        b.select = () => b;
        b.eq = () => b;
        b.order = () => b;
        b.range = () => b;
        b.in = () => b;
        b.update = () => b;
        b.maybeSingle = async () => ({
          data:
            table === 'broadcasts'
              ? {
                  id: 'bc-1',
                  template_name: 'promo',
                  template_language: 'en_US',
                }
              : null,
          error: null,
        });
        b.single = async () => ({ data: opts.config, error: null });
        b.then = (resolve: (r: { data: unknown; count?: number; error: null }) => unknown) => {
          if (table === 'broadcast_recipients') {
            return resolve({
              data: opts.recipients ?? [],
              count: (opts.recipients ?? []).length,
              error: null,
            });
          }
          if (table === 'message_templates') {
            return resolve({ data: opts.templates, error: null });
          }
          return resolve({ data: [], error: null });
        };
        return b;
      },
    } as unknown as SupabaseClient;
  }

  it('plans with provider=baileys and the local template row', async () => {
    const { plan } = await planBroadcastResume(
      resumeDb({
        config: { provider: 'baileys', phone_number_id: null, access_token: null },
        templates: [{ ...TEMPLATE, account_id: 'acct-1', source: 'local' }],
        recipients: [
          {
            id: 'r-1',
            template_params: ['Ann'],
            contact: { phone: '+14155550123' },
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.provider).toBe('baileys');
    expect(plan.templateRow?.name).toBe('promo');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
    ]);
  });

  it('never decrypts a retained Meta token when resuming a Baileys broadcast', async () => {
    h.decryptThrows = true;
    const { plan } = await planBroadcastResume(
      resumeDb({
        config: {
          provider: 'baileys',
          phone_number_id: null,
          access_token: 'retained-meta-token',
        },
        templates: [{ ...TEMPLATE, account_id: 'acct-1', source: 'local' }],
        recipients: [
          {
            id: 'r-1',
            template_params: ['Ann'],
            contact: { phone: '+14155550123' },
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.provider).toBe('baileys');
    expect(plan.accessToken).toBe('');
  });

  it('refuses to resume a Baileys broadcast whose template row is gone', async () => {
    await expect(
      planBroadcastResume(
        resumeDb({
          config: { provider: 'baileys', phone_number_id: null, access_token: null },
          templates: [],
          recipients: [
            {
              id: 'r-1',
              template_params: [],
              contact: { phone: '+14155550123' },
            },
          ],
        }),
        'acct-1',
        'bc-1',
        'pending',
      ),
    ).rejects.toMatchObject({
      code: 'template_not_found',
      status: 400,
    });
  });

  it('uses local wording when the row is malformed', async () => {
    await expect(
      planBroadcastResume(
        resumeDb({
          config: { provider: 'baileys', phone_number_id: null, access_token: null },
          templates: [{ id: 'broken-row', language: 'en_US', source: 'local' }],
          recipients: [
            {
              id: 'r-1',
              template_params: [],
              contact: { phone: '+14155550123' },
            },
          ],
        }),
        'acct-1',
        'bc-1',
        'pending',
      ),
    ).rejects.toMatchObject({
      code: 'template_malformed',
      status: 500,
      message: expect.stringContaining('Settings → Templates'),
    });
  });

  it('keeps the Cloud API missing-template behavior unchanged', async () => {
    // Cloud API plans still go to Meta by template name even when the
    // local row is absent — no template_not_found error.
    const { plan } = await planBroadcastResume(
      resumeDb({
        config: { provider: 'cloud_api', phone_number_id: 'pn-1', access_token: 'tok' },
        templates: [],
        recipients: [
          {
            id: 'r-1',
            template_params: [],
            contact: { phone: '+14155550123' },
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.provider).toBe('cloud_api');
    expect(plan.templateRow).toBeNull();
    expect(plan).toBeInstanceOf(Object);
    expect(BroadcastError).toBeDefined();
  });
});
