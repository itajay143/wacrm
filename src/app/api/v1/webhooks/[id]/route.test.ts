import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  result: { data: null as Record<string, unknown> | null, error: null as { message: string } | null },
  updatePayload: null as Record<string, unknown> | null,
  filters: [] as [string, unknown][],
}));

function fakeSupabase() {
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: (col: string, value: unknown) => {
      mocks.filters.push([col, value]);
      return builder;
    },
    update: (payload: Record<string, unknown>) => {
      mocks.updatePayload = payload;
      return builder;
    },
    delete: () => builder,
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

import { DELETE, GET, PATCH } from './route';

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
const params = { params: Promise.resolve({ id: ID }) };
const row = {
  id: ID,
  url: 'https://example.com/hook',
  events: ['message.received'],
  is_active: true,
  last_delivery_at: null,
  failure_count: 0,
  created_at: '2027-01-01T00:00:00Z',
};

function req(method = 'GET', body?: unknown) {
  return new Request('https://x.test/api/v1/webhooks/' + ID, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.result = { data: null, error: null };
  mocks.updatePayload = null;
  mocks.filters = [];
});

describe('GET /api/v1/webhooks/{id}', () => {
  it('reads an account-scoped endpoint without its secret', async () => {
    mocks.result = { data: row, error: null };
    const res = await GET(req(), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual(row);
    expect(body.data).not.toHaveProperty('secret');
    expect(mocks.filters).toEqual([
      ['id', ID],
      ['account_id', 'account-1'],
    ]);
  });

  it('returns 404 when not found', async () => {
    const res = await GET(req(), params);
    expect(res.status).toBe(404);
  });
});

describe('PATCH /api/v1/webhooks/{id}', () => {
  it('updates url/events and clears failure_count when re-enabled', async () => {
    mocks.result = { data: row, error: null };
    const res = await PATCH(
      req('PATCH', {
        url: 'https://new.example.com/hook',
        events: ['message.status_updated'],
        is_active: true,
      }),
      params
    );
    expect(res.status).toBe(200);
    expect(mocks.updatePayload).toEqual({
      url: 'https://new.example.com/hook',
      events: ['message.status_updated'],
      is_active: true,
      failure_count: 0,
    });
  });

  it('rejects bad fields and empty bodies', async () => {
    for (const body of [
      {},
      { url: 'http://insecure.example.com/hook' },
      { events: [] },
      { is_active: 'yes' },
    ]) {
      const res = await PATCH(req('PATCH', body), params);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('bad_request');
    }
    expect(mocks.updatePayload).toBeNull();
  });

  it('returns 404 when the update matches no account row', async () => {
    mocks.result = { data: null, error: null };
    const res = await PATCH(req('PATCH', { is_active: false }), params);
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/v1/webhooks/{id}', () => {
  it('deletes an account-scoped endpoint', async () => {
    mocks.result = { data: { id: ID }, error: null };
    const res = await DELETE(req('DELETE'), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { id: ID, deleted: true } });
    expect(mocks.filters).toEqual([
      ['id', ID],
      ['account_id', 'account-1'],
    ]);
  });

  it('returns 404 when not found', async () => {
    const res = await DELETE(req('DELETE'), params);
    expect(res.status).toBe(404);
  });
});
