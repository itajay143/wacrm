import type { MessageTemplateStatus } from '@/types'
import type { WhatsAppProvider } from './events'

/**
 * Local templates (Baileys accounts) have no Meta approval lifecycle:
 * saving one makes it active immediately. We store the existing
 * `APPROVED` status so every picker, filter and engine check that
 * already requires APPROVED keeps working unchanged; the UI shows it as
 * "Active" when `source === 'local'`.
 */
export const LOCAL_TEMPLATE_STATUS: MessageTemplateStatus = 'APPROVED'

/**
 * Normalize a status for the account's provider. WhatsApp Web is the
 * only provider, so every template is active immediately.
 */
export function normalizeStatusForProvider(
  _provider: WhatsAppProvider,
  _raw: string,
): MessageTemplateStatus {
  return LOCAL_TEMPLATE_STATUS
}

/** True when a `message_templates` row was created locally (Baileys). */
export function isLocalTemplateRow(row: {
  source?: string | null
} | null | undefined): boolean {
  return row?.source === 'local'
}
