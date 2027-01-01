import type { MessageTemplateStatus } from '@/types'

/**
 * Local templates (Baileys accounts) have no Meta approval lifecycle:
 * saving one makes it active immediately. We store the existing
 * `APPROVED` status so every picker, filter and engine check that
 * already requires APPROVED keeps working unchanged; the UI shows it as
 * "Active" when `source === 'local'`.
 */
export const LOCAL_TEMPLATE_STATUS: MessageTemplateStatus = 'APPROVED'

/** True when a `message_templates` row was created locally (Baileys). */
export function isLocalTemplateRow(row: {
  source?: string | null
} | null | undefined): boolean {
  return row?.source === 'local'
}
