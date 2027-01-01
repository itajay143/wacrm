/**
 * WhatsApp provider discriminator shared by the app, the worker and the
 * session routes. Pure (type-only import) so the worker bundle can use it
 * without pulling `transport.ts` / Meta modules.
 */

import type { WhatsAppProvider } from './events'

/**
 * Normalize a stored provider value. WhatsApp Web (Baileys) is the only
 * supported provider, so missing or unknown values resolve to `baileys`.
 * An explicit legacy `cloud_api` row stays labelled as such and fails
 * closed in `getTransport` until the data migration flips it.
 */
export function normalizeProvider(value: unknown): WhatsAppProvider {
  return value === 'cloud_api' ? 'cloud_api' : 'baileys'
}
