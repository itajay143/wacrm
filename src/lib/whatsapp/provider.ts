/**
 * WhatsApp provider discriminator shared by the app, the worker and the
 * session routes. Pure (type-only import) so the worker bundle can use it
 * without pulling `transport.ts` / Meta modules.
 */

import type { WhatsAppProvider } from './events'

/** Unknown or missing provider values keep the legacy Cloud API default. */
export function normalizeProvider(value: unknown): WhatsAppProvider {
  return value === 'baileys' ? 'baileys' : 'cloud_api'
}
