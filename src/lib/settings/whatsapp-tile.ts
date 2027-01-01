/**
 * State for the Settings overview WhatsApp tile.
 *
 * WhatsApp Web (Baileys) accounts have no phone_number_id — they are
 * configured as soon as a config row exists, and their status comes from
 * the worker session (`/api/whatsapp/config` reports it).
 */

export type WhatsAppTileState =
  | 'notSetup'
  | 'connected'
  | 'needsReconnecting'
  | 'notPaired';

export interface WhatsAppTileInput {
  /** True when a `whatsapp_config` row exists for the account. */
  configRowExists: boolean;
  /** `connected` from GET /api/whatsapp/config. */
  configConnected?: boolean | null;
  /** Session status reported for WhatsApp Web accounts. */
  sessionStatus?: string | null;
}

export function resolveWhatsAppTileState(
  input: WhatsAppTileInput,
): WhatsAppTileState {
  if (!input.configRowExists) return 'notSetup';
  if (input.configConnected === true) return 'connected';
  const status = input.sessionStatus ?? 'disconnected';
  if (
    status === 'disconnected' ||
    status === 'pairing' ||
    status === 'connecting'
  ) {
    return 'notPaired';
  }
  return 'needsReconnecting';
}
