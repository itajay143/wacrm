import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  eq: vi.fn(),
  is: vi.fn(),
  maybeSingle: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => ({
    supabase: {
      from: (table: string) => {
        expect(table).toBe('api_keys');
        const builder: Record<string, unknown> = {
          update: (payload: Record<string, unknown>) => {
            mocks.update(payload);
            return builder;
          },
          eq: (col: string, val: unknown) => {
            mocks.eq(col, val);
            return builder;
          },
          is: (col: string, val: unknown) => {
            mocks.is(col, val);
            return builder;
          },
          select: () => builder,
          maybeSingle: () => mocks.maybeSingle(),
        };
        return builder;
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
  mocks.update.mockReset();
  mocks.eq.mockReset();
  mocks.is.mockReset();
  mocks.maybeSingle.mockReset();
  mocks.maybeSingle.mockResolvedValue({ data: { id: ID }, error: null });
});

describe('DELETE /api/account/api-keys/[id]', () => {
  it('returns 404 for a malformed id without querying PostgREST', async () => {
    const res = await DELETE(new Request('https://x.test/api/account/api-keys/nope'), {
      params: Promise.resolve({ id: 'not-a-uuid' }),
    });
    expect(res.status).toBe(404);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('revokes a key for a valid UUID, scoped by account', async () => {
    const res = await DELETE(new Request('https://x.test/api/account/api-keys/' + ID), {
      params: Promise.resolve({ id: ID }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ revoked_at: expect.any(String) })
    );
    expect(mocks.eq).toHaveBeenCalledWith('id', ID);
    expect(mocks.eq).toHaveBeenCalledWith('account_id', 'acct-1');
    expect(mocks.is).toHaveBeenCalledWith('revoked_at', null);
  });
});
