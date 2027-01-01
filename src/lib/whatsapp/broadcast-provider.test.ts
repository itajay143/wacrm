import { describe, expect, it, vi } from 'vitest';
import {
  BroadcastProviderLookupError,
  fetchBroadcastProvider,
} from './broadcast-provider';

function okResponse(body: unknown): Response {
  return { ok: true, json: async () => body } as unknown as Response;
}

describe('fetchBroadcastProvider', () => {
  it('returns the provider reported by the API', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ provider: 'baileys' }));
    await expect(
      fetchBroadcastProvider({ fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).resolves.toBe('baileys');
  });

  it('defaults to cloud_api only when the API answered without a provider', async () => {
    const fetchImpl = vi.fn(async () => okResponse({}));
    await expect(
      fetchBroadcastProvider({ fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).resolves.toBe('cloud_api');
  });

  it('retries a failed lookup and succeeds when a later attempt answers', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(
        { ok: false, json: async () => ({}) } as unknown as Response,
      )
      .mockResolvedValueOnce(okResponse({ provider: 'baileys' }));
    const sleep = vi.fn(async () => {});
    await expect(
      fetchBroadcastProvider({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        sleep,
      }),
    ).resolves.toBe('baileys');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('fails closed instead of assuming cloud_api after every attempt fails', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    await expect(
      fetchBroadcastProvider({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        sleep: async () => {},
      }),
    ).rejects.toBeInstanceOf(BroadcastProviderLookupError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
