import type { MessageTemplateStatus } from '@/types'
import type { WhatsAppProvider } from './events'

const ALLOWED: ReadonlyArray<MessageTemplateStatus> = [
  'DRAFT',
  'PENDING',
  'APPROVED',
  'REJECTED',
  'PAUSED',
  'DISABLED',
  'IN_APPEAL',
  'PENDING_DELETION',
]

/**
 * Normalize an upstream status string (from the sync poll, submit
 * response, or webhook) into our `MessageTemplateStatus` enum.
 *
 * Meta sometimes returns `PENDING_REVIEW` where the docs say `PENDING`;
 * map it through. Anything we don't recognise falls back to `PENDING`
 * so the row is still visible to the user instead of silently dropped.
 */
export function normalizeStatus(raw: string): MessageTemplateStatus {
  const upper = (raw ?? '').toUpperCase()
  if (upper === 'PENDING_REVIEW') return 'PENDING'
  return (ALLOWED as readonly string[]).includes(upper)
    ? (upper as MessageTemplateStatus)
    : 'PENDING'
}

const WEBHOOK_EVENT_STATUS: Readonly<Record<string, MessageTemplateStatus>> = {
  REINSTATED: 'APPROVED',
  DELETED: 'PENDING_DELETION',
}

export function templateStatusFromWebhookEvent(
  event: string,
): MessageTemplateStatus | null {
  const upper = (event ?? '').toUpperCase()
  if (upper === 'PENDING_REVIEW') return 'PENDING'
  if ((ALLOWED as readonly string[]).includes(upper)) {
    return upper as MessageTemplateStatus
  }
  return WEBHOOK_EVENT_STATUS[upper] ?? null
}

export function clearsRejectionReason(status: MessageTemplateStatus): boolean {
  return status === 'APPROVED' || status === 'PENDING'
}

/**
 * Local templates (Baileys accounts) have no Meta approval lifecycle:
 * saving one makes it active immediately. We store the existing
 * `APPROVED` status so every picker, filter and engine check that
 * already requires APPROVED keeps working unchanged; the UI shows it as
 * "Active" when `source === 'local'`.
 */
export const LOCAL_TEMPLATE_STATUS: MessageTemplateStatus = 'APPROVED'

/**
 * Normalize a status for the account's provider: Cloud API keeps
 * Meta's status verbatim; Baileys local templates are always active.
 */
export function normalizeStatusForProvider(
  provider: WhatsAppProvider,
  raw: string,
): MessageTemplateStatus {
  return provider === 'baileys' ? LOCAL_TEMPLATE_STATUS : normalizeStatus(raw)
}

/** True when a `message_templates` row was created locally (Baileys). */
export function isLocalTemplateRow(row: {
  source?: string | null
} | null | undefined): boolean {
  return row?.source === 'local'
}
