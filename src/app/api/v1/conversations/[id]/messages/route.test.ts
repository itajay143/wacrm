import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  convResult: { data: null as Record<string, unknown> | null, error: null as { message: string } | null },
  messagesResult: { data: [] as Record<string, unknown>[], error: null as { message: string } | null },
  queriedMessages: false,
  messageFilters: [] as [string, unknown][],
  limits: [] as number[],
}));

function fakeSupabase() {
  return {
    from: (table: string) => {
      if (table === 'conversations') {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          maybeSingle: async () => mocks.convResult,
        };
        return builder;
      }
      if (table === 'messages') {
        mocks.queriedMessages = true;
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (col: string, value: unknown) => {
            mocks.messageFilters.push([col, value]);
            return builder;
          },
          order: () => builder,
          limit: (n: number) => {
            mocks.limits.push(n);
            return builder;
          },
          or: () => builder,
          then: (resolve: (v: unknown) => unknown) => resolve(mocks.messagesResult),
        };
        return builder;
      }
      throw new Error('unexpected table ' + table);
    },
  };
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

function req(query = '') {
  return new Request('https://x.test/api/v1/conversations/' + ID + '/messages' + query);
}

beforeEach(() => {
  mocks.convResult = { data: { id: ID }, error: null };
  mocks.messagesResult = { data: [], error: null };
  mocks.queriedMessages = false;
  mocks.messageFilters = [];
  mocks.limits = [];
});

describe('GET /api/v1/conversations/{id}/messages', () => {
  it('verifies conversation ownership before listing messages', async () => {
    mocks.convResult = { data: null, error: null };
    const res = await GET(req(), params);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
    expect(mocks.queriedMessages).toBe(false);
  });

  it('serializes messages with opaque provider ids and pagination', async () => {
    mocks.messagesResult = {
      data: [
        {
          id: 'm1',
          conversation_id: ID,
          sender_type: 'customer',
          content_type: 'text',
          content_text: 'hello',
          message_id: '3EB0IN1',
          status: 'delivered',
          created_at: '2027-01-01T00:00:01Z',
        },
        {
          id: 'm2',
          conversation_id: ID,
          sender_type: 'agent',
          content_type: 'text',
          content_text: 'hi',
          message_id: '3EB0OUT2',
          status: 'sent',
          created_at: '2027-01-01T00:00:00Z',
        },
      ],
      error: null,
    };
    const res = await GET(req('?limit=1'), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: 'm1',
      direction: 'inbound',
      whatsapp_message_id: '3EB0IN1',
    });
    expect(body.meta.next_cursor).toEqual(expect.any(String));
    expect(mocks.messageFilters).toEqual([['conversation_id', ID]]);
    expect(mocks.limits).toEqual([2]);
  });

  it('returns 500 when listing messages fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.messagesResult = { data: [], error: { message: 'boom' } };
      const res = await GET(req(), params);
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe('internal');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
