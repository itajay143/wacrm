import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => ({
    supabase: { rpc: mocks.rpc },
    accountId: 'acct-1',
    userId: 'user-1',
  })),
  toErrorResponse: (err: unknown) => {
    throw err;
  },
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { DELETE, PATCH } from './route';

const USER_ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';

beforeEach(() => {
  __resetRateLimitForTests();
  mocks.rpc.mockReset();
  mocks.rpc.mockResolvedValue({ data: null, error: null });
});

describe('/api/account/members/[userId]', () => {
  it('PATCH returns 404 for a malformed userId without calling the RPC', async () => {
    const res = await PATCH(
      new Request('https://x.test/api/account/members/nope', {
        method: 'PATCH',
        body: JSON.stringify({ role: 'agent' }),
      }),
      { params: Promise.resolve({ userId: 'not-a-uuid' }) }
    );
    expect(res.status).toBe(404);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('PATCH changes a member role for a valid UUID', async () => {
    const res = await PATCH(
      new Request('https://x.test/api/account/members/' + USER_ID, {
        method: 'PATCH',
        body: JSON.stringify({ role: 'agent' }),
      }),
      { params: Promise.resolve({ userId: USER_ID }) }
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.rpc).toHaveBeenCalledWith('set_member_role', {
      p_user_id: USER_ID,
      p_new_role: 'agent',
    });
  });

  it('DELETE returns 404 for a malformed userId without calling the RPC', async () => {
    const res = await DELETE(
      new Request('https://x.test/api/account/members/nope', { method: 'DELETE' }),
      { params: Promise.resolve({ userId: 'not-a-uuid' }) }
    );
    expect(res.status).toBe(404);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('DELETE removes a member for a valid UUID', async () => {
    mocks.rpc.mockResolvedValue({ data: 'new-acct', error: null });
    const res = await DELETE(
      new Request('https://x.test/api/account/members/' + USER_ID, { method: 'DELETE' }),
      { params: Promise.resolve({ userId: USER_ID }) }
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, newPersonalAccountId: 'new-acct' });
    expect(mocks.rpc).toHaveBeenCalledWith('remove_account_member', {
      p_user_id: USER_ID,
    });
  });
});
