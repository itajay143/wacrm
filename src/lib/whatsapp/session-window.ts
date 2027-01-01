// ============================================================
// Customer-service window guardrail (24 hours).
//
// Cloud API accounts have Meta's own 24-hour messaging window behind the
// UI gate; WhatsApp Web (Baileys) does not enforce one server-side. The
// product keeps the existing UI timer / template gate as a configurable
// guardrail for both providers:
//
//   - default: enforced for every provider (Cloud API behavior unchanged),
//   - per-account off switch: `whatsapp_config.enforce_24h_window`,
//   - global off switch: `WHATSAPP_ENFORCE_24H_WINDOW=false|0|off`,
//   - provider-aware copy: Baileys wording says it is a business
//     guardrail rather than a Meta rule.
//
// Pure module — shared by the inbox UI and route handlers.
// ============================================================

import type { WhatsAppProvider } from './events';

export const CUSTOMER_SERVICE_WINDOW_HOURS = 24;
export const CUSTOMER_SERVICE_WINDOW_MS =
  CUSTOMER_SERVICE_WINDOW_HOURS * 60 * 60 * 1000;

export interface CustomerServiceWindowState {
  expired: boolean;
  msRemaining: number;
  windowMs: number;
}

/**
 * Compute the window state from the last customer message. No customer
 * message (or an unparseable timestamp) counts as expired, matching the
 * inbox's historical behavior.
 */
export function customerServiceWindowState(
  lastCustomerMessageAt: string | Date | null | undefined,
  now: Date = new Date(),
  windowMs: number = CUSTOMER_SERVICE_WINDOW_MS,
): CustomerServiceWindowState {
  if (!lastCustomerMessageAt) {
    return { expired: true, msRemaining: 0, windowMs };
  }
  const ts =
    lastCustomerMessageAt instanceof Date
      ? lastCustomerMessageAt.getTime()
      : new Date(lastCustomerMessageAt).getTime();
  if (!Number.isFinite(ts)) {
    return { expired: true, msRemaining: 0, windowMs };
  }
  const remaining = windowMs - (now.getTime() - ts);
  return {
    expired: remaining <= 0,
    msRemaining: Math.max(0, remaining),
    windowMs,
  };
}

export interface WindowGuardrailConfig {
  provider: WhatsAppProvider;
  /** Per-account setting (`whatsapp_config.enforce_24h_window`). */
  enforce24hWindow?: boolean | null;
}

export interface WindowGuardrailResolution {
  /** True when the UI should enforce the 24h window gate. */
  enforced: boolean;
  windowMs: number;
  provider: WhatsAppProvider;
}

export function isWindowGuardrailDisabledByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = (env.WHATSAPP_ENFORCE_24H_WINDOW ?? '').trim().toLowerCase();
  return raw === 'false' || raw === '0' || raw === 'off';
}

/**
 * Resolve whether the guardrail is enforced for an account. Cloud API
 * accounts default to enforced (existing behavior); Baileys accounts
 * also default to enforced as a product guardrail, with no Meta
 * enforcement behind it.
 */
export function resolveWindowGuardrail(
  config: WindowGuardrailConfig,
  env: Record<string, string | undefined> = process.env,
): WindowGuardrailResolution {
  const envDisabled = isWindowGuardrailDisabledByEnv(env);
  // Cloud API is governed by Meta's own 24-hour window, so the
  // per-account switch only applies to WhatsApp Web accounts.
  const accountDisabled =
    config.provider !== 'cloud_api' && config.enforce24hWindow === false;
  return {
    enforced: !envDisabled && !accountDisabled,
    windowMs: CUSTOMER_SERVICE_WINDOW_MS,
    provider: config.provider,
  };
}

export interface FreeFormSendGuardrailInput extends WindowGuardrailConfig {
  /** Message type being sent. Templates reopen the window and are exempt. */
  messageType: string;
  /** Conversation's `last_inbound_at` (null/undefined = no customer message). */
  lastInboundAt?: string | Date | null;
  now?: Date;
  env?: Record<string, string | undefined>;
}

export interface FreeFormSendGuardrailDecision {
  allowed: boolean;
  reason?: 'window_expired';
}

/**
 * Server-side counterpart of the inbox composer gate: decide whether a
 * free-form (non-template) send may leave the account. Shared by the
 * dashboard/API v1 send core, Flows, automations and AI auto-reply so
 * the resolved guardrail holds on every outbound path, not just the UI.
 */
export function checkFreeFormSendGuardrail(
  input: FreeFormSendGuardrailInput,
): FreeFormSendGuardrailDecision {
  if (input.messageType === 'template') return { allowed: true };
  const guardrail = resolveWindowGuardrail(
    { provider: input.provider, enforce24hWindow: input.enforce24hWindow },
    input.env,
  );
  if (!guardrail.enforced) return { allowed: true };
  const state = customerServiceWindowState(
    input.lastInboundAt,
    input.now,
    guardrail.windowMs,
  );
  if (state.expired) return { allowed: false, reason: 'window_expired' };
  return { allowed: true };
}

/** Provider-aware copy for a server-rejected out-of-window send. */
export function windowExpiredMessage(provider: WhatsAppProvider): string {
  return provider === 'cloud_api'
    ? 'The 24-hour customer service window has expired — send an approved template to reopen the conversation.'
    : 'The 24-hour customer service window has expired — send a template to reopen the conversation.';
}
