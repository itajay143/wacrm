// ============================================================
// Broadcast cancellation (GAP-19).
//
// Cancelling a broadcast is one atomic database call
// (`cancel_broadcast`, migration 085): the account-scoped broadcast row
// is locked, pending recipients become `cancelled`, queued/processing
// queue rows become `cancelled`, and the broadcast flips to its
// terminal `cancelled` status with the delivery mutex cleared.
//
//   - Idempotent: cancelling an already-cancelled broadcast returns
//     `already_cancelled` as a no-op.
//   - Finished broadcasts (`sent` / `failed`) are not cancellable.
//   - Cancelled broadcasts are terminal: resume / force-resume reject
//     them, finalization never overwrites them, and the worker claim
//     skips their queue rows.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import {
  CANCELLABLE_BROADCAST_STATUSES,
  TERMINAL_BROADCAST_STATUSES,
  isBroadcastCancellable,
  isTerminalBroadcastStatus,
} from '@/lib/broadcast-status';

export {
  CANCELLABLE_BROADCAST_STATUSES,
  TERMINAL_BROADCAST_STATUSES,
  isBroadcastCancellable,
  isTerminalBroadcastStatus,
};

export interface CancelBroadcastResult {
  broadcastId: string;
  status: 'cancelled';
  /** True when the broadcast was already cancelled (idempotent no-op). */
  alreadyCancelled: boolean;
  cancelledRecipients: number;
  cancelledQueueRows: number;
  /** Queue rows that were processing (in flight) when cancel ran. */
  inFlight: number;
}

interface CancelRpcResponse {
  status?: string;
  broadcast_status?: string;
  cancelled_recipients?: number | string;
  cancelled_queue_rows?: number | string;
  in_flight?: number | string;
}

function countOf(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function parseRpcResponse(data: unknown): CancelRpcResponse | null {
  if (typeof data === 'string') {
    try {
      const parsed: unknown = JSON.parse(data);
      return parsed && typeof parsed === 'object'
        ? (parsed as CancelRpcResponse)
        : null;
    } catch {
      return null;
    }
  }
  return data && typeof data === 'object' ? (data as CancelRpcResponse) : null;
}

/**
 * Cancel a broadcast atomically. Throws {@link BroadcastError}:
 *   - 404 `not_found` — missing or belongs to another account
 *   - 409 `not_cancellable` — already `sent` or `failed`
 *   - 500 `internal` — database/RPC failure
 */
export async function cancelBroadcast(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string
): Promise<CancelBroadcastResult> {
  const { data, error } = await db.rpc('cancel_broadcast', {
    p_broadcast_id: broadcastId,
    p_account_id: accountId,
  });
  if (error) {
    console.error('[broadcast-cancel] cancel RPC failed:', error.message);
    throw new BroadcastError('internal', 'Failed to cancel broadcast', 500);
  }

  const result = parseRpcResponse(data);
  if (!result || typeof result.status !== 'string') {
    console.error('[broadcast-cancel] unexpected cancel RPC response:', data);
    throw new BroadcastError('internal', 'Failed to cancel broadcast', 500);
  }

  if (result.status === 'not_found') {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }
  if (result.status === 'not_cancellable') {
    const finished = result.broadcast_status ?? 'finished';
    throw new BroadcastError(
      'not_cancellable',
      `Broadcast is already ${finished} and cannot be cancelled`,
      409
    );
  }
  if (result.status === 'cancelled' || result.status === 'already_cancelled') {
    return {
      broadcastId,
      status: 'cancelled',
      alreadyCancelled: result.status === 'already_cancelled',
      cancelledRecipients: countOf(result.cancelled_recipients),
      cancelledQueueRows: countOf(result.cancelled_queue_rows),
      inFlight: countOf(result.in_flight),
    };
  }

  console.error('[broadcast-cancel] unknown cancel RPC status:', result.status);
  throw new BroadcastError('internal', 'Failed to cancel broadcast', 500);
}
