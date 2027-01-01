/**
 * WhatsApp health for the dashboard health chip.
 *
 * WhatsApp Web (Baileys) accounts have no Meta phone number, quality
 * rating or daily limit — their health is the worker session state
 * stored in `whatsapp_sessions` (migration 076): connection status, last
 * disconnect, reconnect attempts and last error. This module maps that
 * row onto the shape the chip consumes.
 */

import { phoneFromJid } from '@/lib/whatsapp/phone-utils';

export type QualityRating = 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';

export const BAILEYS_SESSION_STATUSES = [
  'disconnected',
  'pairing',
  'connecting',
  'connected',
  'reconnecting',
  'logged_out',
  'banned',
  'conflict',
  'error',
] as const;

export type BaileysSessionStatus = (typeof BAILEYS_SESSION_STATUSES)[number];

export interface WhatsAppSessionHealth {
  status: BaileysSessionStatus;
  phoneE164: string | null;
  pushName: string | null;
  lastConnectedAt: string | null;
  lastDisconnectCode: number | null;
  lastError: string | null;
  reconnectAttempts: number;
}

export interface WhatsAppHealth {
  state: 'connected' | 'disconnected';
  displayPhoneNumber: string | null;
  quality: QualityRating;
  provider: 'baileys';
  session: WhatsAppSessionHealth;
}

export interface SessionHealthRow {
  status?: string | null;
  phone_e164?: string | null;
  push_name?: string | null;
  me_jid?: string | null;
  last_connected_at?: string | null;
  last_disconnect_code?: number | null;
  last_error?: string | null;
  reconnect_attempts?: number | null;
}

export function normalizeSessionStatus(
  raw: string | null | undefined
): BaileysSessionStatus {
  return (BAILEYS_SESSION_STATUSES as readonly string[]).includes(raw ?? '')
    ? (raw as BaileysSessionStatus)
    : 'disconnected';
}

function displayPhone(row: SessionHealthRow | null | undefined): string | null {
  const e164 = row?.phone_e164?.trim();
  if (e164) return e164;
  const fromJid = row?.me_jid ? phoneFromJid(row.me_jid) : '';
  return fromJid ? `+${fromJid}` : null;
}

/**
 * Map a `whatsapp_sessions` row (or its absence) to the health payload
 * shown by the dashboard chip. Only a `connected` session reports
 * `state: 'connected'`; every other state is surfaced as disconnected
 * with the concrete session status attached for the UI label.
 */
export function baileysHealthFromRow(
  row: SessionHealthRow | null | undefined
): WhatsAppHealth {
  const status = normalizeSessionStatus(row?.status);
  const session: WhatsAppSessionHealth = {
    status,
    phoneE164: row?.phone_e164 ?? null,
    pushName: row?.push_name ?? null,
    lastConnectedAt: row?.last_connected_at ?? null,
    lastDisconnectCode: row?.last_disconnect_code ?? null,
    lastError: row?.last_error ?? null,
    reconnectAttempts: row?.reconnect_attempts ?? 0,
  };

  if (status === 'connected') {
    return {
      state: 'connected',
      displayPhoneNumber: displayPhone(row),
      quality: 'GREEN',
      provider: 'baileys',
      session,
    };
  }

  return {
    state: 'disconnected',
    displayPhoneNumber: null,
    quality: status === 'banned' ? 'RED' : 'UNKNOWN',
    provider: 'baileys',
    session,
  };
}

/** Session statuses that need the admin's attention (red chip). */
export function isBaileysSessionFault(status: BaileysSessionStatus): boolean {
  return (
    status === 'logged_out' ||
    status === 'banned' ||
    status === 'conflict' ||
    status === 'error'
  );
}
