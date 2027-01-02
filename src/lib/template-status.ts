/**
 * Shared display config for message_templates.status.
 *
 * Local templates are saved active (`APPROVED`) immediately; the UI maps
 * that status to a human label + dark-theme badge class here so the
 * template manager, inbox picker and broadcast picker stay aligned.
 */

import type { MessageTemplateStatus } from '@/types';
import { getT } from '@/lib/i18n/translate';

export interface TemplateStatusDisplay {
  label: string;
  classes: string;
}

const t = getT('TemplateStatus');

export const templateStatusConfig: Record<
  MessageTemplateStatus,
  TemplateStatusDisplay
> = {
  APPROVED: {
    label: t('APPROVED'),
    classes: 'bg-primary/20 text-primary border-primary/30',
  },
};
