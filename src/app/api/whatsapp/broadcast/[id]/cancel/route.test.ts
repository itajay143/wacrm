import { beforeEach, describe, expect, it, vi } from 'vitest';

let callerRole: string | null = 'agent';
let signedIn = true;

const h = vi.hoisted(() => ({
  cancelBroadcast: vi.fn(),
}));

vi.mock('@/lib/whatsapp/broadcast-cancel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-cancel')>();
  return {
    ...actual,
    cancelBroadcast: h.cancelBroadcast,
  };
});

function makeSupabaseMock() {
  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: signedIn ? { id: 'user-1' } : null },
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
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const ctx = { params: Promise.resolve({ id: 'bc-1' }) };

function post() {
  return POST(
    new Request('http://localhost/api/whatsapp/broadcast/bc-1/cancel', {
      method: 'POST',
    }),
    ctx,
  );
}

beforeEach(() => {
  __resetRateLimitForTests();
  callerRole = 'agent';
  signedIn = true;
  h.cancelBroadcast.mockReset();
  supabaseMock = makeSupabaseMock();
});

describe('POST /api/whatsapp/broadcast/[id]/cancel', () => {
  it('cancels a broadcast for an agent and returns the counts', async () => {
    h.cancelBroadcast.mockResolvedValue({
      broadcastId: 'bc-1',
      status: 'cancelled',
      alreadyCancelled: false,
      cancelledRecipients: 4,
      cancelledQueueRows: 5,
      inFlight: 1,
    });

    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      broadcast_id: 'bc-1',
      status: 'cancelled',
      already_cancelled: false,
      cancelled_recipients: 4,
      cancelled_queue_rows: 5,
      in_flight: 1,
    });
    expect(h.cancelBroadcast).toHaveBeenCalledWith(supabaseMock, 'acct-1', 'bc-1');
  });

  it('returns an idempotent success for an already-cancelled broadcast', async () => {
    h.cancelBroadcast.mockResolvedValue({
      broadcastId: 'bc-1',
      status: 'cancelled',
      alreadyCancelled: true,
      cancelledRecipients: 0,
      cancelledQueueRows: 0,
      inFlight: 0,
    });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      already_cancelled: true,
      cancelled_recipients: 0,
    });
  });

  it('refuses viewers (read-only role)', async () => {
    callerRole = 'viewer';
    const res = await post();
    expect(res.status).toBe(403);
    expect(h.cancelBroadcast).not.toHaveBeenCalled();
  });

  it('returns 401 when not signed in', async () => {
    signedIn = false;
    callerRole = null;
    const res = await post();
    expect(res.status).toBe(401);
    expect(h.cancelBroadcast).not.toHaveBeenCalled();
  });

  it('maps a missing or cross-tenant broadcast to 404', async () => {
    h.cancelBroadcast.mockRejectedValue(
      new BroadcastError('not_found', 'Broadcast not found', 404),
    );
    const res = await post();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'Broadcast not found',
      code: 'not_found',
    });
  });

  it('maps a finished broadcast to 409 not_cancellable', async () => {
    h.cancelBroadcast.mockRejectedValue(
      new BroadcastError(
        'not_cancellable',
        'Broadcast is already sent and cannot be cancelled',
        409,
      ),
    );
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Broadcast is already sent and cannot be cancelled',
      code: 'not_cancellable',
    });
  });

  it('collapses unexpected errors to 500', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      h.cancelBroadcast.mockRejectedValue(new Error('boom'));
      const res = await post();
      expect(res.status).toBe(500);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
