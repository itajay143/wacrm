import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkerError } from './errors'
import {
  createInternalServer,
  verifyWorkerSecret,
  type InternalServerDeps,
} from './internal-server'
import type { WorkerSessionSummary } from '../src/lib/whatsapp/worker-protocol'
import type { SessionCommandConsumer } from './command-consumer'
import type { SessionManager } from './session-manager'
import { makeSnapshot, testLogger } from './test-helpers'

const SECRET = 'worker-secret-0123456789abcdef'

const servers: Array<{ stop(): Promise<void> }> = []

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()
    await server?.stop()
  }
})

async function startServer(overrides: Partial<InternalServerDeps> = {}) {
  const manager = {
    sessionCount: vi.fn(() => 2),
    sessionSummaries: vi.fn((): WorkerSessionSummary[] => []),
    status: vi.fn(async (accountId: string) =>
      makeSnapshot(accountId, 'connected', { meJid: '1555@s.whatsapp.net' })
    ),
    send: vi.fn(async () => ({
      providerMessageId: 'OUT-1',
    })),
  }
  const commandConsumer = {
    runCommand: vi.fn(async (type: string, accountId: string) =>
      makeSnapshot(accountId, type === 'connect' ? 'pairing' : 'disconnected')
    ),
  }
  const { logger, lines } = testLogger('http-test')
  const server = createInternalServer({
    manager: manager as unknown as SessionManager,
    commandConsumer: commandConsumer as unknown as SessionCommandConsumer,
    logger,
    secret: SECRET,
    workerId: 'worker-test',
    authStore: 'postgres',
    embedded: false,
    host: '127.0.0.1',
    port: 0,
    startedAtMs: 1_700_000_000_000,
    now: () => 1_700_000_060_000,
    ...overrides,
  })
  const address = await server.start()
  servers.push(server)
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    manager,
    commandConsumer,
    lines,
    address,
  }
}

async function call(
  base: string,
  path: string,
  opts: {
    method?: string
    headers?: Record<string, string>
    body?: unknown
    rawBody?: string
  } = {}
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  let body: string | undefined
  if (opts.rawBody !== undefined) {
    body = opts.rawBody
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body,
  })
  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, json, headers: res.headers }
}

describe('verifyWorkerSecret', () => {
  it('accepts only the exact secret', () => {
    expect(verifyWorkerSecret(SECRET, SECRET)).toBe(true)
    expect(verifyWorkerSecret(`${SECRET}x`, SECRET)).toBe(false)
    expect(verifyWorkerSecret(SECRET.slice(0, -1), SECRET)).toBe(false)
    expect(verifyWorkerSecret('', SECRET)).toBe(false)
    expect(verifyWorkerSecret(null, SECRET)).toBe(false)
    expect(verifyWorkerSecret(SECRET, '')).toBe(false)
  })
})

describe('internal server authentication', () => {
  it('rejects missing or wrong credentials on every endpoint', async () => {
    const { base } = await startServer()
    for (const path of ['/health', '/internal/session/status?accountId=acc-1']) {
      const missing = await call(base, path)
      expect(missing.status).toBe(401)
      expect(missing.json).toEqual({
        ok: false,
        error: { code: 'unauthorized', message: 'Unauthorized' },
      })
      const wrong = await call(base, path, {
        headers: { authorization: 'Bearer wrong-secret-000000000' },
      })
      expect(wrong.status).toBe(401)
      const wrongLength = await call(base, path, {
        headers: { authorization: 'Bearer short' },
      })
      expect(wrongLength.status).toBe(401)
    }
  })

  it('accepts Bearer, raw Authorization and x-worker-secret headers', async () => {
    const { base } = await startServer()
    const bearer = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(bearer.status).toBe(200)
    const raw = await call(base, '/health', {
      headers: { authorization: SECRET },
    })
    expect(raw.status).toBe(200)
    const header = await call(base, '/health', {
      headers: { 'x-worker-secret': SECRET },
    })
    expect(header.status).toBe(200)
  })
})

describe('internal server endpoints', () => {
  it('serves GET /health with runtime info', async () => {
    const { base, address } = await startServer()
    expect(address.host).toBe('127.0.0.1')
    const res = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({
      ok: true,
      workerId: 'worker-test',
      authStore: 'postgres',
      embedded: false,
      sessions: 2,
      sessionSummaries: [],
      queue: null,
      eventSpool: null,
      messageCache: null,
      pendingReactions: null,
      uptimeSeconds: 60,
    })
    expect(res.headers.get('cache-control')).toBe('no-store')
    const wrongMethod = await call(base, '/health', {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(wrongMethod.status).toBe(405)
  })

  it('exposes per-account session summaries and outbound queue counts on /health', async () => {
    const { base, manager } = await startServer({
      queueStats: async () => ({
        queued: 3,
        processing: 1,
        failed: 2,
        oldestQueuedAgeMs: 45_000,
      }),
    })
    manager.sessionSummaries.mockReturnValue([
      {
        accountId: 'acc-1',
        status: 'connected',
        phoneE164: '+15551230000',
        pushName: 'Shop',
        lastDisconnectCode: null,
        lastError: null,
      },
    ])
    const res = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      ok: true,
      sessions: 2,
      sessionSummaries: [
        {
          accountId: 'acc-1',
          status: 'connected',
          phoneE164: '+15551230000',
          pushName: 'Shop',
        },
      ],
      queue: {
        queued: 3,
        processing: 1,
        failed: 2,
        oldestQueuedAgeMs: 45_000,
      },
    })
  })

  it('keeps /health answering when queue stats fail', async () => {
    const { base } = await startServer({
      queueStats: async () => {
        throw new Error('db down')
      },
    })
    const res = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, sessions: 2, queue: null })
  })

  it('reports inbound event spool depth on /health', async () => {
    const { base } = await startServer({
      eventStats: () => ({
        unpersisted: 2,
        spoolEvents: 2,
        spoolBytes: 4096,
        spoolMaxEvents: 10_000,
        spoolMaxBytes: 64 * 1024 * 1024,
      }),
    })
    const res = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      ok: true,
      eventSpool: {
        unpersisted: 2,
        spoolEvents: 2,
        spoolBytes: 4096,
        spoolMaxEvents: 10_000,
        spoolMaxBytes: 64 * 1024 * 1024,
      },
    })
  })

  it('keeps /health answering when event spool stats fail', async () => {
    const { base } = await startServer({
      eventStats: () => {
        throw new Error('spool unavailable')
      },
    })
    const res = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, eventSpool: null })
  })

  it('reports message-cache counters and the last pending-reaction sweep on /health', async () => {
    const { base } = await startServer({
      cacheStats: () => ({
        memoryHits: 4,
        memoryMisses: 2,
        persistedHits: 1,
        persistedMisses: 3,
        prunedOnWrite: 5,
        cleanupDeleted: 6,
      }),
      reactionStats: () => ({
        reconciled: 1,
        expired: 2,
        remaining: 3,
        sweptAt: '2027-01-02T00:00:00.000Z',
      }),
    })
    const res = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      ok: true,
      messageCache: {
        memoryHits: 4,
        memoryMisses: 2,
        persistedHits: 1,
        persistedMisses: 3,
        prunedOnWrite: 5,
        cleanupDeleted: 6,
      },
      pendingReactions: {
        reconciled: 1,
        expired: 2,
        remaining: 3,
        sweptAt: '2027-01-02T00:00:00.000Z',
      },
    })
  })

  it('keeps /health answering when cache or reaction stats fail', async () => {
    const { base } = await startServer({
      cacheStats: () => {
        throw new Error('cache stats down')
      },
      reactionStats: () => {
        throw new Error('reaction stats down')
      },
    })
    const res = await call(base, '/health', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      ok: true,
      messageCache: null,
      pendingReactions: null,
    })
  })

  it('serves GET /internal/session/status', async () => {
    const { base, manager } = await startServer()
    const res = await call(base, '/internal/session/status?accountId=acc-1', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(200)
    expect(manager.status).toHaveBeenCalledWith('acc-1')
    expect(res.json).toMatchObject({
      ok: true,
      session: { accountId: 'acc-1', status: 'connected', meJid: '1555@s.whatsapp.net' },
    })
    const missing = await call(base, '/internal/session/status', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(missing.status).toBe(400)
    expect(missing.json).toMatchObject({
      ok: false,
      error: { code: 'bad_request', message: 'accountId is required' },
    })
    const wrongMethod = await call(base, '/internal/session/status?accountId=acc-1', {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(wrongMethod.status).toBe(405)
  })

  it('parses and forwards POST /internal/send requests', async () => {
    const { base, manager } = await startServer()
    const auth = { authorization: `Bearer ${SECRET}` }

    const text = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: {
        accountId: 'acc-1',
        kind: 'text',
        to: ' +15551230000 ',
        text: 'hello',
        contextMessageId: 'IN-1',
      },
    })
    expect(text.status).toBe(200)
    expect(text.json).toEqual({ ok: true, result: { providerMessageId: 'OUT-1' } })
    expect(manager.send).toHaveBeenNthCalledWith(1, 'acc-1', {
      accountId: 'acc-1',
      kind: 'text',
      to: '+15551230000',
      text: 'hello',
      contextMessageId: 'IN-1',
    })

    const reaction = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: {
        accountId: 'acc-1',
        kind: 'reaction',
        to: '15551230000',
        targetMessageId: 'IN-1',
        emoji: '👍',
      },
    })
    expect(reaction.status).toBe(200)
    expect(manager.send).toHaveBeenNthCalledWith(2, 'acc-1', {
      accountId: 'acc-1',
      kind: 'reaction',
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
    })

    const typing = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: { accountId: 'acc-1', kind: 'typing', messageId: 'IN-1' },
    })
    expect(typing.status).toBe(200)
    expect(manager.send).toHaveBeenNthCalledWith(3, 'acc-1', {
      accountId: 'acc-1',
      kind: 'typing',
      messageId: 'IN-1',
    })
  })

  it('validates /internal/send bodies', async () => {
    const { base, manager } = await startServer()
    const auth = { authorization: `Bearer ${SECRET}` }
    const cases: Array<{ body?: unknown; rawBody?: string; message: string }> = [
      { rawBody: '{not json', message: 'Invalid JSON body' },
      { rawBody: '[1,2]', message: 'Invalid JSON body' },
      { body: { kind: 'text', to: '1555', text: 'hi' }, message: 'accountId is required' },
      {
        body: { accountId: 'acc-1', kind: 'text', to: '1555', text: '' },
        message: 'to and text are required for text sends',
      },
      {
        body: { accountId: 'acc-1', kind: 'reaction', to: '1555', emoji: '👍' },
        message: 'to, targetMessageId and emoji are required for reactions',
      },
      {
        body: { accountId: 'acc-1', kind: 'typing' },
        message: 'messageId is required for typing',
      },
      {
        body: { accountId: 'acc-1', kind: 'carrier-pigeon' },
        message: 'Unsupported send kind',
      },
    ]
    for (const testCase of cases) {
      const res = await call(base, '/internal/send', {
        method: 'POST',
        headers: auth,
        body: testCase.body,
        rawBody: testCase.rawBody,
      })
      expect(res.status, testCase.message).toBe(400)
      expect(res.json).toEqual({
        ok: false,
        error: { code: 'bad_request', message: testCase.message },
      })
    }
    expect(manager.send).not.toHaveBeenCalled()

    const tooLarge = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      rawBody: JSON.stringify({
        accountId: 'acc-1',
        kind: 'text',
        to: '1555',
        text: 'x'.repeat(300 * 1024),
      }),
    })
    expect(tooLarge.status).toBe(413)
    expect(tooLarge.json).toMatchObject({
      ok: false,
      error: { code: 'bad_request', message: 'Request body too large' },
    })

    const wrongMethod = await call(base, '/internal/send', { headers: auth })
    expect(wrongMethod.status).toBe(405)
  })

  it('dispatches session commands with an optional command id', async () => {
    const { base, commandConsumer } = await startServer()
    const auth = { authorization: `Bearer ${SECRET}` }
    for (const type of ['connect', 'disconnect', 'logout', 'restart']) {
      const res = await call(base, `/internal/session/${type}`, {
        method: 'POST',
        headers: auth,
        body: { accountId: 'acc-1', commandId: 'cmd-1' },
      })
      expect(res.status).toBe(200)
      expect(res.json).toMatchObject({
        ok: true,
        session: { accountId: 'acc-1' },
      })
    }
    expect(commandConsumer.runCommand.mock.calls).toEqual([
      ['connect', 'acc-1', 'cmd-1'],
      ['disconnect', 'acc-1', 'cmd-1'],
      ['logout', 'acc-1', 'cmd-1'],
      ['restart', 'acc-1', 'cmd-1'],
    ])

    const withoutId = await call(base, '/internal/session/connect', {
      method: 'POST',
      headers: auth,
      body: { accountId: 'acc-1' },
    })
    expect(withoutId.status).toBe(200)
    expect(commandConsumer.runCommand).toHaveBeenLastCalledWith(
      'connect',
      'acc-1',
      null
    )

    const missingAccount = await call(base, '/internal/session/connect', {
      method: 'POST',
      headers: auth,
      body: { commandId: 'cmd-2' },
    })
    expect(missingAccount.status).toBe(400)

    const wrongMethod = await call(base, '/internal/session/connect', {
      headers: auth,
    })
    expect(wrongMethod.status).toBe(405)
  })

  it('maps WorkerError codes to HTTP statuses and logs internal errors', async () => {
    const { base, manager, lines } = await startServer()
    const auth = { authorization: `Bearer ${SECRET}` }
    manager.send.mockRejectedValueOnce(
      new WorkerError('not_connected', 'WhatsApp session is disconnected')
    )
    const notConnected = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: { accountId: 'acc-1', kind: 'text', to: '1555', text: 'hi' },
    })
    expect(notConnected.status).toBe(409)
    expect(notConnected.json).toEqual({
      ok: false,
      error: { code: 'not_connected', message: 'WhatsApp session is disconnected' },
    })

    manager.send.mockRejectedValueOnce(new Error('unexpected boom'))
    const internal = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: { accountId: 'acc-1', kind: 'text', to: '1555', text: 'hi' },
    })
    expect(internal.status).toBe(500)
    expect(internal.json).toEqual({
      ok: false,
      error: { code: 'internal', message: 'unexpected boom' },
    })
    expect(lines.join('\n')).toContain('internal server request failed')
  })

  it('returns 404 for unknown paths', async () => {
    const { base } = await startServer()
    const res = await call(base, '/nope', {
      headers: { authorization: `Bearer ${SECRET}` },
    })
    expect(res.status).toBe(404)
    expect(res.json).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })
})

describe('internal server /internal/send Phase 3/4 kinds', () => {
  const auth = { authorization: `Bearer ${SECRET}` }

  it('parses and forwards media, template and interactive requests with keys', async () => {
    const { base, manager } = await startServer()
    const contextKey = {
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'IN-1',
      fromMe: false,
    }
    const template = {
      id: 'tpl-1',
      user_id: 'user-1',
      name: 'promo',
      category: 'Marketing',
      language: 'en_US',
      body_text: 'Hi',
      created_at: '2027-01-01T00:00:00Z',
    }

    const media = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: {
        accountId: 'acc-1',
        kind: 'media',
        to: '15551230000',
        mediaKind: 'image',
        link: '/api/media/chat-media/account-acc-1/inbound/x.jpg',
        caption: 'Look',
        filename: 'x.jpg',
        contextMessageId: 'IN-1',
        contextKey,
      },
    })
    expect(media.status).toBe(200)
    expect(manager.send).toHaveBeenNthCalledWith(1, 'acc-1', {
      accountId: 'acc-1',
      kind: 'media',
      to: '15551230000',
      mediaKind: 'image',
      link: '/api/media/chat-media/account-acc-1/inbound/x.jpg',
      caption: 'Look',
      filename: 'x.jpg',
      contextMessageId: 'IN-1',
      contextKey,
    })

    const tpl = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: {
        accountId: 'acc-1',
        kind: 'template',
        to: '15551230000',
        templateName: 'promo',
        language: 'en_US',
        template,
        params: ['Ada', 5],
        messageParams: { headerText: 'Hello' },
        contextKey,
      },
    })
    expect(tpl.status).toBe(200)
    expect(manager.send).toHaveBeenNthCalledWith(2, 'acc-1', {
      accountId: 'acc-1',
      kind: 'template',
      to: '15551230000',
      templateName: 'promo',
      template,
      language: 'en_US',
      params: ['Ada'],
      messageParams: { headerText: 'Hello' },
      contextKey,
    })

    const interactive = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: {
        accountId: 'acc-1',
        kind: 'interactive',
        to: '15551230000',
        payload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [{ id: 'a', title: 'A' }],
        },
      },
    })
    expect(interactive.status).toBe(200)
    expect(manager.send).toHaveBeenNthCalledWith(3, 'acc-1', {
      accountId: 'acc-1',
      kind: 'interactive',
      to: '15551230000',
      payload: {
        kind: 'buttons',
        body: 'Pick one',
        buttons: [{ id: 'a', title: 'A' }],
      },
    })

    const reaction = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: {
        accountId: 'acc-1',
        kind: 'reaction',
        to: '15551230000',
        targetMessageId: 'IN-1',
        emoji: '👍',
        targetKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-1', fromMe: false },
      },
    })
    expect(reaction.status).toBe(200)
    expect(manager.send).toHaveBeenNthCalledWith(4, 'acc-1', {
      accountId: 'acc-1',
      kind: 'reaction',
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
      targetKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-1', fromMe: false },
    })
  })

  it('validates the new request kinds', async () => {
    const { base, manager } = await startServer()
    const cases: Array<{ body: unknown; message: string }> = [
      {
        body: { accountId: 'acc-1', kind: 'media', to: '1555', mediaKind: 'sticker', link: 'x' },
        message: 'to, mediaKind and link are required for media sends',
      },
      {
        body: { accountId: 'acc-1', kind: 'media', to: '1555', mediaKind: 'image' },
        message: 'to, mediaKind and link are required for media sends',
      },
      {
        body: { accountId: 'acc-1', kind: 'template', to: '1555' },
        message: 'to and templateName are required for template sends',
      },
      {
        body: { accountId: 'acc-1', kind: 'template', to: '1555', templateName: 'x', template: { id: 'bad' } },
        message: 'template snapshot is malformed',
      },
      {
        body: { accountId: 'acc-1', kind: 'interactive', payload: { kind: 'buttons', body: 'x', buttons: [] } },
        message: 'to is required for interactive sends',
      },
      {
        body: {
          accountId: 'acc-1',
          kind: 'interactive',
          to: '1555',
          payload: { kind: 'buttons', body: '', buttons: [] },
        },
        message: 'Interactive message body text is required.',
      },
      {
        body: { accountId: 'acc-1', kind: 'text', to: '1555', text: 'hi', contextKey: { id: 'x' } },
        message: 'contextKey is malformed',
      },
      {
        body: {
          accountId: 'acc-1',
          kind: 'reaction',
          to: '1555',
          targetMessageId: 'IN-1',
          emoji: '👍',
          targetKey: { remoteJid: '', id: 'x', fromMe: false },
        },
        message: 'targetKey is malformed',
      },
    ]
    for (const testCase of cases) {
      const res = await call(base, '/internal/send', {
        method: 'POST',
        headers: auth,
        body: testCase.body,
      })
      expect(res.status, testCase.message).toBe(400)
      expect(res.json).toEqual({
        ok: false,
        error: { code: 'bad_request', message: testCase.message },
      })
    }
    expect(manager.send).not.toHaveBeenCalled()
  })

  it('includes structured reason fields for localized validation errors', async () => {
    const { base, manager } = await startServer()
    manager.send.mockRejectedValueOnce(
      new WorkerError('bad_request', 'Header text variable {{1}} requires a value — pass headerText.', 400, {
        reason: 'headerTextValueRequired',
        reasonValues: { var: '{{1}}' },
      })
    )
    const res = await call(base, '/internal/send', {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}` },
      body: { accountId: 'acc-1', kind: 'text', to: '1555', text: 'hi' },
    })
    expect(res.status).toBe(400)
    expect(res.json).toEqual({
      ok: false,
      error: {
        code: 'bad_request',
        message: 'Header text variable {{1}} requires a value — pass headerText.',
        reason: 'headerTextValueRequired',
        reasonValues: { var: '{{1}}' },
      },
    })
  })

  it('includes mapped failure metadata in error responses', async () => {
    const { base, manager } = await startServer()
    manager.send.mockRejectedValueOnce(
      new WorkerError('send_failed', 'rate-overlimit', 502, {
        failure: {
          code: 429,
          title: 'Rate limited by WhatsApp',
          details: 'Slow down.',
        },
        action: 'retry',
        retryable: true,
      })
    )
    const res = await call(base, '/internal/send', {
      method: 'POST',
      headers: auth,
      body: { accountId: 'acc-1', kind: 'text', to: '1555', text: 'hi' },
    })
    expect(res.status).toBe(502)
    expect(res.json).toEqual({
      ok: false,
      error: {
        code: 'send_failed',
        message: 'rate-overlimit',
        failure: {
          code: 429,
          title: 'Rate limited by WhatsApp',
          details: 'Slow down.',
        },
        action: 'retry',
        retryable: true,
      },
    })
  })
})
