import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  deleteCall: vi.fn(),
  eq: vi.fn(),
  result: { error: null as { message: string } | null, count: 1 as number | null },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => ({
    supabase: {
      from: (table: string) => {
        expect(table).toBe('account_invitations');
        return {
          delete: (options: unknown) => {
            mocks.deleteCall(options);
            return {
              eq: (col: string, val: unknown) => {
                mocks.eq(col, val);
                return Promise.resolve(mocks.result);
              },
            };
          },
        };
      },
    },
    accountId: 'acct-1',
    userId: 'user-1',
  })),
  toErrorResponse: (err: unknown) => {
    throw err;
  },
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { DELETE } from './route';

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';

beforeEach(() => {
  __resetRateLimitForTests();
  mocks.deleteCall.mockReset();
  mocks.eq.mockReset();
  mocks.result = { error: null, count: 1 };
});

describe('DELETE /api/account/invitations/[id]', () => {
  it('returns 404 for a malformed id without querying PostgREST', async () => {
    const res = await DELETE(new Request('https://x.test/api/account/invitations/nope'), {
      params: Promise.resolve({ id: 'not-a-uuid' }),
    });
    expect(res.status).toBe(404);
    expect(mocks.deleteCall).not.toHaveBeenCalled();
  });

  it('revokes an invitation for a valid UUID', async () => {
    const res = await DELETE(new Request('https://x.test/api/account/invitations/' + ID), {
      params: Promise.resolve({ id: ID }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.deleteCall).toHaveBeenCalledWith({ count: 'exact' });
    expect(mocks.eq).toHaveBeenCalledWith('id', ID);
  });
});
