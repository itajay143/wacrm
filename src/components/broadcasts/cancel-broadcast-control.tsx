'use client';

import { Ban, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { isBroadcastCancellable } from '@/lib/broadcast-status';

export interface CancelBroadcastControlProps {
  status: string;
  pendingCount: number;
  confirming: boolean;
  cancelling: boolean;
  onRequest: () => void;
  onConfirm: () => void;
  onDismiss: () => void;
}

/**
 * Cancel control for the broadcast detail page. Hidden for terminal
 * broadcasts (`sent`, `failed`, `cancelled`); renders an inline
 * confirmation prompt before cancelling.
 */
export function CancelBroadcastControl({
  status,
  pendingCount,
  confirming,
  cancelling,
  onRequest,
  onConfirm,
  onDismiss,
}: CancelBroadcastControlProps) {
  const t = useTranslations('Broadcasts.detail');
  if (!isBroadcastCancellable(status)) return null;

  if (confirming) {
    return (
      <div
        role="alertdialog"
        aria-label={t('cancelBroadcast')}
        className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-sm"
      >
        <span className="text-amber-200">
          {pendingCount > 0
            ? t('cancelPrompt', { count: pendingCount })
            : t('cancelPromptNoPending')}
        </span>
        <Button
          variant="outline"
          size="sm"
          onClick={onDismiss}
          disabled={cancelling}
          className="h-7 border-border bg-transparent text-muted-foreground hover:bg-muted"
        >
          {t('cancel')}
        </Button>
        <Button
          size="sm"
          onClick={onConfirm}
          disabled={cancelling}
          className="h-7 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
        >
          {cancelling && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {cancelling ? t('cancelling') : t('cancelConfirm')}
        </Button>
      </div>
    );
  }

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onRequest}
      title={t('cancelHover')}
      className="border-amber-500/30 bg-transparent text-amber-400 hover:bg-amber-500/10"
    >
      <Ban className="h-3.5 w-3.5" />
      {t('cancelBroadcast')}
    </Button>
  );
}
