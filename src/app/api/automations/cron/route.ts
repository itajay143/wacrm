import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { loadDueExecutions } from '@/lib/automations/due-executions'
import { dispatchDueTimeBasedAutomations } from '@/lib/automations/time-based'
import {
  claimPendingExecution,
  expireAwaitingReplies,
  requeueStalledExecutions,
  resumePendingExecution,
} from '@/lib/automations/engine'
import type { AutomationContext } from '@/lib/automations/engine'

export const maxDuration = 60

/** Stop claiming new rows once this much of the function budget is
 *  spent; remaining due rows stay pending for the next cron run. */
const BATCH_BUDGET_MS = 45_000

/**
 * Drain due `automation_pending_executions` rows. Meant to be hit
 * on a schedule (Vercel Cron / external pinger) — requires a shared
 * secret via the `x-cron-secret` header to match
 * `AUTOMATION_CRON_SECRET`.
 *
 * The claim step (status = 'running') serves as a simple lock so
 * overlapping invocations don't double-process rows. Best-effort
 * only; expensive SELECT ... FOR UPDATE is avoided in favor of a
 * two-step UPDATE-by-id.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET?.trim()
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Close out wait_for_reply runs whose 24h reply window lapsed. The
  // webhook already refuses to resume them; this just settles their
  // status and explains the outcome on the log.
  const expired = await expireAwaitingReplies()
  const requeued = await requeueStalledExecutions()
  const scheduled = await dispatchDueTimeBasedAutomations()

  const { data: due, error } = await loadDueExecutions(new Date().toISOString())

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!due || due.length === 0) {
    return NextResponse.json({ processed: 0, expired, requeued, scheduled })
  }

  let processed = 0
  const deadline = Date.now() + BATCH_BUDGET_MS
  for (const row of due) {
    if (Date.now() >= deadline) {
      console.warn(
        '[automations-cron] time budget reached; leaving remaining due executions for the next run'
      )
      break
    }
    if (!(await claimPendingExecution(row.id as string))) continue

    // One execution failing (e.g. a send error or a transient DB error
    // while resuming a Baileys or Cloud API run) must not abort the rest
    // of the batch: the failed row stays `running` and is requeued by
    // the stalled-execution sweep, while the remaining due rows run now.
    try {
      await resumePendingExecution({
        id: row.id as string,
        automation_id: row.automation_id as string,
        // account_id is NOT NULL on automation_pending_executions
        // post-017; the engine uses it for tenant-scoped lookups.
        account_id: row.account_id as string,
        user_id: row.user_id as string,
        contact_id: (row.contact_id as string | null) ?? null,
        log_id: (row.log_id as string | null) ?? null,
        parent_step_id: (row.parent_step_id as string | null) ?? null,
        branch: (row.branch as 'yes' | 'no' | null) ?? null,
        next_step_position: row.next_step_position as number,
        parked_step_id: (row.parked_step_id as string | null) ?? null,
        context: (row.context as AutomationContext) ?? {},
      })
      processed++
    } catch (err) {
      console.error(
        '[automations-cron] resume failed for pending execution',
        row.id,
        err instanceof Error ? err.message : err
      )
    }
  }

  return NextResponse.json({ processed, expired, requeued, scheduled })
}
