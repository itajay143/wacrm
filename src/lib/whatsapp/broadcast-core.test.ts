import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createBroadcast,
  finalizeBroadcastStatus,
  BroadcastError,
} from './broadcast-core';

// Contact resolution and token decryption are exercised elsewhere — stub
// them so these tests focus on the persistence boundary.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));

// These assertions all fire in the pure validation prologue, before
// any Supabase call — a bare stub is enough.
const db = {} as SupabaseClient;

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });
});

// Build a Supabase-shaped mock that gets createBroadcast past its config +
// template lookups and into persistence. `rpcResult` is what the atomic
// create_broadcast_with_recipients RPC returns.
function makeDb(rpcResult: { data: unknown; error: unknown }) {
  const calls = {
    rpc: [] as { name: string; args: unknown }[],
    // Incremented if the OLD non-atomic path (a direct broadcasts /
    // broadcast_recipients insert) is ever reached — it must not be.
    usedDirectInsert: 0,
  };
  const database = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { provider: 'baileys' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
          then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
            resolve({
              data: [
                {
                  id: 'tpl-promo',
                  user_id: 'user',
                  name: 'promo',
                  language: 'en_US',
                  body_text: 'Hi {{1}}',
                  status: 'APPROVED',
                  source: 'local',
                },
              ],
              error: null,
            }),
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
      if (table === 'broadcasts' || table === 'broadcast_recipients') {
        calls.usedDirectInsert++;
        return {
          insert: () => ({
            select: () => ({
              single: () =>
                Promise.resolve({ data: { id: 'orphan' }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc(name: string, args: unknown) {
      calls.rpc.push({ name, args });
      return Promise.resolve(rpcResult);
    },
  } as unknown as SupabaseClient;
  return { db: database, calls };
}

describe('createBroadcast recipient validation (#586)', () => {
  it('counts a recipient without a leading + as rejected instead of sending it abroad', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '4155551212' }, // US national → Meta would read +41 (Switzerland)
        { to: '14155550123' }, // country code but no + — indistinguishable
        { to: '+14155550123' },
      ],
    });

    expect(plan.rejected).toBe(2);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('counts recipients that resolve to an already-listed contact as duplicates', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550123', params: ['first'] },
        { to: '+1 415 555 0123', params: ['second'] },
        { to: 'invalid' },
      ],
    });

    expect(plan.rejected).toBe(1);
    expect(plan.duplicates).toBe(1);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['first'] },
    ]);
  });

  it('fails the whole request when no recipient carries a country code', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '4155551212' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(calls.rpc).toHaveLength(0);
  });
});

describe('createBroadcast atomicity (#370)', () => {
  it('creates parent + recipients through the atomic RPC, never a bare parent insert', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(calls.rpc).toHaveLength(1);
    expect(calls.rpc[0].name).toBe('create_broadcast_with_recipients');
    expect(calls.usedDirectInsert).toBe(0);
    expect(plan.broadcastId).toBe('b-1');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('sends one params array per contact, even for a single-variable template', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });

    const args = calls.rpc[0].args as {
      p_contact_ids: string[];
      p_template_params: unknown;
    };
    expect(args.p_contact_ids).toEqual(['c1']);
    expect(args.p_template_params).toEqual([['Ann']]);
  });

  it('throws and leaves no orphaned parent when the atomic create fails', async () => {
    const { db, calls } = makeDb({
      data: null,
      error: { message: 'recipient insert failed' },
    });

    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toBeInstanceOf(BroadcastError);

    // The RPC was the only persistence attempt; because it runs both
    // inserts in a single transaction, its failure rolls the parent back —
    // there is no separate parent insert that could survive as an orphan.
    expect(calls.rpc).toHaveLength(1);
    expect(calls.usedDirectInsert).toBe(0);
  });
});

// ============================================================
// Terminal status (#472). Derived from the recipient rows, not from a
// counter local to one delivery pass — a resume only sends the
// leftovers, so "nothing sent this pass" must not condemn a campaign
// that already delivered hundreds.
// ============================================================

interface StatusWrites {
  update?: Record<string, unknown>;
  filters?: Record<string, unknown>;
}

function statusDb(
  counts: Record<string, number>,
  total: number,
  writes: StatusWrites,
  opts: { broadcastStatus?: string; broadcastAccountId?: string } = {},
) {
  const broadcastAccountId = opts.broadcastAccountId ?? 'acct-1';
  const broadcastStatus = opts.broadcastStatus ?? 'sending';
  return {
    from(table: string) {
      const eqFilters: Record<string, unknown> = {};
      let updating = false;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          eqFilters[col] = val;
          return b;
        },
        update: (row: Record<string, unknown>) => {
          updating = true;
          if (table === 'broadcasts') writes.update = row;
          return b;
        },
        maybeSingle: async () => {
          if (table !== 'broadcasts') return { data: null, error: null };
          if (
            eqFilters.id !== 'b-1' ||
            eqFilters.account_id !== broadcastAccountId
          ) {
            return { data: null, error: null };
          }
          return {
            data: { id: 'b-1', status: broadcastStatus },
            error: null,
          };
        },
        then: (resolve: (r: unknown) => unknown) => {
          if (table === 'broadcasts') {
            if (updating) {
              writes.filters = { ...eqFilters };
              const matches =
                eqFilters.id === 'b-1' &&
                eqFilters.account_id === broadcastAccountId &&
                eqFilters.status === broadcastStatus &&
                broadcastStatus === 'sending';
              return resolve({
                data: matches ? [{ id: 'b-1' }] : [],
                error: null,
              });
            }
            return resolve({ data: null, count: 0, error: null });
          }
          const statusFilter = eqFilters.status as string | undefined;
          return resolve({
            count:
              statusFilter === undefined
                ? total
                : (counts[statusFilter] ?? 0),
            error: null,
          });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('finalizeBroadcastStatus', () => {
  it('leaves a capped pass in "sending" while recipients are still pending', async () => {
    const writes: StatusWrites = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 25 }, 1025, writes),
      'acct-1',
      'b-1',
    );
    // No write at all — the UI keeps offering Resume.
    expect(writes.update).toBeUndefined();
  });

  it('marks a fully-failed broadcast failed', async () => {
    const writes: StatusWrites = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 10 }, 10, writes),
      'acct-1',
      'b-1',
    );
    expect(writes.update?.status).toBe('failed');
  });

  it('marks a partially-failed broadcast sent', async () => {
    const writes: StatusWrites = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 3 }, 10, writes),
      'acct-1',
      'b-1',
    );
    // 7 people got the message; failed_count carries the other 3.
    expect(writes.update?.status).toBe('sent');
  });

  it('does not condemn a campaign whose resume pass sent nothing new', async () => {
    const writes: StatusWrites = {};
    // 800 delivered on the original pass, the 200-recipient resume all
    // failed. Pre-fix this wrote 'failed' off a pass-local counter.
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 200 }, 1000, writes),
      'acct-1',
      'b-1',
    );
    expect(writes.update?.status).toBe('sent');
  });

  it('filters the update by account and sending status', async () => {
    const writes: StatusWrites = {};
    const result = await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 0 }, 2, writes),
      'acct-1',
      'b-1',
    );
    expect(result).toBe(true);
    expect(writes.update?.status).toBe('sent');
    expect(writes.filters).toEqual({
      id: 'b-1',
      account_id: 'acct-1',
      status: 'sending',
    });
  });

  it('rejects finalization for a broadcast owned by another account', async () => {
    const writes: StatusWrites = {};
    const result = await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 0 }, 2, writes, {
        broadcastAccountId: 'acct-2',
      }),
      'acct-1',
      'b-1',
    );
    expect(result).toBe(false);
    expect(writes.update).toBeUndefined();
  });

  it('does not overwrite a cancelled broadcast', async () => {
    const writes: StatusWrites = {};
    const result = await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 0 }, 2, writes, {
        broadcastStatus: 'cancelled',
      }),
      'acct-1',
      'b-1',
    );
    expect(result).toBe(false);
    expect(writes.update).toBeUndefined();
  });
});

describe('createBroadcast Cloud API credential validation', () => {
  it('rejects a Cloud API broadcast with no phone_number_id before persisting', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    const missingPhoneDb = {
      ...(db as object),
      from(table: string) {
        if (table === 'whatsapp_config') {
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({
                    data: { phone_number_id: null, access_token: 'enc' },
                    error: null,
                  }),
              }),
            }),
          };
        }
        return (db as unknown as { from: (t: string) => unknown }).from(table);
      },
    } as unknown as SupabaseClient;

    await expect(
      createBroadcast(missingPhoneDb, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({
      code: 'whatsapp_not_configured',
      status: 400,
    });
    expect(calls.rpc).toHaveLength(0);
  });

  it('rejects a Cloud API broadcast with no access token', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    const missingTokenDb = {
      ...(db as object),
      from(table: string) {
        if (table === 'whatsapp_config') {
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({
                    data: { phone_number_id: 'pn-1', access_token: null },
                    error: null,
                  }),
              }),
            }),
          };
        }
        return (db as unknown as { from: (t: string) => unknown }).from(table);
      },
    } as unknown as SupabaseClient;

    await expect(
      createBroadcast(missingTokenDb, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({
      code: 'whatsapp_not_configured',
      status: 400,
    });
    expect(calls.rpc).toHaveLength(0);
  });
});
