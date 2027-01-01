import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  result: { data: null as Record<string, unknown> | null, error: null as { message: string } | null },
  filters: [] as [string, unknown][],
  scopeArgs: [] as unknown[],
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
  requireApiKey: vi.fn(async (_request: Request, scopes?: unknown) => {
    mocks.scopeArgs.push(scopes);
    return {
      supabase: fakeSupabase(),
      accountId: 'account-1',
    };
  }),
}));

import { GET } from './route';

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';

beforeEach(() => {
  mocks.result = { data: null, error: null };
  mocks.filters = [];
  mocks.scopeArgs = [];
});

describe('GET /api/v1/broadcasts/{id}', () => {
  it('returns the account-scoped broadcast counts', async () => {
    mocks.result = {
      data: {
        id: ID,
        name: 'Promo',
        template_name: 'promo',
        template_language: 'en_US',
        status: 'sending',
        total_recipients: 2,
        sent_count: 1,
        delivered_count: 1,
        read_count: 0,
        replied_count: 0,
        failed_count: 0,
      },
      error: null,
    };
    const res = await GET(new Request('https://x.test/api/v1/broadcasts/' + ID), {
      params: Promise.resolve({ id: ID }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ id: ID, status: 'sending' });
    expect(mocks.filters).toEqual([
      ['id', ID],
      ['account_id', 'account-1'],
    ]);
    // Read-only keys can poll status without the send scope.
    expect(mocks.scopeArgs).toEqual([['broadcasts:read', 'broadcasts:send']]);
  });

  it('returns 404 for a missing or foreign broadcast', async () => {
    const res = await GET(new Request('https://x.test/api/v1/broadcasts/' + ID), {
      params: Promise.resolve({ id: ID }),
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });

  it('returns 500 when the read fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.result = { data: null, error: { message: 'boom' } };
      const res = await GET(new Request('https://x.test/api/v1/broadcasts/' + ID), {
        params: Promise.resolve({ id: ID }),
      });
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe('internal');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
