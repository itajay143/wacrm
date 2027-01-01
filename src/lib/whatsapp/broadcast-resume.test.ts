import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError } from './broadcast-core';
import {
  claimBroadcastDelivery,
  markBroadcastSending,
  parseResumeScope,
  planBroadcastResume,
  releaseBroadcastDelivery,
  RESUME_MAX_PER_REQUEST,
  RESUME_MAX_SCAN_PAGES,
} from './broadcast-resume';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `decrypted:${v}`,
}));

let lastPlanFx: { config?: unknown } | null = null;
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => {
    const b: Record<string, unknown> = {};
    b.from = () => b;
    b.select = () => b;
    b.eq = () => b;
    b.single = async () => ({
      data: lastPlanFx?.config === undefined ? null : lastPlanFx?.config,
      error: null,
    });
    return b;
  },
}));

describe('parseResumeScope', () => {
  it('defaults a missing scope to pending', () => {
    expect(parseResumeScope(undefined)).toBe('pending');
    expect(parseResumeScope(null)).toBe('pending');
  });

  it('accepts the three supported scopes', () => {
    expect(parseResumeScope('pending')).toBe('pending');
    expect(parseResumeScope('failed')).toBe('failed');
    expect(parseResumeScope('all')).toBe('all');
  });

  it('rejects unknown scopes (including cancelled, which is not a resume scope)', () => {
    expect(parseResumeScope('cancelled')).toBeNull();
    expect(parseResumeScope('bogus')).toBeNull();
    expect(parseResumeScope(42)).toBeNull();
  });
});

// ============================================================
// Claim / release — the mutex that stops a double-send.
// ============================================================

interface ClaimCall {
  update: Record<string, unknown>;
  filters: Record<string, unknown>;
  or?: string;
}

function claimDb(returnedRows: unknown[], calls: ClaimCall[]): SupabaseClient {
  return {
    from() {
      const call: ClaimCall = { update: {}, filters: {} };
      const b: Record<string, unknown> = {
        update: (row: Record<string, unknown>) => {
          call.update = row;
          calls.push(call);
          return b;
        },
        eq: (col: string, val: unknown) => {
          call.filters[col] = val;
          return b;
        },
        or: (expr: string) => {
          call.or = expr;
          return b;
        },
        select: async () => ({ data: returnedRows, error: null }),
        then: (resolve: (r: { error: null }) => unknown) =>
          resolve({ error: null }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('claimBroadcastDelivery', () => {
  it('claims when the conditional UPDATE matched a row', async () => {
    const calls: ClaimCall[] = [];
    const ok = await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );

    expect(ok).toBe(true);
    expect(calls[0].filters).toEqual({ id: 'bc-1', account_id: 'acct-1' });
    expect(calls[0].update.delivery_locked_at).toBe(
      '2026-08-11T12:00:00.000Z',
    );
  });

  it('refuses when another pass already holds the lock', async () => {
    // The UPDATE's WHERE didn't match — someone else got there first.
    const ok = await claimBroadcastDelivery(
      claimDb([], []),
      'acct-1',
      'bc-1',
    );
    expect(ok).toBe(false);
  });

  it('treats a lock older than the staleness window as abandoned', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );
    // 30 minutes before "now" — a pass whose process died is recoverable
    // without touching the database by hand.
    expect(calls[0].or).toBe(
      'and(or(delivery_locked_at.is.null,delivery_locked_at.lt.2026-08-11T11:30:00.000Z),or(delivery_lease_until.is.null,delivery_lease_until.lt.2026-08-11T12:00:00.000Z))',
    );
  });

  it('waits out a live wizard send and revokes its lease when taking over', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(
      claimDb([{ id: 'bc-1' }], calls),
      'acct-1',
      'bc-1',
      new Date('2026-08-11T12:00:00Z'),
    );
    expect(calls[0].or).toContain('delivery_lease_until.lt.2026-08-11T12:00:00.000Z');
    expect(calls[0].update.delivery_lease_until).toBeNull();
  });

  it('is scoped to the account, so another tenant cannot claim it', async () => {
    const calls: ClaimCall[] = [];
    await claimBroadcastDelivery(claimDb([], calls), 'acct-9', 'bc-1');
    expect(calls[0].filters.account_id).toBe('acct-9');
  });
});

describe('releaseBroadcastDelivery', () => {
  it('clears the lock', async () => {
    const calls: ClaimCall[] = [];
    await releaseBroadcastDelivery(claimDb([], calls), 'bc-1');
    expect(calls[0].update).toEqual({ delivery_locked_at: null });
    expect(calls[0].filters).toEqual({ id: 'bc-1' });
  });
});

describe('markBroadcastSending', () => {
  it('never revives a cancelled broadcast', async () => {
    const inFilters: [string, unknown][] = [];
    const db = {
      from() {
        const b: Record<string, unknown> = {
          update: () => b,
          eq: () => b,
          in: (col: string, vals: unknown[]) => {
            inFilters.push([col, vals]);
            return b;
          },
          then: (resolve: (r: { error: null }) => unknown) =>
            resolve({ error: null }),
        };
        return b;
      },
    } as unknown as SupabaseClient;

    await markBroadcastSending(db, 'bc-1');
    const statusFilter = inFilters.find(([col]) => col === 'status');
    expect(statusFilter).toBeDefined();
    expect(statusFilter?.[1]).not.toContain('cancelled');
    expect(statusFilter?.[1]).toEqual(
      expect.arrayContaining(['draft', 'scheduled', 'sending', 'sent', 'failed']),
    );
  });
});

// ============================================================
// Planning — which recipients a pass picks up, and with what params.
// ============================================================

interface PlanFixture {
  broadcast?: Record<string, unknown> | null;
  recipients?: Record<string, unknown>[];
  recipientCount?: number;
  config?: Record<string, unknown> | null;
  templates?: Record<string, unknown>[];
}

interface PlanWrites {
  statusFilter?: unknown;
  failedIds?: unknown;
  failedIdBatches?: unknown[];
  failedUpdate?: Record<string, unknown>;
  broadcastUpdate?: Record<string, unknown>;
  ranges?: [number, number][];
}

function planDb(fx: PlanFixture, writes: PlanWrites = {}): SupabaseClient {
  lastPlanFx = fx;
  return {
    from(table: string) {
      let range: [number, number] | null = null;
      let pendingUpdate: Record<string, unknown> | null = null;
      let countMode = false;
      let headMode = false;
      let inIds: unknown[] | null = null;
      const eqFilters: [string, unknown][] = [];
      const b: Record<string, unknown> = {
        select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
          if (opts?.count) countMode = true;
          if (opts?.head) headMode = true;
          return b;
        },
        eq: (col: string, val: unknown) => {
          eqFilters.push([col, val]);
          return b;
        },
        order: () => b,
        range: (from: number, to: number) => {
          range = [from, to];
          writes.ranges = [...(writes.ranges ?? []), range];
          return b;
        },
        in: (col: string, vals: unknown) => {
          if (col === 'status') writes.statusFilter = vals;
          if (col === 'id') {
            writes.failedIds = vals;
            writes.failedIdBatches = [...(writes.failedIdBatches ?? []), vals];
            inIds = Array.isArray(vals) ? vals : [];
          }
          return b;
        },
        update: (row: Record<string, unknown>) => {
          pendingUpdate = row;
          if (table === 'broadcasts') writes.broadcastUpdate = row;
          else writes.failedUpdate = row;
          return b;
        },
        maybeSingle: async () => ({
          data: fx.broadcast === undefined ? null : fx.broadcast,
          error: null,
        }),
        single: async () => ({
          data: fx.config === undefined ? null : fx.config,
          error: null,
        }),
        then: (
          resolve: (r: { data: unknown[]; count?: number; error: null }) => unknown,
        ) => {
          if (pendingUpdate) {
            const patch = pendingUpdate;
            pendingUpdate = null;
            if (table === 'broadcast_recipients' && fx.recipients) {
              for (const row of fx.recipients) {
                if (
                  inIds === null ||
                  inIds.includes((row as Record<string, unknown>).id)
                ) {
                  Object.assign(row, patch);
                }
              }
            }
            return resolve({ data: [], error: null });
          }
          if (table === 'broadcast_recipients') {
            const all = fx.recipients ?? [];
            if (countMode && headMode) {
              const matched = all.filter((row) =>
                eqFilters.every(
                  ([col, val]) => (row as Record<string, unknown>)[col] === val,
                ),
              );
              return resolve({ data: [], count: matched.length, error: null });
            }
            return resolve({
              data: range ? all.slice(range[0], range[1] + 1) : all,
              count: fx.recipientCount ?? all.length,
              error: null,
            });
          }
          if (table === 'message_templates') {
            return resolve({ data: fx.templates ?? [DEFAULT_TEMPLATE], error: null });
          }
          return resolve({ data: [], error: null });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

const BROADCAST = {
  id: 'bc-1',
  status: 'sending',
  template_name: 'order_update',
  template_language: 'en_US',
};

const CONFIG = { phone_number_id: 'pn-1', access_token: 'tok' };

const DEFAULT_TEMPLATE = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en_US',
  body_text: 'Hi {{1}}',
  source: 'local',
  status: 'APPROVED',
  created_at: '2026-01-01T00:00:00Z',
};

function recipient(
  id: string,
  phone: string | null,
  params: unknown = ['A123'],
) {
  return {
    id,
    template_params: params,
    contact: phone ? { phone } : null,
  };
}

describe('planBroadcastResume', () => {
  it('rejects a cancelled broadcast (including force-resume) with 409', async () => {
    await expect(
      planBroadcastResume(
        planDb({
          broadcast: { ...BROADCAST, status: 'cancelled' },
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        }),
        'acct-1',
        'bc-1',
        'all',
      ),
    ).rejects.toMatchObject({
      code: 'broadcast_cancelled',
      status: 409,
    });
  });

  it('plans the outstanding recipients with their frozen params', async () => {
    const writes: PlanWrites = {};
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567', ['A123', 'Friday']),
            recipient('r2', '+15559876543', ['B456', 'Monday']),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    expect(writes.statusFilter).toEqual(['pending']);
    // Phones are stored sanitized (no leading '+'), same as the shape
    // createBroadcast plans — deliverBroadcast feeds them to
    // phoneVariants from here.
    expect(plan.planned).toEqual([
      {
        recipientRowId: 'r1',
        phone: '15551234567',
        params: ['A123', 'Friday'],
      },
      {
        recipientRowId: 'r2',
        phone: '15559876543',
        params: ['B456', 'Monday'],
      },
    ]);
    expect(remaining).toBe(0);
    expect(unsendable).toBe(0);
  });

  it('scopes to failed rows when retrying, and to both for "all"', async () => {
    const failedWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        failedWrites,
      ),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(failedWrites.statusFilter).toEqual(['failed']);

    const allWrites: PlanWrites = {};
    await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [recipient('r1', '+15551234567')],
        },
        allWrites,
      ),
      'acct-1',
      'bc-1',
      'all',
    );
    expect(allWrites.statusFilter).toEqual(['pending', 'failed']);
  });

  it('treats a missing or malformed params column as no params', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: [
          // Rows created before migration 038 carry NULL.
          recipient('r1', '+15551234567', null),
          recipient('r2', '+15559876543', 'not-an-array'),
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned.map((p) => p.params)).toEqual([[], []]);
  });

  it('fails unsendable rows up front so they stop blocking the status', async () => {
    const writes: PlanWrites = {};
    const { plan, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: CONFIG,
          recipients: [
            recipient('r1', '+15551234567'),
            recipient('r2', null),
            recipient('r3', 'nonsense'),
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );

    // Left 'pending', these would keep the broadcast in 'sending'
    // forever — the exact symptom being fixed.
    expect(unsendable).toBe(2);
    expect(writes.failedIds).toEqual(['r2', 'r3']);
    expect(writes.failedUpdate?.status).toBe('failed');
    expect(plan.planned).toHaveLength(1);
  });

  it('plans a LID-only contact by its WhatsApp Web JID for Baileys accounts', async () => {
    const writes: PlanWrites = {};
    const { plan, unsendable } = await planBroadcastResume(
      planDb(
        {
          broadcast: BROADCAST,
          config: { provider: 'baileys' },
          recipients: [
            {
              id: 'r-lid',
              template_params: ['Lid'],
              contact: { phone: '', wa_lid: '123456789012345@lid' },
            },
            {
              id: 'r-none',
              template_params: [],
              contact: { phone: '', wa_jid: null, wa_lid: null },
            },
          ],
          templates: [
            {
              id: 'tpl-1',
              user_id: 'u-1',
              name: 'order_update',
              language: 'en_US',
              body_text: 'Hi',
              source: 'local',
            },
          ],
        },
        writes,
      ),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.provider).toBe('baileys');
    expect(plan.planned).toEqual([
      {
        recipientRowId: 'r-lid',
        phone: '',
        target: '123456789012345@lid',
        params: ['Lid'],
      },
    ]);
    expect(unsendable).toBe(1);
    expect(writes.failedUpdate).toMatchObject({
      status: 'failed',
      error_message: 'No phone or WhatsApp address on contact',
    });
  });

  it('plans a JID-only contact through its WhatsApp Web address', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: { provider: 'baileys' },
        recipients: [
          {
            id: 'r-lid',
            template_params: [],
            contact: { phone: '', wa_lid: '123456789012345@lid' },
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toEqual([
      {
        recipientRowId: 'r-lid',
        phone: '',
        target: '123456789012345@lid',
        params: [],
      },
    ]);
  });

  it('caps one pass and reports the leftover', async () => {
    const many = Array.from({ length: RESUME_MAX_PER_REQUEST + 25 }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: many }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    // Surfaced to the caller rather than silently dropped.
    expect(remaining).toBe(25);
  });

  it('counts the backlog the 1000-row page did not load', async () => {
    const firstPage = Array.from({ length: RESUME_MAX_PER_REQUEST }, (_, i) =>
      recipient(`r${i}`, '+1555000' + String(i).padStart(4, '0')),
    );
    const { plan, remaining } = await planBroadcastResume(
      planDb({
        broadcast: BROADCAST,
        config: CONFIG,
        recipients: firstPage,
        recipientCount: 2812,
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(remaining).toBe(2812 - RESUME_MAX_PER_REQUEST);
  });

  it('reads past a first page filled with unsendable rows', async () => {
    const writes: PlanWrites = {};
    const rows = [
      ...Array.from({ length: RESUME_MAX_PER_REQUEST }, (_, i) =>
        recipient(`bad${i}`, null),
      ),
      recipient('ok1', '+15551234567'),
      recipient('ok2', '+15559876543'),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }, writes),
      'acct-1',
      'bc-1',
      'failed',
    );
    expect(plan.planned.map((p) => p.recipientRowId)).toEqual(['ok1', 'ok2']);
    expect(remaining).toBe(0);
    expect(unsendable).toBe(RESUME_MAX_PER_REQUEST);
    expect(writes.ranges).toEqual([
      [0, RESUME_MAX_PER_REQUEST - 1],
      [RESUME_MAX_PER_REQUEST, 2 * RESUME_MAX_PER_REQUEST - 1],
    ]);
  });

  it('fills the cap from later pages and counts what it left unread', async () => {
    const rows = [
      ...Array.from({ length: 600 }, (_, i) => recipient(`bad${i}`, null)),
      ...Array.from({ length: RESUME_MAX_PER_REQUEST + 400 }, (_, i) =>
        recipient(`ok${i}`, '+1555000' + String(i).padStart(4, '0')),
      ),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.planned).toHaveLength(RESUME_MAX_PER_REQUEST);
    expect(plan.planned[0].recipientRowId).toBe('ok0');
    expect(unsendable).toBe(600);
    expect(remaining).toBe(400);
  });

  it('returns an empty plan with the remainder when the scan budget runs out', async () => {
    const scanLimit = RESUME_MAX_SCAN_PAGES * RESUME_MAX_PER_REQUEST;
    const rows = [
      ...Array.from({ length: scanLimit }, (_, i) => recipient(`bad${i}`, null)),
      recipient('ok', '+15551234567'),
    ];
    const { plan, remaining, unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }),
      'acct-1',
      'bc-1',
      'all',
    );
    expect(plan.planned).toEqual([]);
    expect(unsendable).toBe(scanLimit);
    expect(remaining).toBe(1);
  });

  it('refuses when every outstanding row is unsendable', async () => {
    const writes: PlanWrites = {};
    await expect(
      planBroadcastResume(
        planDb(
          {
            broadcast: BROADCAST,
            config: CONFIG,
            recipients: [recipient('bad1', null), recipient('bad2', 'nonsense')],
          },
          writes,
        ),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toMatchObject({ code: 'nothing_to_resume' });
    expect(writes.failedIds).toEqual(['bad1', 'bad2']);
  });

  it('stamps many unsendable rows in URL-sized batches', async () => {
    const writes: PlanWrites = {};
    const rows = [
      recipient('ok', '+15551234567'),
      ...Array.from({ length: 250 }, (_, i) => recipient(`bad${i}`, null)),
    ];
    const { unsendable } = await planBroadcastResume(
      planDb({ broadcast: BROADCAST, config: CONFIG, recipients: rows }, writes),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(unsendable).toBe(250);
    const batches = (writes.failedIdBatches ?? []) as string[][];
    expect(batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toHaveLength(250);
  });

  it('404s a broadcast that is not on this account', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: null }),
        'acct-1',
        'bc-1',
        'pending',
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('refuses when there is nothing outstanding', async () => {
    await expect(
      planBroadcastResume(
        planDb({ broadcast: BROADCAST, config: CONFIG, recipients: [] }),
        'acct-1',
        'bc-1',
        'failed',
      ),
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('resolves the template row for header + button components', async () => {
    const { plan } = await planBroadcastResume(
      planDb({
        broadcast: { ...BROADCAST, template_language: 'en_US' },
        config: CONFIG,
        recipients: [recipient('r1', '+15551234567')],
        templates: [
          {
            id: 'tpl-1',
            user_id: 'u-1',
            name: 'order_update',
            // Synced from Meta as bare 'en' — the resolver bridges it.
            language: 'en',
            body_text: 'Your order {{1}} ships on {{2}}',
            source: 'local',
          },
        ],
      }),
      'acct-1',
      'bc-1',
      'pending',
    );
    expect(plan.templateRow?.language).toBe('en');
  });

  it('finalizes the broadcast before refusing when every in-scope row is unsendable', async () => {
    const writes: PlanWrites = {};
    await expect(
      planBroadcastResume(
        planDb(
          {
            broadcast: BROADCAST,
            config: CONFIG,
            recipients: [
              { ...recipient('bad1', null), broadcast_id: 'bc-1' },
              { ...recipient('bad2', 'nonsense'), broadcast_id: 'bc-1' },
            ],
          },
          writes,
        ),
        'acct-1',
        'bc-1',
        'pending',
      ),
    ).rejects.toMatchObject({ code: 'nothing_to_resume' });
    expect(writes.broadcastUpdate).toMatchObject({ status: 'failed' });
  });
});
