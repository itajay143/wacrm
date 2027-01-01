import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';
import {
  BroadcastQueueError,
  broadcastQueueIdempotencyKey,
  buildBroadcastQueuePayload,
  enqueueBroadcastRecipients,
  enqueuePendingBroadcastRecipients,
  cancelActiveBroadcastQueueRows,
  getBroadcastQueueStatus,
  sanitizeTemplateMessageParams,
  OUTBOUND_QUEUE_TABLE,
} from './broadcast-queue';

type Row = Record<string, unknown>;

interface FakeDbState {
  tables: Record<string, Row[]>;
  upserts: { table: string; rows: Row[] }[];
}

function makeDb(initial: Record<string, Row[]> = {}) {
  const state: FakeDbState = {
    tables: {
      whatsapp_config: [],
      broadcasts: [],
      broadcast_recipients: [],
      message_templates: [],
      [OUTBOUND_QUEUE_TABLE]: [],
      ...initial,
    },
    upserts: [],
  };
  let idSeq = 0;

  function builder(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let pendingUpdate: Row | null = null;
    let pendingUpsert: { rows: Row[]; ignoreDuplicates?: boolean } | null = null;
    let countMode = false;
    let headMode = false;
    let rangeBounds: [number, number] | null = null;
    let orderFn: ((a: Row, b: Row) => number) | null = null;
    let selectCols = '*';

    const rows = () => state.tables[table] ?? [];

    const apply = (): Row[] => {
      let out = rows().filter((row) => filters.every((f) => f(row)));
      if (orderFn) out = [...out].sort(orderFn);
      if (rangeBounds) out = out.slice(rangeBounds[0], rangeBounds[1] + 1);
      return out;
    };

    const settle = () => {
      if (pendingUpsert) {
        const incoming: Row[] = pendingUpsert.rows.map((r) => ({
          id: `q-${++idSeq}`,
          ...r,
        }));
        if (pendingUpsert.ignoreDuplicates) {
          for (const row of incoming) {
            const exists = rows().some(
              (r) => r.idempotency_key === row.idempotency_key,
            );
            if (!exists) rows().push(row);
          }
        } else {
          rows().push(...incoming);
        }
        state.upserts.push({ table, rows: pendingUpsert.rows });
        pendingUpsert = null;
        return { data: null, error: null };
      }
      if (pendingUpdate) {
        const patch = pendingUpdate;
        pendingUpdate = null;
        for (const row of rows()) {
          if (filters.every((f) => f(row))) Object.assign(row, patch);
        }
        return { data: null, error: null };
      }
      const matched = apply();
      if (countMode) {
        return { data: headMode ? null : matched, count: matched.length, error: null };
      }
      return { data: matched, error: null };
    };

    const b: Record<string, unknown> = {};
    b.select = (cols = '*', opts?: { count?: string; head?: boolean }) => {
      selectCols = cols;
      if (opts?.count) countMode = true;
      if (opts?.head) headMode = true;
      return b;
    };
    b.eq = (col: string, val: unknown) => {
      filters.push((row) => row[col] === val);
      return b;
    };
    b.in = (col: string, vals: unknown[]) => {
      filters.push((row) => vals.includes(row[col]));
      return b;
    };
    b.match = (obj: Row) => {
      for (const [col, val] of Object.entries(obj)) {
        filters.push((row) => row[col] === val);
      }
      return b;
    };
    b.order = (col: string, opts?: { ascending?: boolean }) => {
      const prev = orderFn;
      const dir = opts?.ascending === false ? -1 : 1;
      orderFn = (a, c) => {
        const base = prev ? prev(a, c) : 0;
        if (base !== 0) return base;
        const av = a[col];
        const cv = c[col];
        if (av === cv) return 0;
        return (av as string) < (cv as string) ? -dir : dir;
      };
      return b;
    };
    b.range = (from: number, to: number) => {
      rangeBounds = [from, to];
      return b;
    };
    b.update = (patch: Row) => {
      pendingUpdate = patch;
      return b;
    };
    b.upsert = (rowsToInsert: Row[], opts?: { ignoreDuplicates?: boolean }) => {
      pendingUpsert = { rows: rowsToInsert, ignoreDuplicates: opts?.ignoreDuplicates };
      return b;
    };
    b.maybeSingle = async () => {
      const matched = apply();
      return { data: matched[0] ?? null, error: null };
    };
    b.single = async () => {
      const matched = apply();
      if (matched.length === 0) {
        return { data: null, error: { message: 'no rows returned' } };
      }
      return { data: matched[0], error: null };
    };
    b.then = (
      resolve: (v: { data: unknown; count?: number; error: null }) => unknown,
    ) => resolve(settle());
    void selectCols;
    return b;
  }

  const db = {
    from: (table: string) => builder(table),
  } as unknown as SupabaseClient;

  return { db, state };
}

const TEMPLATE: MessageTemplate = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'promo',
  category: 'Marketing',
  language: 'en_US',
  body_text: 'Hello {{1}}',
  created_at: '2027-01-01T00:00:00Z',
};

describe('broadcastQueueIdempotencyKey / payload', () => {
  it('keys one queue row per broadcast recipient', () => {
    expect(broadcastQueueIdempotencyKey('bc-1', 'r-1')).toBe(
      'broadcast:bc-1:r-1',
    );
  });

  it('builds a self-describing template payload', () => {
    const payload = buildBroadcastQueuePayload({
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      recipientId: 'r-1',
      to: '14155550123',
      templateName: 'promo',
      templateLanguage: 'en_US',
      params: ['Ann'],
      templateRow: TEMPLATE,
      messageParams: { headerMediaUrl: 'https://cdn.example.com/a.png' },
    });
    expect(payload).toEqual({
      version: 1,
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      recipientId: 'r-1',
      to: '14155550123',
      templateName: 'promo',
      templateLanguage: 'en_US',
      templateParams: ['Ann'],
      template: TEMPLATE,
      messageParams: { headerMediaUrl: 'https://cdn.example.com/a.png' },
    });
  });
});

describe('sanitizeTemplateMessageParams', () => {
  it('keeps only known template parameter fields', () => {
    expect(
      sanitizeTemplateMessageParams({
        body: ['Ann', 42],
        headerText: 'Hi',
        headerMediaUrl: ' https://cdn.example.com/a.png ',
        buttonParams: { 0: 'x', bad: 'y' },
        evil: 'drop me',
      }),
    ).toEqual({
      body: ['Ann'],
      headerText: 'Hi',
      headerMediaUrl: 'https://cdn.example.com/a.png',
      buttonParams: { 0: 'x' },
    });
  });

  it('returns undefined for empty or non-object input', () => {
    expect(sanitizeTemplateMessageParams(null)).toBeUndefined();
    expect(sanitizeTemplateMessageParams('x')).toBeUndefined();
    expect(sanitizeTemplateMessageParams({})).toBeUndefined();
  });
});

describe('enqueueBroadcastRecipients', () => {
  const baseInput = {
    accountId: 'acct-1',
    broadcastId: 'bc-1',
    templateName: 'promo',
    templateLanguage: 'en_US',
    templateRow: TEMPLATE,
  };

  it('inserts one queue row per recipient with idempotency keys and payloads', async () => {
    const { db, state } = makeDb();
    const result = await enqueueBroadcastRecipients(db, {
      ...baseInput,
      recipients: [
        { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
        { recipientRowId: 'r-2', phone: '14155550124', params: ['Bob'] },
      ],
    });

    expect(result).toEqual({ enqueued: 2, requeued: 0, skipped: 0 });
    const rows = state.tables[OUTBOUND_QUEUE_TABLE];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      account_id: 'acct-1',
      kind: 'template',
      idempotency_key: 'broadcast:bc-1:r-1',
      status: 'queued',
      broadcast_id: 'bc-1',
      recipient_id: 'r-1',
    });
    expect(rows[0].payload).toMatchObject({
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      recipientId: 'r-1',
      to: '14155550123',
      templateName: 'promo',
      templateLanguage: 'en_US',
      templateParams: ['Ann'],
      template: TEMPLATE,
    });
  });

  it('is idempotent: queued / processing / sent rows are skipped', async () => {
    const { db, state } = makeDb({
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-existing',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-1',
          status: 'queued',
        },
        {
          id: 'q-sent',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-2',
          status: 'sent',
        },
      ],
    });

    const result = await enqueueBroadcastRecipients(db, {
      ...baseInput,
      recipients: [
        { recipientRowId: 'r-1', phone: '14155550123', params: [] },
        { recipientRowId: 'r-2', phone: '14155550124', params: [] },
      ],
    });

    expect(result).toEqual({ enqueued: 0, requeued: 0, skipped: 2 });
    expect(state.upserts).toHaveLength(0);
    expect(state.tables[OUTBOUND_QUEUE_TABLE]).toHaveLength(2);
  });

  it('ignores a same-key queue row owned by another account or broadcast', async () => {
    const { db, state } = makeDb({
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-victim',
          account_id: 'acct-victim',
          broadcast_id: 'bc-victim',
          idempotency_key: 'broadcast:bc-1:r-1',
          status: 'failed',
          attempts: 5,
          error: 'victim error',
        },
      ],
    });

    const result = await enqueueBroadcastRecipients(db, {
      ...baseInput,
      recipients: [
        { recipientRowId: 'r-1', phone: '14155550123', params: ['Mallory'] },
      ],
    });

    expect(result).toEqual({ enqueued: 1, requeued: 0, skipped: 0 });
    const victim = state.tables[OUTBOUND_QUEUE_TABLE].find(
      (r) => r.id === 'q-victim',
    );
    // The victim row is untouched: still failed, original error, no
    // attacker payload written to it.
    expect(victim).toMatchObject({
      status: 'failed',
      error: 'victim error',
      account_id: 'acct-victim',
    });
    expect(JSON.stringify(victim)).not.toContain('Mallory');
  });

  it('gives a pending recipient with a terminal sent queue row a fresh key on retry', async () => {
    const { db, state } = makeDb({
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-sent',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-1',
          status: 'sent',
        },
      ],
      broadcast_recipients: [
        { id: 'r-1', broadcast_id: 'bc-1', status: 'pending' },
      ],
    });

    const result = await enqueueBroadcastRecipients(db, {
      ...baseInput,
      resetRecipientsToPending: true,
      recipients: [
        { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
      ],
    });

    expect(result).toEqual({ enqueued: 1, requeued: 0, skipped: 0 });
    const keys = state.tables[OUTBOUND_QUEUE_TABLE].map(
      (r) => r.idempotency_key as string,
    );
    expect(keys[0]).toBe('broadcast:bc-1:r-1');
    expect(keys[1]).toMatch(/^broadcast:bc-1:r-1:retry:/);
  });

  it('skips a retry recipient the worker already finished (sent queue row + sent recipient)', async () => {
    const { db, state } = makeDb({
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-sent',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-1',
          status: 'sent',
        },
      ],
      broadcast_recipients: [
        { id: 'r-1', broadcast_id: 'bc-1', status: 'sent' },
      ],
    });

    const result = await enqueueBroadcastRecipients(db, {
      ...baseInput,
      resetRecipientsToPending: true,
      recipients: [
        { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
      ],
    });

    expect(result).toEqual({ enqueued: 0, requeued: 0, skipped: 1 });
    expect(state.upserts).toHaveLength(0);
    expect(state.tables[OUTBOUND_QUEUE_TABLE]).toHaveLength(1);
  });

  it('re-queues failed/cancelled rows and resets their recipients to pending', async () => {
    const { db, state } = makeDb({
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-failed',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-1',
          status: 'failed',
          attempts: 5,
          error: 'boom',
          lease_owner: 'worker-1',
          lease_until: '2027-01-01T00:00:00Z',
        },
        {
          id: 'q-cancelled',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-2',
          status: 'cancelled',
          attempts: 0,
        },
      ],
      broadcast_recipients: [
        { id: 'r-1', broadcast_id: 'bc-1', status: 'failed', error_message: 'boom' },
        { id: 'r-2', broadcast_id: 'bc-1', status: 'failed', error_message: 'cancelled' },
      ],
    });

    const result = await enqueueBroadcastRecipients(db, {
      ...baseInput,
      resetRecipientsToPending: true,
      recipients: [
        { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
        { recipientRowId: 'r-2', phone: '14155550124', params: ['Bob'] },
      ],
    });

    expect(result).toEqual({ enqueued: 0, requeued: 2, skipped: 0 });
    for (const row of state.tables[OUTBOUND_QUEUE_TABLE]) {
      expect(row.status).toBe('queued');
      expect(row.attempts).toBe(0);
      expect(row.error).toBeNull();
      expect(row.lease_owner).toBeNull();
      expect(row.lease_until).toBeNull();
    }
    expect(state.tables.broadcast_recipients.map((r) => r.status)).toEqual([
      'pending',
      'pending',
    ]);
  });

  it('uses direct keys when there is no broadcast context', async () => {
    const { db, state } = makeDb();
    const result = await enqueueBroadcastRecipients(db, {
      ...baseInput,
      broadcastId: null,
      recipients: [{ recipientRowId: '', phone: '14155550123', params: [] }],
    });
    expect(result.enqueued).toBe(1);
    expect(
      String(state.tables[OUTBOUND_QUEUE_TABLE][0].idempotency_key),
    ).toMatch(/^direct:/);
    expect(state.tables[OUTBOUND_QUEUE_TABLE][0].broadcast_id).toBeNull();
  });

  it('refuses to enqueue rows for a cancelled broadcast', async () => {
    const { db, state } = makeDb({
      broadcasts: [
        { id: 'bc-1', account_id: 'acct-1', status: 'cancelled' },
      ],
    });
    await expect(
      enqueueBroadcastRecipients(db, {
        ...baseInput,
        recipients: [
          { recipientRowId: 'r-1', phone: '14155550123', params: [] },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'broadcast_cancelled',
      status: 409,
    });
    expect(state.upserts).toHaveLength(0);
    expect(state.tables[OUTBOUND_QUEUE_TABLE]).toHaveLength(0);
  });
});

describe('enqueuePendingBroadcastRecipients', () => {
  const templateRow = {
    ...TEMPLATE,
    account_id: 'acct-1',
    status: 'APPROVED',
    source: 'local',
    meta_template_id: null,
  };

  function fixture(overrides: Record<string, Row[]> = {}) {
    return makeDb({
      whatsapp_config: [{ account_id: 'acct-1', provider: 'baileys' }],
      broadcasts: [
        {
          id: 'bc-1',
          account_id: 'acct-1',
          template_name: 'promo',
          template_language: 'en_US',
        },
      ],
      message_templates: [templateRow],
      broadcast_recipients: [
        {
          id: 'r-1',
          broadcast_id: 'bc-1',
          status: 'pending',
          created_at: '2027-01-01T00:00:01Z',
          template_params: ['Ann'],
          contact: { phone: '+14155550123' },
        },
        {
          id: 'r-2',
          broadcast_id: 'bc-1',
          status: 'pending',
          created_at: '2027-01-01T00:00:02Z',
          template_params: ['Bob'],
          contact: { phone: 'not-a-phone' },
        },
        {
          id: 'r-3',
          broadcast_id: 'bc-1',
          status: 'pending',
          created_at: '2027-01-01T00:00:03Z',
          template_params: ['Cy'],
          contact: [{ phone: '+14155550125' }],
        },
      ],
      ...overrides,
    });
  }

  it('enqueues pending recipients, stamps unsendable ones failed and passes messageParams', async () => {
    const { db, state } = fixture();
    const result = await enqueuePendingBroadcastRecipients(db, {
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      messageParams: { headerMediaUrl: 'https://cdn.example.com/header.png' },
    });

    expect(result).toMatchObject({
      broadcastId: 'bc-1',
      enqueued: 2,
      requeued: 0,
      skipped: 0,
      unsendable: 1,
      remaining: 0,
    });
    const failed = state.tables.broadcast_recipients.find((r) => r.id === 'r-2');
    expect(failed).toMatchObject({
      status: 'failed',
      error_message: 'No valid phone number on contact',
    });
    const queue = state.tables[OUTBOUND_QUEUE_TABLE];
    expect(queue.map((q) => q.recipient_id)).toEqual(['r-1', 'r-3']);
    expect(queue[0].payload).toMatchObject({
      to: '14155550123',
      templateParams: ['Ann'],
      messageParams: { headerMediaUrl: 'https://cdn.example.com/header.png' },
    });
  });

  it('enqueues a LID-only contact by its WhatsApp Web JID', async () => {
    const { db, state } = fixture({
      broadcast_recipients: [
        {
          id: 'r-lid',
          broadcast_id: 'bc-1',
          status: 'pending',
          created_at: '2027-01-01T00:00:01Z',
          template_params: ['Lid'],
          contact: { phone: '', wa_lid: '123456789012345@lid' },
        },
        {
          id: 'r-jid',
          broadcast_id: 'bc-1',
          status: 'pending',
          created_at: '2027-01-01T00:00:02Z',
          template_params: ['Jid'],
          contact: { phone: '', wa_jid: '15551230000@s.whatsapp.net' },
        },
        {
          id: 'r-none',
          broadcast_id: 'bc-1',
          status: 'pending',
          created_at: '2027-01-01T00:00:03Z',
          template_params: [],
          contact: { phone: '', wa_jid: null, wa_lid: null },
        },
      ],
    });
    const result = await enqueuePendingBroadcastRecipients(db, {
      accountId: 'acct-1',
      broadcastId: 'bc-1',
    });
    expect(result).toMatchObject({ enqueued: 2, unsendable: 1, remaining: 0 });
    const queue = state.tables[OUTBOUND_QUEUE_TABLE];
    expect(queue.map((q) => (q.payload as { to: string }).to)).toEqual([
      '123456789012345@lid',
      '15551230000@s.whatsapp.net',
    ]);
    const failed = state.tables.broadcast_recipients.find((r) => r.id === 'r-none');
    expect(failed).toMatchObject({ status: 'failed' });
  });

  it('is idempotent on a second call while the worker has not finished', async () => {
    const { db, state } = fixture();
    const first = await enqueuePendingBroadcastRecipients(db, {
      accountId: 'acct-1',
      broadcastId: 'bc-1',
    });
    const second = await enqueuePendingBroadcastRecipients(db, {
      accountId: 'acct-1',
      broadcastId: 'bc-1',
    });
    expect(first.enqueued).toBe(2);
    expect(second).toMatchObject({ enqueued: 0, requeued: 0, skipped: 2 });
    expect(state.tables[OUTBOUND_QUEUE_TABLE]).toHaveLength(2);
  });

  it('rejects non-Baileys accounts', async () => {
    const { db } = fixture({
      whatsapp_config: [{ account_id: 'acct-1', provider: 'cloud_api' }],
    });
    await expect(
      enqueuePendingBroadcastRecipients(db, {
        accountId: 'acct-1',
        broadcastId: 'bc-1',
      }),
    ).rejects.toMatchObject({ code: 'not_baileys', status: 400 });
  });

  it('rejects a broadcast that does not belong to the account', async () => {
    const { db } = fixture({ broadcasts: [] });
    await expect(
      enqueuePendingBroadcastRecipients(db, {
        accountId: 'acct-1',
        broadcastId: 'bc-1',
      }),
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('rejects a cancelled broadcast without enqueueing or stamping recipients', async () => {
    const { db, state } = fixture({
      broadcasts: [
        {
          id: 'bc-1',
          account_id: 'acct-1',
          template_name: 'promo',
          template_language: 'en_US',
          status: 'cancelled',
        },
      ],
    });
    await expect(
      enqueuePendingBroadcastRecipients(db, {
        accountId: 'acct-1',
        broadcastId: 'bc-1',
      }),
    ).rejects.toMatchObject({
      code: 'broadcast_cancelled',
      status: 409,
    });
    expect(state.tables[OUTBOUND_QUEUE_TABLE]).toHaveLength(0);
    expect(
      state.tables.broadcast_recipients.every((r) => r.status === 'pending'),
    ).toBe(true);
  });

  it('requires a local template row for Baileys', async () => {
    const { db } = fixture({ message_templates: [] });
    await expect(
      enqueuePendingBroadcastRecipients(db, {
        accountId: 'acct-1',
        broadcastId: 'bc-1',
      }),
    ).rejects.toMatchObject({ code: 'template_not_found', status: 400 });
  });

  it('finalizes the broadcast when every pending recipient is unsendable', async () => {
    const { db, state } = fixture({
      broadcasts: [
        {
          id: 'bc-1',
          account_id: 'acct-1',
          template_name: 'promo',
          template_language: 'en_US',
          status: 'sending',
        },
      ],
      broadcast_recipients: [
        {
          id: 'r-bad',
          broadcast_id: 'bc-1',
          status: 'pending',
          created_at: '2027-01-01T00:00:01Z',
          template_params: [],
          contact: { phone: 'not-a-phone' },
        },
      ],
    });
    const result = await enqueuePendingBroadcastRecipients(db, {
      accountId: 'acct-1',
      broadcastId: 'bc-1',
    });
    expect(result).toMatchObject({ enqueued: 0, unsendable: 1, remaining: 0 });
    expect(state.tables.broadcasts[0].status).toBe('failed');
  });

  it('reports remaining pending recipients beyond the per-request cap', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      id: `r-${i}`,
      broadcast_id: 'bc-1',
      status: 'pending',
      created_at: `2027-01-01T00:00:0${i}Z`,
      template_params: [],
      contact: { phone: `+1415555010${i}` },
    }));
    const { db } = fixture({ broadcast_recipients: many });
    const result = await enqueuePendingBroadcastRecipients(db, {
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      maxPerRequest: 2,
    });
    expect(result.enqueued).toBe(2);
    expect(result.remaining).toBe(3);
  });
});

describe('getBroadcastQueueStatus', () => {
  it('reports queue depth, recipient counts and done state', async () => {
    const { db } = makeDb({
      whatsapp_config: [{ account_id: 'acct-1', provider: 'baileys' }],
      broadcasts: [
        {
          id: 'bc-1',
          account_id: 'acct-1',
          status: 'sending',
          total_recipients: 3,
          sent_count: 1,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        },
      ],
      [OUTBOUND_QUEUE_TABLE]: [
        { id: 'q-1', broadcast_id: 'bc-1', status: 'sent' },
        { id: 'q-2', broadcast_id: 'bc-1', status: 'queued' },
        { id: 'q-3', broadcast_id: 'bc-1', status: 'processing' },
      ],
      broadcast_recipients: [
        { id: 'r-1', broadcast_id: 'bc-1', status: 'sent' },
        { id: 'r-2', broadcast_id: 'bc-1', status: 'pending' },
        { id: 'r-3', broadcast_id: 'bc-1', status: 'pending' },
      ],
    });

    const status = await getBroadcastQueueStatus(db, 'acct-1', 'bc-1');
    expect(status.provider).toBe('baileys');
    expect(status.broadcast).toMatchObject({
      id: 'bc-1',
      status: 'sending',
      total_recipients: 3,
      sent_count: 1,
    });
    expect(status.queue).toEqual({
      queued: 1,
      processing: 1,
      sent: 1,
      failed: 0,
      cancelled: 0,
      total: 3,
    });
    expect(status.pending_recipients).toBe(2);
    expect(status.done).toBe(false);
  });

  it('is done once nothing is queued or processing', async () => {
    const { db } = makeDb({
      broadcasts: [
        {
          id: 'bc-1',
          account_id: 'acct-1',
          status: 'sent',
          total_recipients: 1,
          sent_count: 1,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        },
      ],
      [OUTBOUND_QUEUE_TABLE]: [
        { id: 'q-1', broadcast_id: 'bc-1', status: 'sent' },
      ],
    });
    const status = await getBroadcastQueueStatus(db, 'acct-1', 'bc-1');
    expect(status.done).toBe(true);
    expect(status.provider).toBe('cloud_api');
  });

  it('throws not_found for another account', async () => {
    const { db } = makeDb({ broadcasts: [] });
    await expect(
      getBroadcastQueueStatus(db, 'acct-1', 'bc-1'),
    ).rejects.toBeInstanceOf(BroadcastQueueError);
  });

  it('reports a cancelled broadcast as done and never stale', async () => {
    const { db } = makeDb({
      broadcasts: [
        {
          id: 'bc-1',
          account_id: 'acct-1',
          status: 'cancelled',
          total_recipients: 2,
          sent_count: 1,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        },
      ],
      [OUTBOUND_QUEUE_TABLE]: [
        { id: 'q-1', broadcast_id: 'bc-1', status: 'cancelled' },
        { id: 'q-2', broadcast_id: 'bc-1', status: 'queued' },
      ],
      broadcast_recipients: [
        { id: 'r-1', broadcast_id: 'bc-1', status: 'sent' },
        { id: 'r-2', broadcast_id: 'bc-1', status: 'cancelled' },
      ],
    });
    const status = await getBroadcastQueueStatus(db, 'acct-1', 'bc-1');
    expect(status.done).toBe(true);
    expect(status.stale).toBe(false);
    expect(status.queue).toMatchObject({ queued: 1, cancelled: 1, total: 2 });
    expect(status.pending_recipients).toBe(0);
  });

  it('flags stale active rows when a processing lease expired or a queued row is overdue', async () => {
    const base = {
      whatsapp_config: [{ account_id: 'acct-1', provider: 'baileys' }],
      broadcasts: [
        {
          id: 'bc-1',
          account_id: 'acct-1',
          status: 'sending',
          total_recipients: 1,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        },
      ],
      broadcast_recipients: [{ id: 'r-1', broadcast_id: 'bc-1', status: 'pending' }],
    };
    const fresh = makeDb({
      ...base,
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-1',
          broadcast_id: 'bc-1',
          status: 'processing',
          lease_until: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    });
    expect((await getBroadcastQueueStatus(fresh.db, 'acct-1', 'bc-1')).stale).toBe(
      false,
    );

    const expired = makeDb({
      ...base,
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-1',
          broadcast_id: 'bc-1',
          status: 'processing',
          lease_until: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    });
    expect(
      (await getBroadcastQueueStatus(expired.db, 'acct-1', 'bc-1')).stale,
    ).toBe(true);

    const overdue = makeDb({
      ...base,
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-1',
          broadcast_id: 'bc-1',
          status: 'queued',
          next_attempt_at: new Date(Date.now() - 10 * 60_000).toISOString(),
        },
      ],
    });
    expect(
      (await getBroadcastQueueStatus(overdue.db, 'acct-1', 'bc-1')).stale,
    ).toBe(true);
  });
});

describe('cancelActiveBroadcastQueueRows', () => {
  it('cancels only queued rows of the given account and broadcast', async () => {
    const { db, state } = makeDb({
      [OUTBOUND_QUEUE_TABLE]: [
        { id: 'q-1', account_id: 'acct-1', broadcast_id: 'bc-1', status: 'queued' },
        {
          id: 'q-2',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          status: 'processing',
          lease_owner: 'worker-1',
          lease_until: '2027-01-01T00:00:00Z',
        },
        { id: 'q-3', account_id: 'acct-1', broadcast_id: 'bc-1', status: 'sent' },
        { id: 'q-4', account_id: 'acct-2', broadcast_id: 'bc-2', status: 'queued' },
      ],
    });
    const cancelled = await cancelActiveBroadcastQueueRows(db, 'acct-1', 'bc-1');
    expect(cancelled).toBe(1);
    const byId = new Map(
      state.tables[OUTBOUND_QUEUE_TABLE].map((r) => [r.id as string, r]),
    );
    expect(byId.get('q-1')).toMatchObject({ status: 'cancelled', lease_owner: null });
    // Processing rows keep their worker lease so the in-flight send can
    // still complete through the lease-checked completion RPC.
    expect(byId.get('q-2')).toMatchObject({
      status: 'processing',
      lease_owner: 'worker-1',
    });
    expect(byId.get('q-3')).toMatchObject({ status: 'sent' });
    expect(byId.get('q-4')).toMatchObject({ status: 'queued' });
  });

  it('lets a force-resume re-enqueue queued recipients without touching an in-flight row', async () => {
    const { db, state } = makeDb({
      [OUTBOUND_QUEUE_TABLE]: [
        {
          id: 'q-queued',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-1',
          status: 'queued',
        },
        {
          id: 'q-processing',
          account_id: 'acct-1',
          broadcast_id: 'bc-1',
          idempotency_key: 'broadcast:bc-1:r-2',
          status: 'processing',
          lease_owner: 'worker-1',
          lease_until: '2027-01-01T00:00:00Z',
        },
      ],
      broadcast_recipients: [
        { id: 'r-1', broadcast_id: 'bc-1', status: 'pending' },
        { id: 'r-2', broadcast_id: 'bc-1', status: 'pending' },
      ],
    });

    await cancelActiveBroadcastQueueRows(db, 'acct-1', 'bc-1');
    const result = await enqueueBroadcastRecipients(db, {
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      templateRow: TEMPLATE,
      resetRecipientsToPending: true,
      recipients: [
        { recipientRowId: 'r-1', phone: '14155550123', params: ['Ann'] },
        { recipientRowId: 'r-2', phone: '14155550124', params: ['Bob'] },
      ],
    });

    expect(result).toEqual({ enqueued: 0, requeued: 1, skipped: 1 });
    const byKey = new Map(
      state.tables[OUTBOUND_QUEUE_TABLE].map((r) => [
        r.idempotency_key as string,
        r,
      ]),
    );
    expect(byKey.get('broadcast:bc-1:r-1')).toMatchObject({ status: 'queued' });
    expect(byKey.get('broadcast:bc-1:r-2')).toMatchObject({
      status: 'processing',
      lease_owner: 'worker-1',
    });
  });
});
