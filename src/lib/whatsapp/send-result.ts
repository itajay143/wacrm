import type { ProviderMessageKey } from './events'

/** Provider result for one sent message part. */
export interface ProviderSendPartResult {
  /** Provider-assigned message id (the Baileys key id). */
  providerMessageId: string
  /** Baileys message key. */
  key?: ProviderMessageKey
  /** Provider timestamp, when it supplies one. */
  timestamp?: number
}
