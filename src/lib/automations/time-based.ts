import { supabaseAdmin } from './admin-client'
import { runAutomationsForTrigger } from './engine'
import { isScheduleDue } from './schedule'

export { isScheduleDue } from './schedule'

const MINUTE_MS = 60_000

/**
 * Fire every active `time_based` automation whose schedule is due in the
 * current minute. Called from the automations cron endpoint; each slot
 * fires at most once because a run writes its `automation_logs` row
 * before executing any step, so a retry inside the same minute sees the
 * existing log and skips.
 */
export async function dispatchDueTimeBasedAutomations(
  now: Date = new Date(),
): Promise<number> {
  const db = supabaseAdmin()
  const { data: automations, error } = await db
    .from('automations')
    .select('id, account_id, trigger_config')
    .eq('trigger_type', 'time_based')
    .eq('is_active', true)
  if (error) {
    console.error('[automations] time_based lookup failed:', error)
    return 0
  }
  if (!automations || automations.length === 0) return 0

  const slotStart = new Date(
    Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS,
  ).toISOString()
  const dueAccounts = new Set<string>()
  let due = 0

  for (const row of automations as Array<{
    id: string
    account_id: string
    trigger_config: { schedule?: string } | null
  }>) {
    if (!isScheduleDue(row.trigger_config?.schedule, now)) continue
    const { data: existing, error: logErr } = await db
      .from('automation_logs')
      .select('id')
      .eq('automation_id', row.id)
      .eq('trigger_event', 'time_based')
      .gte('created_at', slotStart)
      .limit(1)
      .maybeSingle()
    if (logErr) {
      console.error('[automations] time_based log lookup failed:', logErr)
      continue
    }
    if (existing) continue
    dueAccounts.add(row.account_id)
    due += 1
  }

  for (const accountId of dueAccounts) {
    await runAutomationsForTrigger({
      accountId,
      triggerType: 'time_based',
      contactId: null,
      context: {},
      now,
    })
  }
  return due
}
