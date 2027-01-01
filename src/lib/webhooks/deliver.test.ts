import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
  isBlockedDestinationError: () => false,
}));
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (s: string) => {
    if (s === 'undecryptable') throw new Error('bad ciphertext');
    return s;
  },
  encrypt: (s: string) => s,
}));

// Control the SSRF guard per-test.
vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => true),
}));

import { dispatchWebhookEvent, MAX_CONSECUTIVE_FAILURES } from './deliver';
import { verifySignatureHeader } from './sign';
import { isDeliverableUrl } from './ssrf';

interface Row {
  id: string;
  url: string;
  secret: string;
}
interface Calls {
  updates: { id: string; payload: Record<string, unknown> }[];
  rpcs: { name: string; args: Record<string, unknown> }[];
}

function makeDb(rows: Row[], calls: Calls) {
  const from = () => {
    let mode: 'select' | 'update' = 'select';
    let payload: Record<string, unknown> = {};
    let id: string | null = null;
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (col: string, val: string) => {
        if (col === 'id') id = val;
        return b;
      },
      update: (p: Record<string, unknown>) => {
        mode = 'update';
        payload = p;
        return b;
      },
      contains: () => Promise.resolve({ data: rows, error: null }),
      then: (resolve: (v: unknown) => unknown) => {
        if (mode === 'update' && id) calls.updates.push({ id, payload });
        return resolve({ data: null, error: null });
      },
    };
    return b;
  };
  const rpc = (name: string, args: Record<string, unknown>) => {
    calls.rpcs.push({ name, args });
    return Promise.resolve({ data: null, error: null });
  };
  return { from, rpc } as unknown as SupabaseClient;
}

const emptyCalls = (): Calls => ({ updates: [], rpcs: [] });

beforeEach(() => {
  vi.mocked(isDeliverableUrl).mockResolvedValue(true);
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe('dispatchWebhookEvent', () => {
  it('signs + POSTs (no redirect follow) and resets failure_count on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'a', url: 'https://a.test/hook', secret: 's1' }], calls),
      'acct-1',
      'message.received',
      { x: 1 }
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('https://a.test/hook');
    expect(opts.redirect).toBe('manual');
    expect(opts.headers['X-Wacrm-Event']).toBe('message.received');
    expect(opts.headers['X-Wacrm-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    // Payload carries a dedupe id.
    expect(JSON.parse(opts.body).id).toMatch(/[0-9a-f-]{36}/);
    expect(calls.updates[0]).toMatchObject({ id: 'a', payload: { failure_count: 0 } });
    expect(calls.rpcs).toHaveLength(0);
  });

  it('records an atomic failure (RPC) when the endpoint errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 } as Response));
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'b', url: 'https://b.test/hook', secret: 's2' }], calls),
      'acct-1',
      'message.received',
      {}
    );

    expect(calls.rpcs[0]).toEqual({
      name: 'record_webhook_failure',
      args: { endpoint_id: 'b', max_failures: MAX_CONSECUTIVE_FAILURES },
    });
    expect(calls.updates).toHaveLength(0);
  });

  it('blocks a non-public target (SSRF guard) without fetching', async () => {
    vi.mocked(isDeliverableUrl).mockResolvedValue(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'c', url: 'https://127.0.0.1/hook', secret: 's3' }], calls),
      'acct-1',
      'message.received',
      {}
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.rpcs[0].name).toBe('record_webhook_failure');
  });

  it('does nothing when no endpoints are subscribed', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();
    await dispatchWebhookEvent(makeDb([], calls), 'acct-1', 'message.received', {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.rpcs).toHaveLength(0);
    expect(calls.updates).toHaveLength(0);
  });

  it('sends a verifiable signature over the exact payload with the documented envelope and headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { cancel: vi.fn(async () => {}) },
    } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();
    const data = {
      whatsapp_message_id: '3EB0BAILEYS1',
      conversation_id: 'conv-1',
      status: 'read',
    };

    await dispatchWebhookEvent(
      makeDb([{ id: 'ep-1', url: 'https://hooks.example.test/wacrm', secret: 'whsec_s1' }], calls),
      'acct-1',
      'message.status_updated',
      data
    );

    const [, opts] = fetchMock.mock.calls[0];
    expect(opts.headers['X-Wacrm-Event']).toBe('message.status_updated');
    expect(opts.headers['X-Wacrm-Webhook-Id']).toBe('ep-1');
    const payload = JSON.parse(opts.body);
    expect(payload).toMatchObject({
      event: 'message.status_updated',
      account_id: 'acct-1',
      data,
    });
    expect(payload.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(payload.occurred_at).toISOString()).toBe(payload.occurred_at);
    const timestamp = Number(/t=(\d+)/.exec(opts.headers['X-Wacrm-Signature'])![1]);
    expect(
      verifySignatureHeader(
        opts.headers['X-Wacrm-Signature'],
        opts.body,
        'whsec_s1',
        timestamp
      )
    ).toBe(true);
    // The response body is released so the socket returns to the pool.
    expect(fetchMock.mock.calls[0][1]).toBeTruthy();
    expect(calls.updates[0]).toMatchObject({
      id: 'ep-1',
      payload: { failure_count: 0, last_delivery_at: expect.any(String) },
    });
  });

  it.each([
    [
      'message.received',
      {
        conversation_id: 'cv-1',
        contact_id: 'ct-1',
        whatsapp_message_id: '3EB0IN1',
        content_type: 'text',
        text: 'hello',
      },
    ],
    ['conversation.created', { conversation_id: 'cv-1', contact_id: 'ct-1' }],
    [
      'message.status_updated',
      { whatsapp_message_id: '3EB0OUT1', conversation_id: 'cv-1', status: 'read' },
    ],
  ])('delivers %s with the Baileys opaque id payload unchanged', async (event, data) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb([{ id: 'ep', url: 'https://hooks.example.test/wacrm', secret: 'whsec_s' }], calls),
      'acct-1',
      event as never,
      data
    );

    const [, opts] = fetchMock.mock.calls[0];
    expect(opts.headers['X-Wacrm-Event']).toBe(event);
    expect(JSON.parse(opts.body)).toMatchObject({ event, account_id: 'acct-1', data });
  });

  it('isolates endpoints: one failing delivery does not stop another', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response)
      .mockResolvedValueOnce({ ok: true, status: 204 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const calls = emptyCalls();

    await dispatchWebhookEvent(
      makeDb(
        [
          { id: 'bad', url: 'https://bad.example.test/hook', secret: 's-bad' },
          { id: 'good', url: 'https://good.example.test/hook', secret: 's-good' },
        ],
        calls
      ),
      'acct-1',
      'message.received',
      { x: 1 }
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls.rpcs).toEqual([
      {
        name: 'record_webhook_failure',
        args: { endpoint_id: 'bad', max_failures: MAX_CONSECUTIVE_FAILURES },
      },
    ]);
    expect(calls.updates).toEqual([
      { id: 'good', payload: { failure_count: 0, last_delivery_at: expect.any(String) } },
    ]);
  });

  it('records a failure without fetching when the signing secret cannot be decrypted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = emptyCalls();
    try {
      await dispatchWebhookEvent(
        makeDb([{ id: 'd', url: 'https://d.example.test/hook', secret: 'undecryptable' }], calls),
        'acct-1',
        'message.received',
        {}
      );
    } finally {
      errorSpy.mockRestore();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.rpcs[0].name).toBe('record_webhook_failure');
  });

  it('treats a redirect response as a failure and does not follow it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 302 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls = emptyCalls();
    try {
      await dispatchWebhookEvent(
        makeDb([{ id: 'r', url: 'https://r.example.test/hook', secret: 's-r' }], calls),
        'acct-1',
        'message.received',
        {}
      );
    } finally {
      warnSpy.mockRestore();
    }
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');
    expect(calls.rpcs[0].name).toBe('record_webhook_failure');
  });
});
