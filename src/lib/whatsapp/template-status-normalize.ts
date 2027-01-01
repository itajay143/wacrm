import type { MessageTemplateStatus } from '@/types'
import type { WhatsAppProvider } from './events'
import { normalizeStatus } from './template-status-meta'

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
