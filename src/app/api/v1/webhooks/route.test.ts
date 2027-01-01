import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listResult: { data: [] as Record<string, unknown>[], error: null as { message: string } | null },
  insertResult: {
    data: null as Record<string, unknown> | null,
    error: null as { message: string } | null,
  },
  inserted: null as Record<string, unknown> | null,
  filters: [] as [string, unknown][],
}));

function fakeSupabase() {
  return {
    from: (table: string) => {
      expect(table).toBe('webhook_endpoints');
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, value: unknown) => {
          mocks.filters.push([col, value]);
          return builder;
        },
        order: async () => mocks.listResult,
        insert: (row: Record<string, unknown>) => {
          mocks.inserted = row;
          return builder;
        },
        single: async () => mocks.insertResult,
      };
      return builder;
    },
  };
}

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: fakeSupabase(),
    accountId: 'account-1',
    createdBy: 'user-1',
  })),
}));

import { GET, POST } from './route';

function post(body: unknown) {
  return new Request('https://x.test/api/v1/webhooks', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.listResult = { data: [], error: null };
  mocks.insertResult = {
    data: {
      id: 'w1',
      url: 'https://example.com/hook',
      events: ['message.received'],
      is_active: true,
      last_delivery_at: null,
      failure_count: 0,
      created_at: '2027-01-01T00:00:00Z',
    },
    error: null,
  };
  mocks.inserted = null;
  mocks.filters = [];
});

describe('GET /api/v1/webhooks', () => {
  it('lists the account endpoints without secrets', async () => {
    mocks.listResult = {
      data: [
        {
          id: 'w1',
          url: 'https://example.com/hook',
          events: ['message.received'],
          is_active: true,
          last_delivery_at: null,
          failure_count: 0,
          created_at: '2027-01-01T00:00:00Z',
        },
      ],
      error: null,
    };
    const res = await GET(new Request('https://x.test/api/v1/webhooks'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.meta).toEqual({ next_cursor: null });
    expect(body.data[0]).not.toHaveProperty('secret');
    expect(mocks.filters).toEqual([['account_id', 'account-1']]);
  });
});

describe('POST /api/v1/webhooks', () => {
  it('registers an https endpoint, encrypts the secret, and returns it once', async () => {
    const res = await POST(
      post({ url: 'https://example.com/hook', events: ['message.received'] })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.secret).toMatch(/^whsec_/);
    expect(body.data).toMatchObject({
      id: 'w1',
      url: 'https://example.com/hook',
      events: ['message.received'],
    });
    expect(mocks.inserted).toMatchObject({
      account_id: 'account-1',
      created_by: 'user-1',
      url: 'https://example.com/hook',
      events: ['message.received'],
    });
    expect(mocks.inserted?.secret).not.toBe(body.data.secret);
    expect(String(mocks.inserted?.secret)).not.toContain(body.data.secret);
  });

  it.each([
    ['http://example.com/hook', ['message.received']],
    ['https://user:pass@example.com/hook', ['message.received']],
    ['https://example.com/hook', []],
    ['https://example.com/hook', ['not.an.event']],
    ['https://example.com/hook', 'message.received'],
  ])('rejects invalid input (%s / %s)', async (url, events) => {
    const res = await POST(post({ url, events }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
    expect(mocks.inserted).toBeNull();
  });

  it('returns 500 when the insert fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.insertResult = { data: null, error: { message: 'boom' } };
      const res = await POST(
        post({ url: 'https://example.com/hook', events: ['message.received'] })
      );
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe('internal');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
