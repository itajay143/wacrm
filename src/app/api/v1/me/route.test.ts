import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  getAccountName: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: mocks.requireApiKey }));
vi.mock('@/lib/api-keys/store', () => ({ getAccountName: mocks.getAccountName }));

import { ApiError } from '@/lib/api/v1/respond';
import { GET } from './route';

describe('GET /api/v1/me', () => {
  it('returns the account and key scopes', async () => {
    mocks.requireApiKey.mockResolvedValue({
      accountId: 'account-1',
      keyId: 'key-1',
      scopes: ['messages:send'],
    });
    mocks.getAccountName.mockResolvedValue('Acme Inc');
    const res = await GET(new Request('https://x.test/api/v1/me'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: {
        account: { id: 'account-1', name: 'Acme Inc' },
        key: { id: 'key-1', scopes: ['messages:send'] },
      },
    });
  });

  it('maps auth failures to the error envelope', async () => {
    mocks.requireApiKey.mockRejectedValue(
      new ApiError('unauthorized', 'Missing or invalid API key', 401)
    );
    const res = await GET(new Request('https://x.test/api/v1/me'));
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe('unauthorized');
  });
});
