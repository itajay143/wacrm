/**
 * Client-side provider lookup for the broadcast wizard.
 *
 * The wizard must know whether to hand fan-out to the worker queue
 * (WhatsApp Web) or run the browser batch loop (Cloud API). Treating a
 * failed lookup as Cloud API silently sent Baileys accounts down the
 * Meta path — the route then queued rows the browser marked failed.
 * Fail closed instead: retry a couple of times, then surface an error.
 */

export type BroadcastClientProvider = 'cloud_api' | 'baileys';

export const PROVIDER_LOOKUP_ATTEMPTS = 3;
export const PROVIDER_LOOKUP_RETRY_MS = 400;

export async function fetchBroadcastProvider(options: {
  fetchImpl?: typeof fetch;
  attempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<BroadcastClientProvider> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const attempts = Math.max(1, options.attempts ?? PROVIDER_LOOKUP_ATTEMPTS);
  const retryDelayMs = options.retryDelayMs ?? PROVIDER_LOOKUP_RETRY_MS;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchImpl('/api/whatsapp/provider', {
        cache: 'no-store',
      });
      if (res.ok) {
        const data = (await res.json()) as { provider?: string };
        return data?.provider === 'baileys' ? 'baileys' : 'cloud_api';
      }
    } catch {
      // Network error — retry below.
    }
    if (attempt < attempts) await sleep(retryDelayMs);
  }
  throw new BroadcastProviderLookupError();
}

export class BroadcastProviderLookupError extends Error {
  constructor() {
    super('Could not determine the WhatsApp provider');
    this.name = 'BroadcastProviderLookupError';
  }
}
