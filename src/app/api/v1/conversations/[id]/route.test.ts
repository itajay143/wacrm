import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  result: { data: null as Record<string, unknown> | null, error: null as { message: string } | null },
  filters: [] as [string, unknown][],
}));

function fakeSupabase() {
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: (col: string, value: unknown) => {
      mocks.filters.push([col, value]);
      return builder;
    },
    maybeSingle: async () => mocks.result,
  };
  return { from: () => builder };
}

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: fakeSupabase(),
    accountId: 'account-1',
  })),
}));

import { GET } from './route';

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
const params = { params: Promise.resolve({ id: ID }) };

beforeEach(() => {
  mocks.result = { data: null, error: null };
  mocks.filters = [];
});

describe('GET /api/v1/conversations/{id}', () => {
  it('returns the serialized conversation scoped to the account', async () => {
    mocks.result = {
      data: {
        id: ID,
        account_id: 'account-1',
        user_id: 'user-1',
        contact_id: 'c1',
        status: 'open',
        unread_count: 1,
        created_at: '2027-01-01T00:00:00Z',
        updated_at: '2027-01-01T00:00:00Z',
        contact: { id: 'c1', phone: '+14155550123', name: 'Jane', tags: [] },
      },
      error: null,
    };
    const res = await GET(new Request('https://x.test/api/v1/conversations/' + ID), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ id: ID, contact_id: 'c1', status: 'open' });
    expect(body.data).not.toHaveProperty('account_id');
    expect(mocks.filters).toEqual([
      ['id', ID],
      ['account_id', 'account-1'],
    ]);
  });

  it('returns 404 when the conversation is missing or foreign', async () => {
    const res = await GET(new Request('https://x.test/api/v1/conversations/' + ID), params);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });

  it('returns 500 when the read errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.result = { data: null, error: { message: 'boom' } };
      const res = await GET(new Request('https://x.test/api/v1/conversations/' + ID), params);
      expect(res.status).toBe(500);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
