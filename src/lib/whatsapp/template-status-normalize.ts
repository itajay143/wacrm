import type { MessageTemplateStatus } from '@/types'

/**
 * Local templates have no approval lifecycle: saving one makes it active
 * immediately. We store `APPROVED` so every picker, filter and engine
 * check that requires APPROVED keeps working.
 */
export const LOCAL_TEMPLATE_STATUS: MessageTemplateStatus = 'APPROVED'
