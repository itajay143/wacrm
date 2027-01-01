import type { ProviderMessageKey } from './events'

/** Provider result for one sent message part. */
export interface ProviderSendPartResult {
  /** Provider-assigned message id: Meta's wamid or the Baileys key id. */
  providerMessageId: string
  /** Baileys message key; absent for Cloud API. */
  key?: ProviderMessageKey
  /** Provider timestamp, when it supplies one. */
  timestamp?: number
}
