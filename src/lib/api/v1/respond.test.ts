import { describe, expect, it } from 'vitest';
import {
  ApiError,
  fail,
  ok,
  okList,
  rateLimited,
  toApiErrorResponse,
} from './respond';

describe('API v1 response envelopes', () => {
  it('marks success and list responses no-store', async () => {
    const single = ok({ id: 'c1' });
    expect(single.headers.get('cache-control')).toBe('no-store');
    expect(await single.json()).toEqual({ data: { id: 'c1' } });

    const list = okList([{ id: 'c1' }], 'next');
    expect(list.headers.get('cache-control')).toBe('no-store');
    expect(await list.json()).toEqual({
      data: [{ id: 'c1' }],
      meta: { next_cursor: 'next' },
    });
  });

  it('marks error responses no-store and preserves extra headers', async () => {
    const failed = fail('bad_request', 'nope', 400);
    expect(failed.status).toBe(400);
    expect(failed.headers.get('cache-control')).toBe('no-store');

    const limited = toApiErrorResponse(
      rateLimited({
        success: false,
        limit: 120,
        remaining: 0,
        reset: Date.now() + 30_000,
      })
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect((await limited.json()).error.code).toBe('rate_limited');
  });

  it('maps ApiError status/code and hides unknown errors', async () => {
    const forbidden = toApiErrorResponse(new ApiError('forbidden', 'missing scope', 403));
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({
      error: { code: 'forbidden', message: 'missing scope' },
    });

    const errorSpy = console.error;
    console.error = () => {};
    try {
      const unknown = toApiErrorResponse(new Error('secret stack detail'));
      expect(unknown.status).toBe(500);
      expect(await unknown.json()).toEqual({
        error: { code: 'internal', message: 'Internal server error' },
      });
    } finally {
      console.error = errorSpy;
    }
  });
});
