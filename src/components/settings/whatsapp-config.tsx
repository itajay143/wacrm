'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/use-auth';
import { useTranslations } from 'next-intl';
import { Switch } from '@/components/ui/switch';
import { SettingsPanelHead } from './settings-panel-head';
import { WhatsAppConnect } from './whatsapp-connect';

/**
 * Settings → WhatsApp.
 *
 * WhatsApp Web (Baileys) is the only provider: the QR/session panel
 * (`WhatsAppConnect`) owns connection management, plus the account's
 * 24-hour guardrail toggle.
 */
export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  const { canEditSettings } = useAuth();
  const [guardrailEnforced, setGuardrailEnforced] = useState<boolean | null>(null);
  const [savingGuardrail, setSavingGuardrail] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/whatsapp/provider', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((view) => {
        if (!cancelled && typeof view?.enforce_24h_window === 'boolean') {
          setGuardrailEnforced(view.enforce_24h_window);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleToggleGuardrail(next: boolean) {
    if (savingGuardrail || !canEditSettings) return;
    const previous = guardrailEnforced;
    setGuardrailEnforced(next);
    setSavingGuardrail(true);
    try {
      const res = await fetch('/api/whatsapp/provider', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enforce_24h_window: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('guardrailUpdateFailed'));
      if (typeof data.enforce_24h_window === 'boolean') {
        setGuardrailEnforced(data.enforce_24h_window);
      }
      toast.success(t('guardrailUpdated'));
    } catch (error) {
      console.error('Failed to update 24h guardrail:', error);
      setGuardrailEnforced(previous);
      toast.error(t('guardrailUpdateFailed'));
    } finally {
      setSavingGuardrail(false);
    }
  }

  return (
    <section className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <WhatsAppConnect isAdmin={canEditSettings} />
      {guardrailEnforced !== null && (
        <div className="mt-4 flex items-center justify-between gap-4 rounded-md border border-border p-3">
          <div>
            <p className="text-sm font-medium text-foreground">
              {t('guardrailTitle')}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('guardrailDesc')}
            </p>
          </div>
          <Switch
            checked={guardrailEnforced}
            onCheckedChange={handleToggleGuardrail}
            disabled={savingGuardrail || !canEditSettings}
            aria-label={t('guardrailTitle')}
          />
        </div>
      )}
      {!canEditSettings && (
        <p className="mt-2 text-xs text-amber-600 dark:text-amber-500">
          {t('providerAdminOnly')}
        </p>
      )}
    </section>
  );
}
