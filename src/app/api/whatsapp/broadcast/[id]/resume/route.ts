// ============================================================
// POST /api/whatsapp/broadcast/[id]/resume   (issue #472)
//
// Delivers the recipients of an existing broadcast that still need
// sending, server-side. Three things use it:
//
//   - "Resume" on a campaign abandoned when its browser tab closed
//     mid-send (the wizard drives the initial fan-out from the tab).
//   - "Retry failed" — the reporter's ask.
//   - Both at once (`scope: 'all'`).
//
// Responds 202 as soon as the pass is claimed and planned; the fan-out
// runs in `after()`. Poll the broadcast row for progress, same as the
// public API's create endpoint.
// ============================================================

import { NextResponse } from 'next/server';
import { after } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  BroadcastError,
  deliverBroadcast,
  enqueueBroadcastPlan,
  finalizeBroadcastStatus,
} from '@/lib/whatsapp/broadcast-core';
import {
  BroadcastQueueError,
  cancelActiveBroadcastQueueRows,
} from '@/lib/whatsapp/broadcast-queue';
import {
  claimBroadcastDelivery,
  markBroadcastSending,
  parseResumeScope,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

// The fan-out below is sequential over up to 1 000 recipients.
export const maxDuration = 300;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let claimedId: string | null = null;
  let accountIdForCleanup: string | null = null;

  try {
    // Same gate as the batch send endpoint: running a broadcast is a
    // write, and viewers are read-only. Resuming is no different — it
    // puts real messages on real phones.
    const { supabase, accountId, userId } = await requireRole('agent');
    accountIdForCleanup = accountId;

    const limit = checkRateLimit(
      `broadcast-resume:${userId}`,
      RATE_LIMITS.broadcast
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    // Reject unknown scopes instead of silently falling back to
    // 'pending' — a typo (or a stale client sending `cancelled`) must
    // not re-send pending recipients by surprise.
    const scope = parseResumeScope(body?.scope);
    if (!scope) {
      return NextResponse.json(
        { error: t('broadcast.invalidScope'), code: 'invalid_scope' },
        { status: 400 }
      );
    }
    const force = body?.force === true;

    // Claim BEFORE planning. Two clicks on Resume, or a click while an
    // earlier pass is still running, would otherwise both build a plan
    // from the same 'pending' rows and message everyone twice — and a
    // WhatsApp message cannot be recalled. The claim is one conditional
    // UPDATE, so exactly one caller wins.
    const claimed = await claimBroadcastDelivery(supabase, accountId, id);
    if (!claimed) {
      return NextResponse.json(
        {
          error:
            t('broadcast.alreadyRunning'),
        },
        { status: 409 }
      );
    }
    claimedId = id;

    const { plan, remaining, unsendable } = await planBroadcastResume(
      supabase,
      accountId,
      id,
      scope
    );

    const admin = supabaseAdmin();

    // Baileys: enqueue synchronously so the response reports what was
    // actually queued (not just planned) and an all-skipped / empty pass
    // can settle the broadcast immediately. The worker sends in the
    // background and finalizes when the queue drains.
    if (plan.provider === 'baileys') {
      if (force) {
        await cancelActiveBroadcastQueueRows(admin, accountId, id);
      }
      const enqueued = await enqueueBroadcastPlan(admin, plan);
      await markBroadcastSending(supabase, id);
      const queued = enqueued.enqueued + enqueued.requeued;
      if (queued === 0 && enqueued.skipped === 0) {
        await finalizeBroadcastStatus(admin, accountId, id).catch(() => {});
      }
      claimedId = null;
      await releaseBroadcastDelivery(admin, id).catch(() => {});
      return NextResponse.json(
        {
          success: true,
          broadcast_id: id,
          scope,
          force,
          resuming: plan.planned.length,
          queued,
          skipped: enqueued.skipped,
          remaining,
          unsendable,
        },
        { status: 202 }
      );
    }

    await markBroadcastSending(supabase, id);
    claimedId = null; // ownership passes to the after() block

    // Service-role client for the fan-out: it outlives the request, and
    // every id in the plan was already resolved through an
    // account-scoped read above.
    after(async () => {
      try {
        await deliverBroadcast(admin, plan);
      } catch (err) {
        console.error(
          '[broadcast-resume] delivery threw:',
          err instanceof Error ? err.message : err
        );
        // Don't leave it mid-flight — settle whatever did land.
        await finalizeBroadcastStatus(admin, accountId, id).catch(() => {});
      } finally {
        await releaseBroadcastDelivery(admin, id);
      }
    });

    return NextResponse.json(
      {
        success: true,
        broadcast_id: id,
        scope,
        resuming: plan.planned.length,
        // > 0 when the backlog exceeded one pass's cap; the UI offers
        // Resume again rather than silently dropping them.
        remaining,
        // Recipients stamped failed up front for want of a phone number.
        unsendable,
      },
      { status: 202 }
    );
  } catch (error) {
    // Planning failed after the claim — release it, or the campaign is
    // locked out of resuming until the staleness window expires.
    if (claimedId) {
      await releaseBroadcastDelivery(supabaseAdmin(), claimedId).catch(() => {});
    }
    if (error instanceof BroadcastError) {
      // Planning stamped every in-scope recipient failed (no phone /
      // WhatsApp address) and refused — settle the broadcast so it does
      // not stay stuck in `sending` with no worker queue rows.
      if (
        error.code === 'nothing_to_resume' &&
        claimedId &&
        accountIdForCleanup
      ) {
        await finalizeBroadcastStatus(
          supabaseAdmin(),
          accountIdForCleanup,
          claimedId
        ).catch(() => {});
      }
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    if (error instanceof BroadcastQueueError) {
      // A cancel raced the resume between planning and enqueueing.
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    console.error('Error in broadcast resume POST:', error);
    return toErrorResponse(error);
  }
}
