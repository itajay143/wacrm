// ============================================================
// GET/POST /api/whatsapp/broadcast/[id]/queue
//
// App-side half of the WhatsApp Web (Baileys) broadcast queue.
//
//   POST — enqueue the broadcast's pending recipients into
//          `whatsapp_outbound_queue` (idempotent; one queue row per
//          recipient). The worker claims the rows, paces the sends and
//          updates `broadcast_recipients` + the aggregate counts.
//   GET  — poll view for the wizard hook and the detail page: recipient
//          counts + queue depth by status.
//
// Only used for `provider = 'baileys'` accounts; Cloud API keeps the
// browser-batch / Meta fan-out path unchanged.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  BroadcastQueueError,
  enqueuePendingBroadcastRecipients,
  getBroadcastQueueStatus,
  sanitizeTemplateMessageParams,
} from '@/lib/whatsapp/broadcast-queue';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: RouteContext) {
  try {
    // Same gate as the batch send / resume endpoints: running a
    // broadcast is a write, viewers are read-only.
    const { accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`broadcast:${userId}`, RATE_LIMITS.broadcast);
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const messageParams = sanitizeTemplateMessageParams(
      (body as { messageParams?: unknown } | null)?.messageParams,
    );

    const result = await enqueuePendingBroadcastRecipients(supabaseAdmin(), {
      accountId,
      broadcastId: id,
      messageParams,
    });

    return NextResponse.json(
      {
        success: true,
        broadcast_id: id,
        ...result,
      },
      { status: 202 },
    );
  } catch (error) {
    if (error instanceof BroadcastQueueError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error('Error in broadcast queue POST:', error);
    return toErrorResponse(error);
  }
}

export async function GET(_request: Request, { params }: RouteContext) {
  try {
    const { accountId } = await requireRole('viewer');
    const { id } = await params;
    const status = await getBroadcastQueueStatus(
      supabaseAdmin(),
      accountId,
      id,
    );
    return NextResponse.json({ success: true, ...status });
  } catch (error) {
    if (error instanceof BroadcastQueueError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error('Error in broadcast queue GET:', error);
    return toErrorResponse(error);
  }
}
