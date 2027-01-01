// ============================================================
// POST /api/v1/broadcasts/{id}/cancel — cancel an active or queued
// broadcast (scope: broadcasts:send).
//
// Cancels pending recipients and queued/in-flight queue rows
// atomically and marks the broadcast `cancelled`. Messages already
// sent are preserved; an in-flight message may still complete as sent.
// Idempotent: cancelling an already-cancelled broadcast returns 200
// with `already_cancelled: true`. Finished broadcasts (`sent` /
// `failed`) return 409 `not_cancellable`; another account's broadcast
// returns 404 `not_found`. A cancelled broadcast cannot be resumed.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { isUuid } from '@/lib/api/v1/pagination';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { cancelBroadcast } from '@/lib/whatsapp/broadcast-cancel';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    const { id } = await params;
    if (!isUuid(id)) return fail('not_found', 'Broadcast not found', 404);

    const result = await cancelBroadcast(ctx.supabase, ctx.accountId, id);

    return ok({
      broadcast_id: result.broadcastId,
      status: result.status,
      already_cancelled: result.alreadyCancelled,
      cancelled_recipients: result.cancelledRecipients,
      cancelled_queue_rows: result.cancelledQueueRows,
      in_flight: result.inFlight,
    });
  } catch (err) {
    if (err instanceof BroadcastError) {
      return fail(err.code, err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
}
