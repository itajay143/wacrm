import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cancelBroadcast: vi.fn(),
  scopeArgs: [] as unknown[],
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async (_request: Request, scopes?: unknown) => {
    mocks.scopeArgs.push(scopes);
    return {
      supabase: { __client: true },
      accountId: 'account-1',
    };
  }),
}));

vi.mock('@/lib/whatsapp/broadcast-cancel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/broadcast-cancel')>();
  return {
    ...actual,
    cancelBroadcast: mocks.cancelBroadcast,
  };
});

import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { POST } from './route';

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';

function req(id = ID) {
  return POST(
    new Request(`https://x.test/api/v1/broadcasts/${id}/cancel`, {
      method: 'POST',
    }),
    { params: Promise.resolve({ id }) }
  );
}

beforeEach(() => {
  mocks.cancelBroadcast.mockReset();
  mocks.scopeArgs = [];
});

describe('POST /api/v1/broadcasts/{id}/cancel', () => {
  it('cancels with the broadcasts:send scope and returns the envelope', async () => {
    mocks.cancelBroadcast.mockResolvedValue({
      broadcastId: ID,
      status: 'cancelled',
      alreadyCancelled: false,
      cancelledRecipients: 7,
      cancelledQueueRows: 8,
      inFlight: 1,
    });

    const res = await req();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: {
        broadcast_id: ID,
        status: 'cancelled',
        already_cancelled: false,
        cancelled_recipients: 7,
        cancelled_queue_rows: 8,
        in_flight: 1,
      },
    });
    expect(mocks.scopeArgs).toEqual(['broadcasts:send']);
    expect(mocks.cancelBroadcast).toHaveBeenCalledWith(
      { __client: true },
      'account-1',
      ID
    );
  });

  it('is idempotent for an already-cancelled broadcast', async () => {
    mocks.cancelBroadcast.mockResolvedValue({
      broadcastId: ID,
      status: 'cancelled',
      alreadyCancelled: true,
      cancelledRecipients: 0,
      cancelledQueueRows: 0,
      inFlight: 0,
    });
    const res = await req();
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({
      status: 'cancelled',
      already_cancelled: true,
    });
  });

  it('returns 404 for a malformed id without calling the RPC', async () => {
    const res = await req('not-a-uuid');
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
    expect(mocks.cancelBroadcast).not.toHaveBeenCalled();
  });

  it('maps a missing or foreign broadcast to 404', async () => {
    mocks.cancelBroadcast.mockRejectedValue(
      new BroadcastError('not_found', 'Broadcast not found', 404)
    );
    const res = await req();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: 'not_found', message: 'Broadcast not found' },
    });
  });

  it('maps a finished broadcast to 409 not_cancellable', async () => {
    mocks.cancelBroadcast.mockRejectedValue(
      new BroadcastError(
        'not_cancellable',
        'Broadcast is already failed and cannot be cancelled',
        409
      )
    );
    const res = await req();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: 'not_cancellable',
        message: 'Broadcast is already failed and cannot be cancelled',
      },
    });
  });

  it('maps an internal failure to the generic 500 envelope', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.cancelBroadcast.mockRejectedValue(
        new BroadcastError('internal', 'Failed to cancel broadcast', 500)
      );
      const res = await req();
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe('internal');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
