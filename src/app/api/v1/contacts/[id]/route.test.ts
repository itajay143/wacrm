import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getContactById: vi.fn(),
  setContactTags: vi.fn(),
  resolveAuditUserId: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: {
      from: (table: string) => {
        expect(table).toBe('contacts');
        const builder: Record<string, unknown> = {
          update: (payload: Record<string, unknown>) => {
            mocks.update(payload);
            return builder;
          },
          eq: () => builder,
          then: (resolve: (v: { error: null }) => unknown) => resolve({ error: null }),
        };
        return builder;
      },
    },
    accountId: 'account-1',
  })),
}));

vi.mock('@/lib/api/v1/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/contacts')>()),
  getContactById: mocks.getContactById,
  setContactTags: mocks.setContactTags,
  resolveAuditUserId: mocks.resolveAuditUserId,
}));

import { ContactError } from '@/lib/api/v1/contacts';
import { GET, PATCH } from './route';

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
const params = { params: Promise.resolve({ id: ID }) };

function req(method = 'GET', body?: unknown) {
  return new Request('https://x.test/api/v1/contacts/' + ID, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.getContactById.mockReset();
  mocks.setContactTags.mockReset();
  mocks.resolveAuditUserId.mockReset();
  mocks.update.mockReset();
  mocks.getContactById.mockResolvedValue({ id: ID, name: 'Jane', tags: [] });
  mocks.resolveAuditUserId.mockResolvedValue('owner-1');
  mocks.setContactTags.mockResolvedValue(undefined);
});

describe('GET /api/v1/contacts/{id}', () => {
  it('returns the contact', async () => {
    const res = await GET(req(), params);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ id: ID, name: 'Jane' });
  });

  it('returns 404 when the contact is not in this account', async () => {
    mocks.getContactById.mockResolvedValue(null);
    const res = await GET(req(), params);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });
});

describe('PATCH /api/v1/contacts/{id}', () => {
  it('updates only the fields supplied and allows clearing with null', async () => {
    const res = await PATCH(
      req('PATCH', { name: null, company: 'Acme', tags: ['vip', 42] }),
      params
    );
    expect(res.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ name: null, company: 'Acme', updated_at: expect.any(String) })
    );
    expect(mocks.setContactTags).toHaveBeenCalledWith(
      expect.anything(),
      'account-1',
      'owner-1',
      ID,
      ['vip']
    );
  });

  it('rejects a non-string/non-null scalar field', async () => {
    const res = await PATCH(req('PATCH', { name: 123 }), params);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing contact before mutating', async () => {
    mocks.getContactById.mockResolvedValue(null);
    const res = await PATCH(req('PATCH', { name: 'X' }), params);
    expect(res.status).toBe(404);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('maps ContactError from tag syncing', async () => {
    mocks.setContactTags.mockRejectedValue(new ContactError('Failed to update contact tags', 500));
    const res = await PATCH(req('PATCH', { tags: ['vip'] }), params);
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('internal');
  });

  it('maps a 404 ContactError to not_found rather than internal', async () => {
    mocks.setContactTags.mockRejectedValue(new ContactError('Contact not found', 404));
    const res = await PATCH(req('PATCH', { tags: ['vip'] }), params);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });
});
