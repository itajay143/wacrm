import type { SupabaseClient } from '@supabase/supabase-js'
import { isMessageStatus } from './message-status'
import {
  advanceMessages,
  applyPendingMessageStatuses,
  findAccountMessages,
  type AdvancedMessage,
  type FailureLocalizer,
  type MessageStatusFailure,
} from './message-status-pending'
import { localizeWorkerFailure } from './worker-error-messages'

export { applyPendingMessageStatuses } from './message-status-pending'
export type {
  AdvancedMessage,
  FailureLocalizer,
  MessageStatusFailure,
} from './message-status-pending'

export interface IncomingMessageStatus {
  wamid: string
  status: string
  failure: MessageStatusFailure | null
  statusAt: string | null
}

export const PENDING_STATUS_TTL_MS = 24 * 60 * 60 * 1000

async function storePendingStatus(
  db: SupabaseClient,
  accountId: string,
  incoming: IncomingMessageStatus,
  localizeFailure: FailureLocalizer = localizeWorkerFailure,
): Promise<void> {
  const localized = incoming.failure
    ? (localizeFailure(incoming.failure) ?? incoming.failure)
    : null
  const { error } = await db.from('pending_message_statuses').upsert(
    {
      account_id: accountId,
      wamid: incoming.wamid,
      status: incoming.status,
      error_code: localized?.code ?? null,
      error_title: localized?.title ?? null,
      error_details: localized?.details ?? null,
      status_at: incoming.statusAt,
    },
    { onConflict: 'account_id,wamid,status', ignoreDuplicates: true },
  )
  if (error) {
    console.error('[message-status] parking early status failed:', error.message)
    return
  }

  const { error: pruneError } = await db
    .from('pending_message_statuses')
    .delete()
    .lt('created_at', new Date(Date.now() - PENDING_STATUS_TTL_MS).toISOString())
  if (pruneError) {
    console.error('[message-status] pruning stale early statuses failed:', pruneError.message)
  }
}

export async function applyMessageStatus(
  db: SupabaseClient,
  accountId: string,
  incoming: IncomingMessageStatus,
  localizeFailure: FailureLocalizer = localizeWorkerFailure,
): Promise<AdvancedMessage[]> {
  if (!isMessageStatus(incoming.status)) return []
  const rows = await findAccountMessages(db, accountId, incoming.wamid)
  if (!rows) return []
  if (rows.length > 0) {
    return advanceMessages(db, rows, incoming.status, incoming.failure, localizeFailure)
  }

  await storePendingStatus(db, accountId, incoming, localizeFailure)
  return applyPendingMessageStatuses(db, accountId, incoming.wamid, localizeFailure)
}
