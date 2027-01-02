/**
 * Worker-safe message-status application.
 *
 * `message-status-sync.ts` parks early delivery/read/failed receipts in
 * `pending_message_statuses` and applies them once the message row
 * exists. The app adds locale-specific failure titles via
 * `worker-error-messages.ts`; the standalone worker bundle must not pull
 * that i18n catalogue in, so the row-updating half lives here with an
 * optional failure localizer (the worker omits it and keeps the parked
 * failure text as stored).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  canAdvanceMessageStatus,
  furthestReachableStatus,
  statusesAdvanceableTo,
} from './message-status'
import type { WorkerFailure } from './worker-protocol'

export interface MessageStatusFailure {
  code: number
  title: string
  details: string | null
}

export interface AdvancedMessage {
  id: string
  conversation_id: string
}

export interface AccountMessage extends AdvancedMessage {
  status: string
}

export type FailureLocalizer = (failure: WorkerFailure) => WorkerFailure | null

interface PendingStatusRow {
  status: string
  error_code: number | null
  error_title: string | null
  error_details: string | null
}

export async function findAccountMessages(
  db: SupabaseClient,
  accountId: string,
  wamid: string,
): Promise<AccountMessage[] | null> {
  const columns = 'id, conversation_id, status, conversations!inner(account_id)'
  const { data, error } = await db
    .from('messages')
    .select(columns)
    .eq('message_id', wamid)
    .eq('conversations.account_id', accountId)

  if (error) {
    console.error('[message-status] message lookup failed:', error.message)
    return null
  }
  if (data && data.length > 0) return data as AccountMessage[]

  // Multi-part template sends persist every part's result on the
  // message row; a later part's receipt maps back to the same row.
  const { data: partRows, error: partError } = await db
    .from('messages')
    .select(columns)
    .contains('whatsapp_message_parts', [{ providerMessageId: wamid }])
    .eq('conversations.account_id', accountId)

  if (partError) {
    console.error(
      '[message-status] multi-part message lookup failed:',
      partError.message,
    )
    return null
  }
  return (partRows ?? []) as AccountMessage[]
}

export async function advanceMessages(
  db: SupabaseClient,
  rows: AccountMessage[],
  status: string,
  failure: MessageStatusFailure | null,
  localizeFailure?: FailureLocalizer,
): Promise<AdvancedMessage[]> {
  const ids = rows
    .filter((row) => canAdvanceMessageStatus(row.status, status))
    .map((row) => row.id)
  if (ids.length === 0) return []

  const patch: Record<string, unknown> = { status }
  if (status === 'failed' && failure) {
    const localized = localizeFailure?.(failure) ?? failure
    patch.error_code = localized.code
    patch.error_title = localized.title
    patch.error_details = localized.details
  }

  const { data, error } = await db
    .from('messages')
    .update(patch)
    .in('id', ids)
    .in('status', statusesAdvanceableTo(status))
    .select('id, conversation_id')

  if (error) {
    console.error('[message-status] status update failed:', error.message)
    return []
  }
  return (data ?? []) as AdvancedMessage[]
}

export async function applyPendingMessageStatuses(
  db: SupabaseClient,
  accountId: string,
  wamid: string,
  localizeFailure?: FailureLocalizer,
): Promise<AdvancedMessage[]> {
  if (!wamid) return []

  const { data: pending, error } = await db
    .from('pending_message_statuses')
    .select('status, error_code, error_title, error_details')
    .eq('account_id', accountId)
    .eq('wamid', wamid)

  if (error) {
    console.error('[message-status] early status lookup failed:', error.message)
    return []
  }
  const parked = (pending ?? []) as PendingStatusRow[]
  if (parked.length === 0) return []

  const rows = await findAccountMessages(db, accountId, wamid)
  if (!rows || rows.length === 0) return []

  const advanced: AdvancedMessage[] = []
  for (const row of rows) {
    const target = furthestReachableStatus(
      row.status,
      parked.map((p) => p.status),
    )
    if (!target) continue
    const failed = parked.find((p) => p.status === 'failed')
    const failure =
      target === 'failed' && failed && failed.error_code !== null
        ? {
            code: failed.error_code,
            title: failed.error_title ?? '',
            details: failed.error_details,
          }
        : null
    advanced.push(
      ...(await advanceMessages(db, [row], target, failure, localizeFailure)),
    )
  }

  const { error: clearError } = await db
    .from('pending_message_statuses')
    .delete()
    .eq('account_id', accountId)
    .eq('wamid', wamid)
  if (clearError) {
    console.error('[message-status] clearing applied early statuses failed:', clearError.message)
  }

  return advanced
}
