import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => unknown>,
  createBroadcast: vi.fn(),
  deliverBroadcast: vi.fn(),
  finalizeBroadcastStatus: vi.fn(),
  resolveAuditUserId: vi.fn(),
  supabase: { __client: true },
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (callback: () => unknown) => {
    mocks.afterCallbacks.push(callback);
  },
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: mocks.supabase,
    accountId: 'account-1',
  })),
}));

vi.mock('@/lib/api/v1/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/contacts')>()),
  resolveAuditUserId: mocks.resolveAuditUserId,
}));

vi.mock('@/lib/whatsapp/broadcast-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/broadcast-core')>()),
  createBroadcast: mocks.createBroadcast,
  deliverBroadcast: mocks.deliverBroadcast,
  finalizeBroadcastStatus: mocks.finalizeBroadcastStatus,
}));

import { ContactError } from '@/lib/api/v1/contacts';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { POST } from './route';

function request(body: unknown) {
  return new Request('https://x.test/api/v1/broadcasts', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const validBody = {
  name: 'July promo',
  template_name: 'promo_july',
  template_language: 'en_US',
  recipients: [
    { to: '+14155550123', params: ['Jane'] },
    { to: '+14155550124' },
  ],
};

function baileysPlan() {
  return {
    broadcastId: 'b1',
    accountId: 'account-1',
    provider: 'baileys',
    templateName: 'promo_july',
    templateLanguage: 'en_US',
    phoneNumberId: null,
    accessToken: '',
    templateRow: null,
    planned: [
      { recipientRowId: 'r1', phone: '14155550123', params: ['Jane'] },
      { recipientRowId: 'r2', phone: '14155550124', params: [] },
    ],
    rejected: 1,
    duplicates: 0,
  };
}

beforeEach(() => {
  mocks.afterCallbacks = [];
  mocks.createBroadcast.mockReset();
  mocks.deliverBroadcast.mockReset();
  mocks.finalizeBroadcastStatus.mockReset();
  mocks.resolveAuditUserId.mockReset();
  mocks.resolveAuditUserId.mockResolvedValue('owner-1');
  mocks.createBroadcast.mockResolvedValue(baileysPlan());
  mocks.deliverBroadcast.mockResolvedValue(undefined);
  mocks.finalizeBroadcastStatus.mockResolvedValue(undefined);
});

describe('POST /api/v1/broadcasts', () => {
  it('persists a Baileys broadcast, returns 202, and enqueues delivery in after()', async () => {
    const res = await POST(request(validBody));
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data).toEqual({
      broadcast_id: 'b1',
      status: 'sending',
      total_recipients: 2,
      accepted: 2,
      rejected: 1,
      duplicates: 0,
    });

    expect(mocks.createBroadcast).toHaveBeenCalledWith(
      mocks.supabase,
      'account-1',
      'owner-1',
      {
        name: 'July promo',
        templateName: 'promo_july',
        templateLanguage: 'en_US',
        recipients: [
          { to: '+14155550123', params: ['Jane'] },
          { to: '+14155550124', params: undefined },
        ],
      }
    );
    expect(mocks.deliverBroadcast).not.toHaveBeenCalled();
    expect(mocks.afterCallbacks).toHaveLength(1);
    await mocks.afterCallbacks[0]();
    expect(mocks.deliverBroadcast).toHaveBeenCalledWith(mocks.supabase, baileysPlan());
    expect(mocks.finalizeBroadcastStatus).not.toHaveBeenCalled();
  });

  it('settles the broadcast when background delivery throws instead of leaking a rejection', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.deliverBroadcast.mockRejectedValue(new Error('queue insert failed'));
      const res = await POST(request(validBody));
      expect(res.status).toBe(202);
      await expect(mocks.afterCallbacks[0]()).resolves.toBeUndefined();
      expect(mocks.finalizeBroadcastStatus).toHaveBeenCalledWith(
        mocks.supabase,
        'account-1',
        'b1'
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects a non-object body with 400 bad_request', async () => {
    const res = await POST(
      new Request('https://x.test/api/v1/broadcasts', {
        method: 'POST',
        body: 'null',
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
    expect(mocks.createBroadcast).not.toHaveBeenCalled();
  });

  it.each([
    ['template_not_found', 400],
    ['template_malformed', 500],
    ['bad_request', 400],
    ['whatsapp_not_configured', 400],
  ])('maps BroadcastError %s to HTTP %i', async (code, status) => {
    mocks.createBroadcast.mockRejectedValue(new BroadcastError(code, 'nope', status));
    const res = await POST(request(validBody));
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { code, message: 'nope' } });
  });

  it('maps ContactError from audit-user resolution to the envelope', async () => {
    mocks.resolveAuditUserId.mockRejectedValue(
      new ContactError('Account owner could not be resolved', 500)
    );
    const res = await POST(request(validBody));
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('internal');
  });

  it('maps ContactError 404 to not_found', async () => {
    mocks.resolveAuditUserId.mockRejectedValue(
      new ContactError('Contact not found', 404)
    );
    const res = await POST(request(validBody));
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
  });
});
