import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  WorkerClientError,
  WorkerUnavailableError,
  getWorkerBaseUrl,
  isWorkerConfigured,
  workerHealth,
  workerRequest,
  workerSend,
  workerSessionCommand,
  workerSessionStatus,
} from './worker-client'

const ENV = {
  WHATSAPP_WORKER_URL: 'http://worker:3100/',
  WHATSAPP_WORKER_SECRET: 'worker-secret-0123456789',
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('worker URL resolution', () => {
  it('uses WHATSAPP_WORKER_URL and strips trailing slashes', () => {
    expect(getWorkerBaseUrl({ WHATSAPP_WORKER_URL: 'http://worker:3100///' })).toBe(
      'http://worker:3100'
    )
  })

  it('falls back to localhost when the embedded worker is enabled', () => {
    expect(getWorkerBaseUrl({ ENABLE_EMBEDDED_WHATSAPP_WORKER: 'true' })).toBe(
      'http://127.0.0.1:3100'
    )
    expect(
      getWorkerBaseUrl({
        ENABLE_EMBEDDED_WHATSAPP_WORKER: 'true',
        WHATSAPP_WORKER_PORT: '3999',
      })
    ).toBe('http://127.0.0.1:3999')
  })

  it('returns null without a URL or embedded worker', () => {
    expect(getWorkerBaseUrl({})).toBeNull()
    expect(getWorkerBaseUrl({ ENABLE_EMBEDDED_WHATSAPP_WORKER: 'false' })).toBeNull()
  })

  it('is configured only with a URL and a secret', () => {
    expect(isWorkerConfigured(ENV)).toBe(true)
    expect(isWorkerConfigured({ WHATSAPP_WORKER_URL: 'http://worker:3100' })).toBe(false)
    expect(isWorkerConfigured({ WHATSAPP_WORKER_SECRET: 'secret' })).toBe(false)
    expect(
      isWorkerConfigured({
        ENABLE_EMBEDDED_WHATSAPP_WORKER: 'true',
        WHATSAPP_WORKER_SECRET: 'secret',
      })
    ).toBe(true)
  })
})

describe('workerRequest', () => {
  it('throws WorkerUnavailableError when not configured', async () => {
    await expect(
      workerRequest('/health', { env: {}, fetchImpl: vi.fn() as never })
    ).rejects.toBeInstanceOf(WorkerUnavailableError)
    await expect(
      workerRequest('/health', { env: { WHATSAPP_WORKER_URL: 'http://worker:3100' } })
    ).rejects.toMatchObject({ code: 'worker_unavailable', httpStatus: 503 })
  })

  it('sends the bearer secret and returns the parsed payload', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, value: 42 }))
    const result = await workerRequest<{ ok: true; value: number }>('/health', {
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toEqual({ ok: true, value: 42 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://worker:3100/health')
    expect(init.method).toBe('GET')
    expect(init.headers).toEqual({
      authorization: 'Bearer worker-secret-0123456789',
    })
    expect(init.body).toBeUndefined()
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('serializes JSON bodies and sets content-type', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ok: true, result: { providerMessageId: 'OUT-1' } })
    )
    await workerRequest('/internal/send', {
      method: 'POST',
      body: { accountId: 'acc-1', kind: 'text' },
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({
      authorization: 'Bearer worker-secret-0123456789',
      'content-type': 'application/json',
    })
    expect(init.body).toBe('{"accountId":"acc-1","kind":"text"}')
  })

  it('maps worker error payloads to WorkerClientError', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        { ok: false, error: { code: 'not_connected', message: 'Session is disconnected' } },
        409
      )
    )
    await expect(
      workerRequest('/internal/send', {
        method: 'POST',
        body: {},
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({
      name: 'WorkerClientError',
      code: 'not_connected',
      message: 'Session is disconnected',
      httpStatus: 409,
    })
  })

  it('maps non-JSON error responses to an internal WorkerClientError', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('gateway timeout', { status: 504 })
    )
    await expect(
      workerRequest('/health', { env: ENV, fetchImpl: fetchImpl as unknown as typeof fetch })
    ).rejects.toMatchObject({
      code: 'internal',
      message: 'Worker returned HTTP 504',
      httpStatus: 504,
    })
  })

  it('treats ok=true with a non-2xx status as an error', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }, 500))
    await expect(
      workerRequest('/health', { env: ENV, fetchImpl: fetchImpl as unknown as typeof fetch })
    ).rejects.toMatchObject({
      code: 'internal',
      httpStatus: 500,
    })
  })

  it('wraps network failures in WorkerUnavailableError', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED')
    })
    const err = await workerRequest('/health', {
      env: ENV,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(WorkerUnavailableError)
    expect((err as Error).message).toContain('ECONNREFUSED')
    expect((err as WorkerClientError).code).toBe('worker_unavailable')
  })
})

describe('worker client helpers', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env.WHATSAPP_WORKER_URL = ENV.WHATSAPP_WORKER_URL
    process.env.WHATSAPP_WORKER_SECRET = ENV.WHATSAPP_WORKER_SECRET
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = { ...originalEnv }
  })

  it('workerSend posts the request and unwraps the result', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, result: { providerMessageId: 'OUT-1' } })
    )
    const result = await workerSend({
      accountId: 'acc-1',
      kind: 'text',
      to: '+15551230000',
      text: 'hello',
    })
    expect(result).toEqual({ providerMessageId: 'OUT-1' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://worker:3100/internal/send')
    expect(JSON.parse(String(init.body))).toEqual({
      accountId: 'acc-1',
      kind: 'text',
      to: '+15551230000',
      text: 'hello',
    })
  })

  it('workerSessionStatus encodes the account id', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, session: { accountId: 'acc/1', status: 'connected' } })
    )
    const session = await workerSessionStatus('acc/1')
    expect(session).toMatchObject({ accountId: 'acc/1', status: 'connected' })
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://worker:3100/internal/session/status?accountId=acc%2F1'
    )
  })

  it('workerSessionCommand posts the type, account and optional command id', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({ ok: true, session: { accountId: 'acc-1', status: 'pairing' } })
    )
    await workerSessionCommand('connect', 'acc-1', 'cmd-1')
    let [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://worker:3100/internal/session/connect')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      accountId: 'acc-1',
      commandId: 'cmd-1',
    })

    await workerSessionCommand('logout', 'acc-1')
    ;[url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(url).toBe('http://worker:3100/internal/session/logout')
    expect(JSON.parse(String(init.body))).toEqual({ accountId: 'acc-1' })
  })

  it('workerHealth reads /health', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        workerId: 'w1',
        authStore: 'postgres',
        embedded: false,
        sessions: 0,
        uptimeSeconds: 12,
      })
    )
    const health = await workerHealth()
    expect(health).toMatchObject({ ok: true, workerId: 'w1' })
    expect(fetchMock.mock.calls[0][0]).toBe('http://worker:3100/health')
  })
})
