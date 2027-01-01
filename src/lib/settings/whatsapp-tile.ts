/**
 * State for the Settings overview WhatsApp tile, provider-aware.
 *
 * Cloud API accounts are "configured" once they have a Meta phone number
 * id. WhatsApp Web (Baileys) accounts have no phone_number_id at all —
 * they are configured as soon as a config row exists, and their status
 * comes from the worker session (`/api/whatsapp/config` reports it).
 */

export type WhatsAppTileState =
  | 'notSetup'
  | 'connected'
  | 'needsReconnecting'
  | 'notPaired';

export interface WhatsAppTileInput {
  /** True when a `whatsapp_config` row exists for the account. */
  configRowExists: boolean;
  provider?: string | null;
  phoneNumberId?: string | null;
  /** `connected` from GET /api/whatsapp/config. */
  configConnected?: boolean | null;
  /** Session status reported for WhatsApp Web accounts. */
  sessionStatus?: string | null;
}

export function resolveWhatsAppTileState(
  input: WhatsAppTileInput,
): WhatsAppTileState {
  if (!input.configRowExists) return 'notSetup';
  const provider = input.provider === 'baileys' ? 'baileys' : 'cloud_api';

  if (provider === 'baileys') {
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

  if (!input.phoneNumberId) return 'notSetup';
  return input.configConnected ? 'connected' : 'needsReconnecting';
}
