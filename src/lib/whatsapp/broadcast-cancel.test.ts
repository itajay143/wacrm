import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError } from './broadcast-core';
import {
  cancelBroadcast,
  isBroadcastCancellable,
  isTerminalBroadcastStatus,
} from './broadcast-cancel';

function rpcDb(result: { data: unknown; error: { message: string } | null }) {
  const calls: { name: string; args: unknown }[] = [];
  const db = {
    rpc: async (name: string, args: unknown) => {
      calls.push({ name, args });
      return result;
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}

describe('broadcast cancellation helpers', () => {
  it('treats active and queued statuses as cancellable', () => {
    expect(isBroadcastCancellable('draft')).toBe(true);
    expect(isBroadcastCancellable('scheduled')).toBe(true);
    expect(isBroadcastCancellable('sending')).toBe(true);
    expect(isBroadcastCancellable('sent')).toBe(false);
    expect(isBroadcastCancellable('failed')).toBe(false);
    expect(isBroadcastCancellable('cancelled')).toBe(false);
  });

  it('treats sent, failed and cancelled as terminal', () => {
    expect(isTerminalBroadcastStatus('sent')).toBe(true);
    expect(isTerminalBroadcastStatus('failed')).toBe(true);
    expect(isTerminalBroadcastStatus('cancelled')).toBe(true);
    expect(isTerminalBroadcastStatus('sending')).toBe(false);
    expect(isTerminalBroadcastStatus('scheduled')).toBe(false);
  });
});

describe('cancelBroadcast', () => {
  it('calls the account-scoped cancel_broadcast RPC and maps counts', async () => {
    const { db, calls } = rpcDb({
      data: {
        status: 'cancelled',
        broadcast_status: 'cancelled',
        cancelled_recipients: 12,
        cancelled_queue_rows: 13,
        in_flight: 1,
      },
      error: null,
    });

    const result = await cancelBroadcast(db, 'acct-1', 'bc-1');
    expect(calls).toEqual([
      {
        name: 'cancel_broadcast',
        args: { p_broadcast_id: 'bc-1', p_account_id: 'acct-1' },
      },
    ]);
    expect(result).toEqual({
      broadcastId: 'bc-1',
      status: 'cancelled',
      alreadyCancelled: false,
      cancelledRecipients: 12,
      cancelledQueueRows: 13,
      inFlight: 1,
    });
  });

  it('maps already_cancelled to an idempotent no-op result', async () => {
    const { db } = rpcDb({
      data: { status: 'already_cancelled', broadcast_status: 'cancelled' },
      error: null,
    });
    await expect(cancelBroadcast(db, 'acct-1', 'bc-1')).resolves.toEqual({
      broadcastId: 'bc-1',
      status: 'cancelled',
      alreadyCancelled: true,
      cancelledRecipients: 0,
      cancelledQueueRows: 0,
      inFlight: 0,
    });
  });

  it('parses a JSON string response and tolerates string counts', async () => {
    const { db } = rpcDb({
      data: JSON.stringify({
        status: 'cancelled',
        cancelled_recipients: '3',
        cancelled_queue_rows: '2',
        in_flight: '1',
      }),
      error: null,
    });
    const result = await cancelBroadcast(db, 'acct-1', 'bc-1');
    expect(result).toMatchObject({
      cancelledRecipients: 3,
      cancelledQueueRows: 2,
      inFlight: 1,
    });
  });

  it('maps not_found to a 404 BroadcastError (cross-tenant safe)', async () => {
    const { db } = rpcDb({ data: { status: 'not_found' }, error: null });
    await expect(cancelBroadcast(db, 'acct-1', 'bc-other')).rejects.toMatchObject({
      name: 'BroadcastError',
      code: 'not_found',
      status: 404,
    });
  });

  it('maps not_cancellable to a 409 BroadcastError naming the finished status', async () => {
    const { db } = rpcDb({
      data: { status: 'not_cancellable', broadcast_status: 'sent' },
      error: null,
    });
    try {
      await cancelBroadcast(db, 'acct-1', 'bc-1');
      throw new Error('expected cancelBroadcast to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(BroadcastError);
      expect(err).toMatchObject({
        code: 'not_cancellable',
        status: 409,
        message: 'Broadcast is already sent and cannot be cancelled',
      });
    }
  });

  it('wraps RPC errors as 500 internal BroadcastError', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { db } = rpcDb({
        data: null,
        error: { message: 'connection refused' },
      });
      await expect(cancelBroadcast(db, 'acct-1', 'bc-1')).rejects.toMatchObject({
        code: 'internal',
        status: 500,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects an unexpected RPC payload as internal', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { db } = rpcDb({ data: { status: 'mystery' }, error: null });
      await expect(cancelBroadcast(db, 'acct-1', 'bc-1')).rejects.toMatchObject({
        code: 'internal',
        status: 500,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
