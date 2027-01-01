import { beforeEach, describe, expect, it, vi } from 'vitest';

let callerRole: string | null = 'agent';

const h = vi.hoisted(() => ({
  claimBroadcastDelivery: vi.fn(),
  releaseBroadcastDelivery: vi.fn(async () => {}),
  planBroadcastResume: vi.fn(),
  markBroadcastSending: vi.fn(async () => {}),
  enqueueBroadcastPlan: vi.fn(),
  finalizeBroadcastStatus: vi.fn(async () => {}),
  cancelActiveBroadcastQueueRows: vi.fn(async () => 0),
}));

vi.mock('@/lib/whatsapp/broadcast-resume', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-resume')>();
  return {
    ...actual,
    claimBroadcastDelivery: h.claimBroadcastDelivery,
    releaseBroadcastDelivery: h.releaseBroadcastDelivery,
    planBroadcastResume: h.planBroadcastResume,
    markBroadcastSending: h.markBroadcastSending,
  };
});

vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>();
  return {
    ...actual,
    enqueueBroadcastPlan: h.enqueueBroadcastPlan,
    finalizeBroadcastStatus: h.finalizeBroadcastStatus,
  };
});

vi.mock('@/lib/whatsapp/broadcast-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-queue')>();
  return {
    ...actual,
    cancelActiveBroadcastQueueRows: h.cancelActiveBroadcastQueueRows,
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

import { POST } from './route';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { BroadcastQueueError } from '@/lib/whatsapp/broadcast-queue';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const ctx = { params: Promise.resolve({ id: 'bc-1' }) };

function post(body: unknown = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/broadcast/bc-1/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    ctx,
  );
}

function baileysPlan() {
  return {
    broadcastId: 'bc-1',
    accountId: 'acct-1',
    provider: 'baileys',
    templateName: 'promo',
    templateLanguage: 'en_US',
    phoneNumberId: '',
    accessToken: '',
    templateRow: null,
    planned: [{ recipientRowId: 'r-1', phone: '14155550123', params: [] }],
    rejected: 0,
  };
}

beforeEach(() => {
  __resetRateLimitForTests();
  callerRole = 'agent';
  supabaseMock = makeSupabaseMock();
  h.claimBroadcastDelivery.mockReset();
  h.releaseBroadcastDelivery.mockReset();
  h.planBroadcastResume.mockReset();
  h.markBroadcastSending.mockReset();
  h.enqueueBroadcastPlan.mockReset();
  h.finalizeBroadcastStatus.mockReset();
  h.cancelActiveBroadcastQueueRows.mockReset();
  h.releaseBroadcastDelivery.mockResolvedValue(undefined);
  h.markBroadcastSending.mockResolvedValue(undefined);
  h.finalizeBroadcastStatus.mockResolvedValue(undefined);
  h.cancelActiveBroadcastQueueRows.mockResolvedValue(0);
});

describe('POST /api/whatsapp/broadcast/[id]/resume — cancellation conflicts', () => {
  it('rejects resuming a cancelled broadcast with 409 broadcast_cancelled and releases the claim', async () => {
    h.claimBroadcastDelivery.mockResolvedValue(true);
    h.planBroadcastResume.mockRejectedValue(
      new BroadcastError(
        'broadcast_cancelled',
        'This broadcast was cancelled and cannot be resumed',
        409
      )
    );

    const res = await post({ scope: 'pending' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'This broadcast was cancelled and cannot be resumed',
      code: 'broadcast_cancelled',
    });
    expect(h.releaseBroadcastDelivery).toHaveBeenCalledWith(supabaseMock, 'bc-1');
    expect(h.enqueueBroadcastPlan).not.toHaveBeenCalled();
    expect(h.cancelActiveBroadcastQueueRows).not.toHaveBeenCalled();
  });

  it('rejects force-resume of a cancelled broadcast the same way', async () => {
    h.claimBroadcastDelivery.mockResolvedValue(true);
    h.planBroadcastResume.mockRejectedValue(
      new BroadcastError(
        'broadcast_cancelled',
        'This broadcast was cancelled and cannot be resumed',
        409
      )
    );

    const res = await post({ scope: 'pending', force: true });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('broadcast_cancelled');
    expect(h.cancelActiveBroadcastQueueRows).not.toHaveBeenCalled();
    expect(h.enqueueBroadcastPlan).not.toHaveBeenCalled();
  });

  it('maps a cancel that races the enqueue to 409 broadcast_cancelled', async () => {
    h.claimBroadcastDelivery.mockResolvedValue(true);
    h.planBroadcastResume.mockResolvedValue({
      plan: baileysPlan(),
      remaining: 0,
      unsendable: 0,
    });
    h.enqueueBroadcastPlan.mockRejectedValue(
      new BroadcastQueueError(
        'broadcast_cancelled',
        'This broadcast was cancelled and cannot be queued',
        409
      )
    );

    const res = await post({ scope: 'pending' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'This broadcast was cancelled and cannot be queued',
      code: 'broadcast_cancelled',
    });
    expect(h.releaseBroadcastDelivery).toHaveBeenCalledWith(supabaseMock, 'bc-1');
  });

  it('rejects unknown scopes with 400 invalid_scope before claiming', async () => {
    const res = await post({ scope: 'cancelled' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'scope must be one of pending, failed or all',
      code: 'invalid_scope',
    });
    expect(h.claimBroadcastDelivery).not.toHaveBeenCalled();
  });

  it('returns 409 when another delivery pass already holds the claim', async () => {
    h.claimBroadcastDelivery.mockResolvedValue(false);
    const res = await post({ scope: 'pending' });
    expect(res.status).toBe(409);
    expect(h.planBroadcastResume).not.toHaveBeenCalled();
  });

  it('refuses viewers (read-only role)', async () => {
    callerRole = 'viewer';
    const res = await post({ scope: 'pending' });
    expect(res.status).toBe(403);
    expect(h.claimBroadcastDelivery).not.toHaveBeenCalled();
  });
});
