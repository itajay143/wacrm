import { beforeEach, describe, expect, it, vi } from 'vitest';

let callerRole: string | null = 'agent';

const h = vi.hoisted(() => ({
  enqueuePendingBroadcastRecipients: vi.fn(),
  getBroadcastQueueStatus: vi.fn(),
  finalizeBroadcastStatus: vi.fn(async () => {}),
}));

vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>();
  return {
    ...actual,
    finalizeBroadcastStatus: (...args: unknown[]) =>
      (h.finalizeBroadcastStatus as (...a: unknown[]) => unknown)(...args),
  };
});

vi.mock('@/lib/whatsapp/broadcast-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-queue')>();
  return {
    ...actual,
    enqueuePendingBroadcastRecipients: h.enqueuePendingBroadcastRecipients,
    getBroadcastQueueStatus: h.getBroadcastQueueStatus,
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
      b.select = () => b;
      b.eq = () => b;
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
        return { data: null, error: null };
      };
      b.single = b.maybeSingle;
      return b;
    }),
  };
}

let supabaseMock = makeSupabaseMock();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}));
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => supabaseMock }));

import { GET, POST } from './route';
import { BroadcastQueueError } from '@/lib/whatsapp/broadcast-queue';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const ctx = { params: Promise.resolve({ id: 'bc-1' }) };

function post(body: unknown = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/broadcast/bc-1/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    ctx,
  );
}

beforeEach(() => {
  __resetRateLimitForTests();
  callerRole = 'agent';
  h.enqueuePendingBroadcastRecipients.mockReset();
  h.getBroadcastQueueStatus.mockReset();
  h.finalizeBroadcastStatus.mockClear();
  supabaseMock = makeSupabaseMock();
});

describe('POST /api/whatsapp/broadcast/[id]/queue', () => {
  it('enqueues pending recipients for an agent and answers 202', async () => {
    h.enqueuePendingBroadcastRecipients.mockResolvedValue({
      broadcastId: 'bc-1',
      enqueued: 3,
      requeued: 0,
      skipped: 0,
      unsendable: 1,
      remaining: 0,
    });

    const res = await post({
      messageParams: {
        headerMediaUrl: ' https://cdn.example.com/header.png ',
        evil: 'dropped',
      },
    });
    const body = await res.json();

    expect(res.status).toBe(202);
    expect(body).toMatchObject({
      success: true,
      broadcast_id: 'bc-1',
      enqueued: 3,
      unsendable: 1,
      remaining: 0,
    });
    const [dbArg, params] = h.enqueuePendingBroadcastRecipients.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(dbArg).toBeDefined();
    expect(params).toEqual({
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      messageParams: { headerMediaUrl: 'https://cdn.example.com/header.png' },
    });
  });

  it('settles the broadcast when every pending recipient was unsendable', async () => {
    h.enqueuePendingBroadcastRecipients.mockResolvedValue({
      broadcastId: 'bc-1',
      enqueued: 0,
      requeued: 0,
      skipped: 0,
      unsendable: 2,
      remaining: 0,
    });

    const res = await post();
    expect(res.status).toBe(202);
    expect(h.finalizeBroadcastStatus).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'bc-1',
    );
  });

  it('does not settle the broadcast while queue rows are in flight', async () => {
    h.enqueuePendingBroadcastRecipients.mockResolvedValue({
      broadcastId: 'bc-1',
      enqueued: 0,
      requeued: 0,
      skipped: 2,
      unsendable: 0,
      remaining: 0,
    });

    const res = await post();
    expect(res.status).toBe(202);
    expect(h.finalizeBroadcastStatus).not.toHaveBeenCalled();
  });

  it('refuses viewers (read-only role)', async () => {
    callerRole = 'viewer';
    const res = await post();
    expect(res.status).toBe(403);
    expect(h.enqueuePendingBroadcastRecipients).not.toHaveBeenCalled();
  });

  it('maps queue errors to their HTTP status', async () => {
    h.enqueuePendingBroadcastRecipients.mockRejectedValue(
      new BroadcastQueueError('template_not_found', 'missing template', 400),
    );
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'template_not_found',
      error: 'missing template',
    });
  });

  it('rejects queueing a cancelled broadcast with 409', async () => {
    h.enqueuePendingBroadcastRecipients.mockRejectedValue(
      new BroadcastQueueError(
        'broadcast_cancelled',
        'This broadcast was cancelled and cannot be queued',
        409,
      ),
    );
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'broadcast_cancelled',
      error: 'This broadcast was cancelled and cannot be queued',
    });
  });
});

describe('GET /api/whatsapp/broadcast/[id]/queue', () => {
  it('returns the poll view for members', async () => {
    callerRole = 'viewer';
    h.getBroadcastQueueStatus.mockResolvedValue({
      provider: 'baileys',
      broadcast: { id: 'bc-1', status: 'sending' },
      queue: { queued: 2, processing: 1, sent: 0, failed: 0, cancelled: 0, total: 3 },
      pending_recipients: 3,
      done: false,
    });
    const res = await GET(new Request('http://localhost/x'), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      provider: 'baileys',
      queue: { queued: 2, processing: 1 },
      done: false,
    });
  });

  it('maps a missing broadcast to 404', async () => {
    h.getBroadcastQueueStatus.mockRejectedValue(
      new BroadcastQueueError('not_found', 'Broadcast not found', 404),
    );
    const res = await GET(new Request('http://localhost/x'), ctx);
    expect(res.status).toBe(404);
  });
});
