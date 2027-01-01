// ============================================================
// POST /api/whatsapp/broadcast/[id]/cancel
//
// Cancel an active or queued broadcast (GAP-19). One atomic DB call
// (`cancel_broadcast`, migration 085) marks the account-scoped
// broadcast `cancelled`, cancels pending recipients, cancels queued /
// in-flight queue rows and clears the delivery mutex.
//
// Idempotent: cancelling an already-cancelled broadcast returns 200
// with `already_cancelled: true`. Finished broadcasts (`sent` /
// `failed`) return 409 `not_cancellable`. Another account's broadcast
// returns 404 `not_found`.
//
// Same write gate as the other broadcast routes: agents and above;
// viewers are read-only.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { cancelBroadcast } from '@/lib/whatsapp/broadcast-cancel';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: RouteContext) {
  try {
    const { accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(
      `broadcast-cancel:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const result = await cancelBroadcast(supabaseAdmin(), accountId, id);

    return NextResponse.json({
      success: true,
      broadcast_id: result.broadcastId,
      status: result.status,
      already_cancelled: result.alreadyCancelled,
      cancelled_recipients: result.cancelledRecipients,
      cancelled_queue_rows: result.cancelledQueueRows,
      in_flight: result.inFlight,
    });
  } catch (error) {
    if (error instanceof BroadcastError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    console.error('Error in broadcast cancel POST:', error);
    return toErrorResponse(error);
  }
}
