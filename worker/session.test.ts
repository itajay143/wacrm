import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  UserFacingSocketConfig,
  WAMessage,
  WASocket,
} from 'baileys'
import { BaileysSession, resolveRecipientJid } from './session'
import type { WorkerAuthStore } from './auth-store'
import { createLogger } from './logger'
import type { CachedProtocolMessage, WorkerMessageCache } from './message-cache'

type Handler = (payload: unknown) => void

class FakeEv {
  handlers = new Map<string, Handler[]>()
  on(event: string, handler: Handler) {
    const list = this.handlers.get(event) ?? []
    list.push(handler)
    this.handlers.set(event, list)
  }
  emit(event: string, payload: unknown) {
    for (const handler of this.handlers.get(event) ?? []) handler(payload)
  }
}

class FakeSocket {
  ev = new FakeEv()
  user: Record<string, unknown> | undefined
  status = 'idle'
  authState = { creds: { platform: 'android' }, keys: {} }
  connect = vi.fn(async () => {
    this.status = 'open'
  })
  disconnect = vi.fn(async () => {})
  end = vi.fn(async () => {
    this.status = 'destroyed'
  })
  logout = vi.fn(async () => {})
  sendMessage = vi.fn<(jid: string, content: unknown) => Promise<unknown>>(
    async () => ({
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
      messageTimestamp: 1_700_000_200,
    })
  )
  sendPresenceUpdate = vi.fn(async () => {})
  readMessages = vi.fn(async () => {})
  updateMediaMessage = vi.fn(async (msg: unknown) => msg)
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function setup(overrides: Partial<ConstructorParameters<typeof BaileysSession>[0]> = {}) {
  let nowMs = 1_700_000_000_000
  const sock = new FakeSocket()
  const createdConfigs: UserFacingSocketConfig[] = []
  const makeSocket = vi.fn((config: UserFacingSocketConfig) => {
    createdConfigs.push(config)
    return sock as unknown as WASocket
  })
  const lines: string[] = []
  const logger = createLogger('test', { sink: (l) => lines.push(l), level: 'debug' })
  const saveCreds = vi.fn(async () => {})
  const closeAuth = vi.fn(async () => {})
  const clearAuth = vi.fn(async () => {})
  const authStore: WorkerAuthStore = {
    backend: 'supabase-encrypted',
    open: vi.fn(async () => ({
      state: { creds: { platform: 'android' }, keys: {} } as never,
      saveCreds,
      close: closeAuth,
    })),
    has: vi.fn(async () => true),
    clear: clearAuth,
    close: vi.fn(async () => {}),
  }
  const publishEvents = vi.fn<(events: unknown[]) => void>()
  const persist = vi.fn<(patch: Record<string, unknown>) => Promise<void>>(async () => {})
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let nextTimer = 1
  const session = new BaileysSession({
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    workerId: 'worker-1',
    authStore,
    logger,
    publishEvents,
    persistSession: persist,
    lookupMessageKey: vi.fn(async () => ({
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'IN-1',
      fromMe: false,
    })),
    makeSocket,
    now: () => nowMs,
    random: () => 1,
    qrTtlMs: 60_000,
    maxReconnectAttempts: 2,
    reconnectBaseDelayMs: 1000,
    reconnectMaxDelayMs: 10_000,
    setTimer: (fn, ms) => {
      const id = nextTimer++
      timers.set(id, { fn, ms })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: (id) => {
      timers.delete(id as unknown as number)
    },
    ...overrides,
  })
  return {
    session,
    sock,
    makeSocket,
    createdConfigs,
    authStore,
    publishEvents,
    persist,
    timers,
    lines,
    saveCreds,
    closeAuth,
    clearAuth,
    advanceNow: (ms: number) => {
      nowMs += ms
    },
    runTimers: async () => {
      const entries = [...timers.entries()]
      timers.clear()
      for (const [, entry] of entries) entry.fn()
      await flush()
    },
  }
}

describe('resolveRecipientJid', () => {
  it('normalizes phone numbers and JIDs', () => {
    expect(resolveRecipientJid('+1 555 123 0000')).toBe('15551230000@s.whatsapp.net')
    expect(resolveRecipientJid('15551230000:12@s.whatsapp.net')).toBe('15551230000@s.whatsapp.net')
    expect(resolveRecipientJid('15551230000@c.us')).toBe('15551230000@s.whatsapp.net')
    expect(resolveRecipientJid('15551230000@hosted')).toBe('15551230000@hosted')
    expect(resolveRecipientJid('998877665544@lid')).toBe('998877665544@lid')
    expect(resolveRecipientJid('998877665544:2@hosted.lid')).toBe('998877665544@hosted.lid')
  })

  it('rejects empty, malformed or unsupported targets', () => {
    expect(() => resolveRecipientJid('')).toThrow(/required/)
    expect(() => resolveRecipientJid('abc')).toThrow(/invalid/)
    expect(() => resolveRecipientJid('123@g.us')).toThrow(/Unsupported/)
    expect(() => resolveRecipientJid('US.13491208655302741918')).toThrow(/invalid/)
    expect(() => resolveRecipientJid('abc12345678')).toThrow(/invalid/)
    expect(resolveRecipientJid('+1 (555) 123-0000')).toBe('15551230000@s.whatsapp.net')
  })
})

describe('BaileysSession lifecycle', () => {
  let ctx: ReturnType<typeof setup>

  beforeEach(() => {
    ctx = setup()
  })

  it('starts with explicit-control socket options and persists connecting', async () => {
    await ctx.session.start()
    expect(ctx.createdConfigs).toHaveLength(1)
    expect(ctx.createdConfigs[0]).toMatchObject({
      autoConnect: false,
      reconnect: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      printQRInTerminal: false,
    })
    expect(ctx.createdConfigs[0].shouldSyncHistoryMessage?.({} as never)).toBe(false)
    expect(ctx.sock.connect).toHaveBeenCalledTimes(1)
    expect(ctx.session.getStatus()).toBe('connecting')
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'connecting' })
    )
  })

  it('returns from start before sock.connect resolves (pairing waits for QR scan)', async () => {
    let resolveConnect!: () => void
    ctx.sock.connect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve
        })
    )
    const snapshot = await ctx.session.start()
    expect(snapshot.status).toBe('connecting')
    expect(ctx.sock.connect).toHaveBeenCalledTimes(1)
    expect(ctx.session.getStatus()).toBe('connecting')
    resolveConnect()
  })

  it('notifies onTerminal for server-side terminal closes but not manual disconnect', async () => {
    const onTerminal = vi.fn()
    const terminalCtx = setup({ onTerminal })
    await terminalCtx.session.start()
    terminalCtx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    })
    await flush()
    expect(onTerminal).toHaveBeenCalledTimes(1)

    onTerminal.mockClear()
    const manualCtx = setup({ onTerminal })
    await manualCtx.session.start()
    await manualCtx.session.disconnect()
    await flush()
    expect(onTerminal).not.toHaveBeenCalled()
  })

  it('stores the QR in memory only, never in the persisted patch or logs', async () => {
    await ctx.session.start()
    ctx.persist.mockClear()
    ctx.sock.ev.emit('connection.update', { qr: '2@SECRET_QR_PAYLOAD,xyz' })
    await flush()

    expect(ctx.session.getStatus()).toBe('pairing')
    const snapshot = ctx.session.snapshot()
    expect(snapshot.qr).toEqual({
      value: '2@SECRET_QR_PAYLOAD,xyz',
      expiresAt: new Date(1_700_000_060_000).toISOString(),
    })
    for (const call of ctx.persist.mock.calls) {
      const patch = call[0]
      expect(Object.keys(patch)).not.toContain('qr')
      expect(JSON.stringify(patch)).not.toContain('SECRET_QR_PAYLOAD')
    }
    expect(ctx.lines.join('\n')).not.toContain('SECRET_QR_PAYLOAD')
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pairing', last_error: null })
    )
  })

  it('clears the QR and records identity on open, and saves creds', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { qr: '2@qr' })
    await flush()
    ctx.sock.user = {
      id: '15551230000:12@s.whatsapp.net',
      lid: '998877665544@lid',
      name: 'Shop',
    }
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()

    expect(ctx.session.getStatus()).toBe('connected')
    const snapshot = ctx.session.snapshot()
    expect(snapshot).toMatchObject({
      status: 'connected',
      qr: null,
      meJid: '15551230000:12@s.whatsapp.net',
      meLid: '998877665544@lid',
      phoneE164: '+15551230000',
      pushName: 'Shop',
      lastConnectedAt: new Date(1_700_000_000_000).toISOString(),
      reconnectAttempts: 0,
    })
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'connected',
        me_jid: '15551230000:12@s.whatsapp.net',
        phone_e164: '+15551230000',
        push_name: 'Shop',
      })
    )

    ctx.sock.ev.emit('creds.update', {})
    await flush()
    expect(ctx.saveCreds).toHaveBeenCalledTimes(1)
  })

  it('publishes normalized inbound text and ignores out-of-scope messages', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    ctx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'IN-7' },
          messageTimestamp: 1_700_000_050,
          pushName: 'Customer',
          message: { conversation: 'Hi there' },
        },
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: true, id: 'ECHO' },
          message: { conversation: 'echo' },
        },
      ],
    })
    await flush()
    expect(ctx.publishEvents).toHaveBeenCalledTimes(1)
    const events = ctx.publishEvents.mock.calls[0][0]
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: 'message',
      accountId: 'acc-1',
      providerMessageId: 'IN-7',
      contentText: 'Hi there',
    })
    // Message bodies never appear in logs.
    expect(ctx.lines.join('\n')).not.toContain('Hi there')
  })

  it('handles 401 loggedOut as terminal, clears auth state and clears identity', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    ctx.persist.mockClear()

    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    })
    await flush()

    expect(ctx.session.getStatus()).toBe('logged_out')
    expect(ctx.clearAuth).toHaveBeenCalledWith('acc-1')
    expect(ctx.sock.end).toHaveBeenCalled()
    expect(ctx.timers.size).toBe(0)
    const snapshot = ctx.session.snapshot()
    expect(snapshot).toMatchObject({
      status: 'logged_out',
      meJid: null,
      phoneE164: null,
      lastDisconnectCode: 401,
    })
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'logged_out', last_disconnect_code: 401 })
    )
  })

  it.each([
    [403, 'banned'],
    [411, 'error'],
    [440, 'conflict'],
  ])('treats close code %s as terminal (%s) without reconnecting', async (code, expected) => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: code } } },
    })
    await flush()
    expect(ctx.session.getStatus()).toBe(expected)
    expect(ctx.timers.size).toBe(0)
    expect(ctx.clearAuth).not.toHaveBeenCalled()
    expect(ctx.session.snapshot().lastDisconnectCode).toBe(code)
  })

  it('restarts once after 515 restartRequired', async () => {
    await ctx.session.start()
    ctx.sock.connect.mockClear()
    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    })
    await flush()
    expect(ctx.session.getStatus()).toBe('reconnecting')
    expect(ctx.timers.size).toBe(1)
    const [timer] = [...ctx.timers.values()]
    expect(timer.ms).toBe(1000)
    await ctx.runTimers()
    expect(ctx.sock.connect).toHaveBeenCalledTimes(1)
  })

  it('reconnects transient disconnects with backoff and caps attempts', async () => {
    await ctx.session.start()
    ctx.sock.connect.mockClear()

    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 408 }, message: 'timeout' } },
    })
    await flush()
    expect(ctx.session.getStatus()).toBe('reconnecting')
    expect(ctx.session.snapshot().reconnectAttempts).toBe(1)
    expect([...ctx.timers.values()][0].ms).toBe(1000)
    await ctx.runTimers()
    expect(ctx.sock.connect).toHaveBeenCalledTimes(1)

    // Second failure: attempt 2 → backoff 2000ms
    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 503 } } },
    })
    await flush()
    expect(ctx.session.snapshot().reconnectAttempts).toBe(2)
    expect([...ctx.timers.values()][0].ms).toBe(2000)
    await ctx.runTimers()
    expect(ctx.sock.connect).toHaveBeenCalledTimes(2)

    // Third failure exceeds maxReconnectAttempts (2) → terminal error
    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 500 } } },
    })
    await flush()
    expect(ctx.session.getStatus()).toBe('error')
    expect(ctx.timers.size).toBe(0)
    expect(ctx.session.snapshot().lastError).toContain('Reconnect attempts exhausted')
  })

  it('treats passkeyRequired as a terminal error with guidance', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { passkeyRequired: true })
    await flush()
    expect(ctx.session.getStatus()).toBe('error')
    expect(ctx.session.snapshot().lastError).toContain('passkey')
  })

  it('records reachout time lock diagnostics in device_info', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', {
      reachoutTimeLock: {
        isActive: true,
        timeEnforcementEnds: new Date(1_700_100_000_000),
        enforcementType: 'DEFAULT',
      },
    })
    await flush()
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        device_info: expect.objectContaining({
          reachout_time_lock: expect.objectContaining({ active: true }),
        }),
      })
    )
  })

  it('manual disconnect keeps credentials and ignores the close event', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    ctx.persist.mockClear()

    await ctx.session.disconnect()
    expect(ctx.session.getStatus()).toBe('disconnected')
    expect(ctx.clearAuth).not.toHaveBeenCalled()
    expect(ctx.sock.end).toHaveBeenCalled()
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'disconnected', last_error: null })
    )
    ctx.persist.mockClear()
    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    })
    await flush()
    expect(ctx.session.getStatus()).toBe('disconnected')
    expect(ctx.timers.size).toBe(0)
  })

  it('logout calls sock.logout, clears auth state and identity', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    ctx.sock.user = { id: '15551230000:12@s.whatsapp.net', name: 'Shop' }
    await ctx.session.logout()
    expect(ctx.sock.logout).toHaveBeenCalledTimes(1)
    expect(ctx.clearAuth).toHaveBeenCalledWith('acc-1')
    expect(ctx.session.getStatus()).toBe('logged_out')
    expect(ctx.session.snapshot()).toMatchObject({
      status: 'logged_out',
      meJid: null,
      phoneE164: null,
      pushName: null,
    })
  })

  it('restart ends the socket and opens a fresh one with the same credentials', async () => {
    await ctx.session.start()
    await ctx.session.restart()
    expect(ctx.makeSocket).toHaveBeenCalledTimes(2)
    expect(ctx.sock.end).toHaveBeenCalledTimes(1)
    expect(ctx.clearAuth).not.toHaveBeenCalled()
    expect(ctx.session.getStatus()).toBe('connecting')
  })

  it('records an error status when restart cannot reopen the auth state', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    vi.mocked(ctx.authStore.open).mockRejectedValueOnce(
      new Error('auth store offline')
    )
    ctx.persist.mockClear()
    await expect(ctx.session.restart()).rejects.toMatchObject({
      code: 'internal',
      message: 'auth store offline',
    })
    expect(ctx.session.getStatus()).toBe('error')
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', last_error: 'auth store offline' })
    )
  })

  it('ignores events from a socket replaced by restart', async () => {
    const first = new FakeSocket()
    const second = new FakeSocket()
    const sockets = [first, second]
    let index = 0
    const staleCtx = setup({
      makeSocket: vi.fn(() => sockets[index++] as unknown as WASocket),
    })
    await staleCtx.session.start()
    first.ev.emit('connection.update', { connection: 'open' })
    await flush()
    expect(staleCtx.session.getStatus()).toBe('connected')

    await staleCtx.session.restart()
    expect(staleCtx.session.getStatus()).toBe('connecting')
    staleCtx.persist.mockClear()

    first.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 503 }, message: 'old closed' } },
    })
    first.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false, id: 'OLD-1' },
          message: { conversation: 'old' },
          messageTimestamp: 1_700_000_100,
        },
      ],
    })
    await flush()
    expect(staleCtx.session.getStatus()).toBe('connecting')
    expect(staleCtx.persist).not.toHaveBeenCalled()
    expect(staleCtx.publishEvents).not.toHaveBeenCalled()
  })

  it('caches sent and received messages for Baileys getMessage lookups', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>
    expect(await getMessage({ id: 'missing' })).toBeUndefined()

    ctx.sock.sendMessage.mockResolvedValueOnce({
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-CACHE', fromMe: true },
      message: { conversation: 'hi' },
      messageTimestamp: 1_700_000_200,
    })
    await ctx.session.sendText({ to: '15551230000', text: 'hi' })
    expect(await getMessage({ id: 'OUT-CACHE' })).toEqual({
      conversation: 'hi',
    })

    ctx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false, id: 'IN-CACHE' },
          message: { conversation: 'yo' },
          messageTimestamp: 1_700_000_201,
        },
      ],
    })
    await flush()
    expect(await getMessage({ id: 'IN-CACHE' })).toEqual({
      conversation: 'yo',
    })

    await ctx.session.logout()
    expect(await getMessage({ id: 'OUT-CACHE' })).toBeUndefined()
  })

  it('stop closes the socket and auth state without changing persisted status', async () => {
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    ctx.persist.mockClear()
    await ctx.session.stop()
    expect(ctx.sock.end).toHaveBeenCalled()
    expect(ctx.closeAuth).toHaveBeenCalled()
    expect(ctx.persist).not.toHaveBeenCalled()
  })
})

describe('BaileysSession sending', () => {
  let ctx: ReturnType<typeof setup>

  beforeEach(async () => {
    ctx = setup()
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
  })

  it('rejects sends when not connected', async () => {
    const offline = setup()
    await expect(
      offline.session.sendText({ to: '15551230000', text: 'hi' })
    ).rejects.toMatchObject({ code: 'not_connected' })
  })

  it('sends text and returns the Baileys key', async () => {
    const result = await ctx.session.sendText({ to: '+15551230000', text: 'hello' })
    expect(ctx.sock.sendMessage).toHaveBeenCalledWith('15551230000@s.whatsapp.net', {
      text: 'hello',
    })
    expect(result).toEqual({
      providerMessageId: 'OUT-1',
      key: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'OUT-1',
        fromMe: true,
      },
      timestamp: 1_700_000_200,
    })
  })

  it('fails clearly when WhatsApp returns no key', async () => {
    ctx.sock.sendMessage.mockResolvedValueOnce(undefined)
    await expect(
      ctx.session.sendText({ to: '15551230000', text: 'hello' })
    ).rejects.toMatchObject({ code: 'send_failed' })
  })

  it('maps sendMessage errors to send_failed', async () => {
    ctx.sock.sendMessage.mockRejectedValueOnce(new Error('not on WhatsApp'))
    await expect(
      ctx.session.sendText({ to: '15551230000', text: 'hello' })
    ).rejects.toMatchObject({ code: 'send_failed', message: 'not on WhatsApp' })
  })

  it('sends reactions using the stored message key', async () => {
    const result = await ctx.session.sendReaction({
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
    })
    expect(ctx.sock.sendMessage).toHaveBeenCalledWith('15551230000@s.whatsapp.net', {
      react: {
        text: '👍',
        key: {
          remoteJid: '15551230000@s.whatsapp.net',
          id: 'IN-1',
          fromMe: false,
          participant: undefined,
        },
      },
    })
    expect(result.providerMessageId).toBe('OUT-1')
  })

  it('sends typing presence', async () => {
    await ctx.session.sendTyping({ to: '15551230000' })
    expect(ctx.sock.sendPresenceUpdate).toHaveBeenCalledWith(
      'composing',
      '15551230000@s.whatsapp.net'
    )
    expect(ctx.sock.readMessages).not.toHaveBeenCalled()
  })

  it('marks the inbound message read when typing includes its message id', async () => {
    await ctx.session.sendTyping({ to: '15551230000', messageId: 'IN-1' })
    expect(ctx.sock.readMessages).toHaveBeenCalledWith([
      {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'IN-1',
        fromMe: false,
      },
    ])
    expect(ctx.sock.sendPresenceUpdate).toHaveBeenCalledWith(
      'composing',
      '15551230000@s.whatsapp.net'
    )
  })
})

describe('BaileysSession inbound Phase 3/4 events', () => {
  let ctx: ReturnType<typeof setup>

  beforeEach(async () => {
    ctx = setup()
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
  })

  it('persists inbound media through chat-media and passes the resolution to the normalizer', async () => {
    const uploads: Array<{ bucket: string; path: string; contentType: string }> = []
    const downloadContexts: Array<Record<string, unknown>> = []
    const mediaCtx = setup({
      inboundMediaStorage: {
        from(bucket: string) {
          return {
            upload: async (path, _body, options) => {
              uploads.push({ bucket, path, contentType: options.contentType })
              return { error: null }
            },
          }
        },
      },
      downloadInboundMedia: async (msg, context) => {
        downloadContexts.push(context as unknown as Record<string, unknown>)
        await context.reuploadRequest(msg)
        return Buffer.from('image-bytes')
      },
    })
    await mediaCtx.session.start()
    mediaCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()

    mediaCtx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'IMG-1' },
          messageTimestamp: 1_700_000_050,
          message: {
            imageMessage: {
              mimetype: 'image/jpeg',
              caption: 'Look',
              fileLength: 11,
            },
          },
        },
      ],
    })
    await flush()

    expect(uploads).toEqual([
      {
        bucket: 'chat-media',
        path: 'account-acc-1/inbound/IMG-1-image-1700000050.jpg',
        contentType: 'image/jpeg',
      },
    ])
    expect(downloadContexts).toHaveLength(1)
    expect(typeof downloadContexts[0].reuploadRequest).toBe('function')
    expect(mediaCtx.sock.updateMediaMessage).toHaveBeenCalledTimes(1)
    expect(mediaCtx.publishEvents).toHaveBeenCalledTimes(1)
    const events = mediaCtx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      kind: 'message',
      contentType: 'image',
      rawType: 'image',
      contentText: 'Look',
      mediaUrl: '/api/media/chat-media/account-acc-1/inbound/IMG-1-image-1700000050.jpg',
      mediaType: 'image/jpeg',
      errorCode: null,
    })
  })

  it('processes offline append batches (messages sent while the worker was down)', async () => {
    const uploads: string[] = []
    const mediaCtx = setup({
      inboundMediaStorage: {
        from() {
          return {
            upload: async (path: string) => {
              uploads.push(path)
              return { error: null }
            },
          }
        },
      },
      downloadInboundMedia: async () => Buffer.from('x'),
    })
    await mediaCtx.session.start()
    mediaCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    mediaCtx.sock.ev.emit('messages.upsert', {
      type: 'append',
      messages: [
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'OLD-1' },
          message: { imageMessage: { mimetype: 'image/jpeg' } },
        },
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'OLD-2' },
          message: { conversation: 'sent while offline' },
          messageTimestamp: 1_700_000_100,
        },
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: true, id: 'OLD-OWN' },
          message: { conversation: 'own echo' },
        },
      ],
    })
    await flush()
    expect(uploads).toEqual(['account-acc-1/inbound/OLD-1-image-1700000000.jpg'])
    expect(mediaCtx.publishEvents).toHaveBeenCalledTimes(1)
    const events = mediaCtx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      providerMessageId: 'OLD-1',
      contentType: 'image',
      mediaUrl: '/api/media/chat-media/account-acc-1/inbound/OLD-1-image-1700000000.jpg',
    })
    expect(events[1]).toMatchObject({
      providerMessageId: 'OLD-2',
      contentType: 'text',
      contentText: 'sent while offline',
    })
  })

  it('queues reactions behind in-flight message batches', async () => {
    let releaseDownload!: (value: Buffer) => void
    const download = vi.fn(
      () =>
        new Promise<Buffer>((resolve) => {
          releaseDownload = resolve
        })
    )
    const orderCtx = setup({
      inboundMediaStorage: {
        from() {
          return {
            upload: async () => ({ error: null }),
          }
        },
      },
      downloadInboundMedia: download,
    })
    await orderCtx.session.start()
    orderCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    orderCtx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'IMG-SLOW' },
          messageTimestamp: 1_700_000_100,
          message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 3 } },
        },
      ],
    })
    orderCtx.sock.ev.emit('messages.reaction', [
      {
        key: { remoteJid: '15559990000@s.whatsapp.net', id: 'IMG-SLOW', fromMe: false },
        reaction: {
          key: { remoteJid: '15559990000@s.whatsapp.net', id: 'REACT-2', fromMe: false },
          text: '👍',
        },
      },
    ])
    await flush()
    expect(orderCtx.publishEvents).not.toHaveBeenCalled()
    releaseDownload(Buffer.from('img'))
    for (let i = 0; i < 40; i++) await Promise.resolve()
    const kinds = orderCtx.publishEvents.mock.calls.map(
      (call) => (call[0] as Array<Record<string, unknown>>)[0].kind
    )
    expect(kinds).toEqual(['message', 'reaction'])
  })

  it('forwards normalized lid-mapping.update events to the manager hook', async () => {
    const onLidMapping = vi.fn(async () => {})
    const mapCtx = setup({ onLidMapping })
    await mapCtx.session.start()
    mapCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    mapCtx.sock.ev.emit('lid-mapping.update', {
      lid: '998877665544:3@lid',
      pn: '15551230000:1@s.whatsapp.net',
    })
    await flush()
    expect(onLidMapping).toHaveBeenCalledWith({
      lid: '998877665544@lid',
      pn: '15551230000@s.whatsapp.net',
    })
    mapCtx.sock.ev.emit('lid-mapping.update', {
      lid: '998877665544@lid',
      pn: '998877665544@lid',
    })
    await flush()
    expect(onLidMapping).toHaveBeenCalledTimes(1)
  })

  it('publishes reactions and status updates from their Baileys events', async () => {
    ctx.sock.ev.emit('messages.reaction', [
      {
        key: { remoteJid: '15559990000@s.whatsapp.net', id: 'IN-1', fromMe: false },
        reaction: {
          key: { remoteJid: '15559990000@s.whatsapp.net', id: 'REACT-1', fromMe: false },
          text: '👍',
        },
      },
    ])
    await flush()
    expect(ctx.publishEvents).toHaveBeenCalledTimes(1)
    const reaction = (ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>)[0]
    expect(reaction).toMatchObject({
      kind: 'reaction',
      accountId: 'acc-1',
      targetProviderMessageId: 'IN-1',
      emoji: '👍',
    })

    ctx.publishEvents.mockClear()
    ctx.sock.ev.emit('messages.update', [
      {
        key: { remoteJid: '15559990000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
        update: { status: 0, messageStubParameters: ['463', 'timelock'] },
      },
    ])
    await flush()
    expect(ctx.publishEvents).toHaveBeenCalledTimes(1)
    const failed = (ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>)[0]
    expect(failed).toMatchObject({
      kind: 'status',
      accountId: 'acc-1',
      providerMessageId: 'OUT-1',
      status: 'failed',
      failure: { code: 463 },
    })

    ctx.publishEvents.mockClear()
    ctx.sock.ev.emit('message-receipt.update', [
      {
        key: { remoteJid: '15559990000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
        receipt: { readTimestamp: 1_700_000_300 },
      },
    ])
    await flush()
    expect(ctx.publishEvents).toHaveBeenCalledTimes(1)
    const read = (ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>)[0]
    expect(read).toMatchObject({
      kind: 'status',
      accountId: 'acc-1',
      providerMessageId: 'OUT-1',
      status: 'read',
    })
  })

  it('resolves numeric replies against the quoted interactive payload', async () => {
    const quoteCtx = setup({
      lookupQuotedInteractivePayload: vi.fn(async () => ({
        kind: 'buttons' as const,
        body: 'Pick one',
        buttons: [
          { id: 'home', title: 'Home' },
          { id: 'work', title: 'Work' },
        ],
      })),
    })
    await quoteCtx.session.start()
    quoteCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    quoteCtx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'REPLY-1' },
          messageTimestamp: 1_700_000_060,
          message: {
            extendedTextMessage: {
              text: '2',
              contextInfo: { stanzaId: 'FALLBACK-1' },
            },
          },
        },
      ],
    })
    await flush()
    expect(quoteCtx.publishEvents).toHaveBeenCalledTimes(1)
    const events = quoteCtx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      kind: 'message',
      contentType: 'interactive',
      rawType: 'interactive',
      contentText: 'Work',
      interactiveReplyId: 'work',
      replyToProviderMessageId: 'FALLBACK-1',
    })
  })
})

describe('BaileysSession outbound Phase 3/4 sends', () => {
  let ctx: ReturnType<typeof setup>

  beforeEach(async () => {
    ctx = setup({
      loadOutboundMedia: vi.fn(async ({ kind }) => ({
        buffer: Buffer.from(`${kind}-bytes`),
        mimetype:
          kind === 'image'
            ? 'image/jpeg'
            : kind === 'video'
              ? 'video/mp4'
              : kind === 'audio'
                ? 'audio/ogg'
                : 'application/pdf',
        fileName: kind === 'document' ? 'stored.pdf' : null,
        source: 'storage' as const,
      })),
    })
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
  })

  it('attaches quote contextInfo for text replies', async () => {
    await ctx.session.sendText({
      to: '15551230000',
      text: 'reply',
      contextKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'IN-1',
        fromMe: false,
      },
    })
    expect(ctx.sock.sendMessage).toHaveBeenCalledWith('15551230000@s.whatsapp.net', {
      text: 'reply',
      contextInfo: {
        stanzaId: 'IN-1',
        participant: '15551230000@s.whatsapp.net',
      },
    })
  })

  it('quotes our own message using the session identity as participant', async () => {
    ctx.sock.user = { id: '15550001111:12@s.whatsapp.net', name: 'Shop' }
    await ctx.session.restart()
    await flush()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    await ctx.session.sendText({
      to: '15551230000',
      text: 'follow up',
      contextKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'OUT-9',
        fromMe: true,
      },
    })
    expect(ctx.sock.sendMessage).toHaveBeenLastCalledWith('15551230000@s.whatsapp.net', {
      text: 'follow up',
      contextInfo: {
        stanzaId: 'OUT-9',
        participant: '15550001111@s.whatsapp.net',
      },
    })
  })

  it('sends media with captions, filenames and quote context', async () => {
    await ctx.session.sendMedia({
      to: '15551230000',
      kind: 'document',
      link: '/api/media/chat-media/account-acc-1/inbound/doc.pdf',
      caption: 'Invoice',
      filename: 'invoice.pdf',
      contextKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'IN-2',
        fromMe: false,
      },
    })
    const content = ctx.sock.sendMessage.mock.calls[0][1] as Record<string, unknown>
    expect(Buffer.isBuffer(content.document)).toBe(true)
    expect(Buffer.from(content.document as Buffer).toString()).toBe('document-bytes')
    expect(content).toMatchObject({
      mimetype: 'application/pdf',
      fileName: 'invoice.pdf',
      caption: 'Invoice',
      contextInfo: {
        stanzaId: 'IN-2',
        participant: '15551230000@s.whatsapp.net',
      },
    })
  })

  it('sends ogg audio as a voice note and images with captions', async () => {
    await ctx.session.sendMedia({
      to: '15551230000',
      kind: 'audio',
      link: '/api/media/chat-media/account-acc-1/inbound/voice.ogg',
    })
    const audio = ctx.sock.sendMessage.mock.calls[0][1] as Record<string, unknown>
    expect(audio).toMatchObject({ ptt: true, mimetype: 'audio/ogg' })

    await ctx.session.sendMedia({
      to: '15551230000',
      kind: 'image',
      link: '/api/media/chat-media/account-acc-1/inbound/pic.jpg',
      caption: 'Pic',
    })
    const image = ctx.sock.sendMessage.mock.calls[1][1] as Record<string, unknown>
    expect(image).toMatchObject({ mimetype: 'image/jpeg', caption: 'Pic' })
  })

  it('renders templates into native buttons or media/text parts and returns the first key', async () => {
    ctx.sock.sendMessage
      .mockResolvedValueOnce({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'TPL-1', fromMe: true },
        messageTimestamp: 1_700_000_200,
      })
      .mockResolvedValueOnce({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'TPL-2', fromMe: true },
        messageTimestamp: 1_700_000_201,
      })
    const result = await ctx.session.sendTemplate({
      to: '15551230000',
      templateName: 'pick',
      language: 'en',
      template: {
        id: 'tpl-1',
        user_id: 'user-1',
        name: 'pick',
        category: 'Utility',
        language: 'en',
        body_text: 'Pick one',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Home' },
          { type: 'QUICK_REPLY', text: 'Work' },
        ],
        created_at: '2027-01-01T00:00:00Z',
      },
    })
    expect(result.providerMessageId).toBe('TPL-1')
    const content = ctx.sock.sendMessage.mock.calls[0][1] as Record<string, unknown>
    expect(content.replyButtons).toMatchObject({
      body: 'Pick one',
      buttons: [
        { id: 'quick_reply_1', text: 'Home' },
        { id: 'quick_reply_2', text: 'Work' },
      ],
    })

    const mediaResult = await ctx.session.sendTemplate({
      to: '15551230000',
      templateName: 'promo',
      template: {
        id: 'tpl-2',
        user_id: 'user-1',
        name: 'promo',
        category: 'Marketing',
        language: 'en',
        header_type: 'image',
        header_media_url: '/api/media/chat-media/account-acc-1/inbound/promo.jpg',
        body_text: 'Sale',
        footer_text: 'Acme',
        buttons: [{ type: 'QUICK_REPLY', text: 'Buy' }],
        created_at: '2027-01-01T00:00:00Z',
      },
    })
    expect(mediaResult.providerMessageId).toBe('TPL-2')
    const mediaContent = ctx.sock.sendMessage.mock.calls[1][1] as Record<string, unknown>
    expect(Buffer.isBuffer(mediaContent.image)).toBe(true)
    expect(mediaContent.caption).toContain('Sale')
    expect(mediaContent.caption).toContain('1. Buy')
    expect(mediaContent.caption).toContain('Reply with a number')
  })

  it('returns every part key/id for a successful multi-part template send', async () => {
    ctx.sock.sendMessage
      .mockResolvedValueOnce({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'TPL-A', fromMe: true },
        messageTimestamp: 1_700_000_200,
      })
      .mockResolvedValueOnce({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'TPL-B', fromMe: true },
        messageTimestamp: 1_700_000_201,
      })
    const result = await ctx.session.sendTemplate({
      to: '15551230000',
      templateName: 'long-promo',
      template: {
        id: 'tpl-long',
        user_id: 'user-1',
        name: 'long-promo',
        category: 'Marketing',
        language: 'en',
        header_type: 'image',
        header_media_url: '/api/media/chat-media/account-acc-1/inbound/promo.jpg',
        body_text: 'x'.repeat(1100),
        created_at: '2027-01-01T00:00:00Z',
      },
    })
    expect(ctx.sock.sendMessage).toHaveBeenCalledTimes(2)
    expect(result.providerMessageId).toBe('TPL-A')
    expect(result.key?.id).toBe('TPL-A')
    expect(result.parts).toEqual([
      {
        providerMessageId: 'TPL-A',
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'TPL-A', fromMe: true },
        timestamp: 1_700_000_200,
      },
      {
        providerMessageId: 'TPL-B',
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'TPL-B', fromMe: true },
        timestamp: 1_700_000_201,
      },
    ])
  })

  it('marks a multi-part template failure after the first part as partial and non-retryable', async () => {
    ctx.sock.sendMessage
      .mockResolvedValueOnce({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'TPL-P1', fromMe: true },
        messageTimestamp: 1_700_000_200,
      })
      .mockRejectedValueOnce({
        message: 'rate-overlimit',
        output: { statusCode: 500 },
      })
    const err = (await ctx.session
      .sendTemplate({
        to: '15551230000',
        templateName: 'long-promo',
        template: {
          id: 'tpl-long',
          user_id: 'user-1',
          name: 'long-promo',
          category: 'Marketing',
          language: 'en',
          header_type: 'image',
          header_media_url: '/api/media/chat-media/account-acc-1/inbound/promo.jpg',
          body_text: 'x'.repeat(1100),
          created_at: '2027-01-01T00:00:00Z',
        },
      })
      .catch((e: unknown) => e)) as {
      code: string
      retryable: boolean | null
      message: string
    }
    expect(ctx.sock.sendMessage).toHaveBeenCalledTimes(2)
    expect(err.code).toBe('send_failed')
    expect(err.retryable).toBe(false)
    expect(err.message).toContain('partially sent')
  })

  it('reloads a missing template snapshot through the template loader and fails on render errors', async () => {
    const loadTemplate = vi.fn(async ({ name }: { name: string }) =>
      name === 'hello'
        ? {
            id: 'tpl-3',
            user_id: 'user-1',
            name: 'hello',
            category: 'Utility' as const,
            language: 'en',
            body_text: 'Hello {{1}}',
            created_at: '2027-01-01T00:00:00Z',
          }
        : null
    )
    const templateCtx = setup({ loadTemplate })
    await templateCtx.session.start()
    templateCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    await templateCtx.session.sendTemplate({
      to: '15551230000',
      templateName: 'hello',
      language: 'en',
      template: null,
      params: ['Ada'],
    })
    expect(loadTemplate).toHaveBeenCalledWith({
      accountId: 'acc-1',
      name: 'hello',
      language: 'en',
    })
    expect(templateCtx.sock.sendMessage).toHaveBeenCalledWith(
      '15551230000@s.whatsapp.net',
      { text: 'Hello Ada' }
    )

    await expect(
      templateCtx.session.sendTemplate({
        to: '15551230000',
        templateName: 'missing',
        template: null,
      })
    ).rejects.toMatchObject({ code: 'bad_request' })

    await expect(
      templateCtx.session.sendTemplate({
        to: '15551230000',
        templateName: 'needs_header',
        template: {
          id: 'tpl-4',
          user_id: 'user-1',
          name: 'needs_header',
          category: 'Utility',
          language: 'en',
          header_type: 'text',
          header_content: 'Hi {{1}}',
          body_text: 'Body',
          created_at: '2027-01-01T00:00:00Z',
        },
      })
    ).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('sends native interactive buttons/lists and falls back to numbered text on failure', async () => {
    await ctx.session.sendInteractive({
      to: '15551230000',
      payload: {
        kind: 'buttons',
        body: 'Confirm?',
        header: 'Order',
        footer: 'Acme',
        buttons: [
          { id: 'yes', title: 'Yes' },
          { id: 'no', title: 'No' },
        ],
      },
    })
    expect(ctx.sock.sendMessage).toHaveBeenCalledWith('15551230000@s.whatsapp.net', {
      replyButtons: {
        body: 'Confirm?',
        header: { title: 'Order' },
        footer: 'Acme',
        buttons: [
          { id: 'yes', text: 'Yes' },
          { id: 'no', text: 'No' },
        ],
      },
    })

    ctx.sock.sendMessage.mockClear()
    ctx.sock.sendMessage
      .mockRejectedValueOnce(new Error('interactive not supported'))
      .mockResolvedValueOnce({
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'FALLBACK-1', fromMe: true },
        messageTimestamp: 1_700_000_210,
      })
    const result = await ctx.session.sendInteractive({
      to: '15551230000',
      payload: {
        kind: 'list',
        body: 'Pick a plan',
        button_label: 'Plans',
        sections: [
          {
            title: 'Plans',
            rows: [
              { id: 'basic', title: 'Basic', description: 'Starter' },
              { id: 'pro', title: 'Pro' },
            ],
          },
        ],
      },
    })
    expect(result.providerMessageId).toBe('FALLBACK-1')
    expect(ctx.sock.sendMessage).toHaveBeenCalledTimes(2)
    const fallback = ctx.sock.sendMessage.mock.calls[1][1] as Record<string, unknown>
    expect(fallback.text).toContain('Pick a plan')
    expect(fallback.text).toContain('1. Basic — Starter')
    expect(fallback.text).toContain('2. Pro')
    expect(fallback.text).toContain('Reply with a number')
  })

  it('sends reactions using a provided targetKey without a lookup', async () => {
    await ctx.session.sendReaction({
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '',
      targetKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'OUT-7',
        fromMe: true,
      },
    })
    expect(ctx.sock.sendMessage).toHaveBeenCalledWith('15551230000@s.whatsapp.net', {
      react: {
        text: '',
        key: {
          remoteJid: '15551230000@s.whatsapp.net',
          id: 'OUT-7',
          fromMe: true,
        },
      },
    })
  })

  it('maps Boom-like send errors onto the failure shape', async () => {
    ctx.sock.sendMessage.mockRejectedValueOnce({
      message: 'rate-overlimit',
      output: { statusCode: 429 },
    })
    const err = (await ctx.session
      .sendText({ to: '15551230000', text: 'hi' })
      .catch((e: unknown) => e)) as {
      code: string
      failure: { code: number; title: string; details: string | null } | null
      action: string | null
      retryable: boolean | null
      message: string
    }
    expect(err.code).toBe('send_failed')
    expect(err.message).toBe('rate-overlimit')
    expect(err.failure).toMatchObject({
      code: 429,
      title: 'Rate limited by WhatsApp',
    })
    expect(err.action).toBe('retry')
    expect(err.retryable).toBe(true)
  })

  it('records mapped disconnect failures in device_info', async () => {
    ctx.persist.mockClear()
    ctx.sock.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 403 }, message: 'forbidden' } },
    })
    await flush()
    expect(ctx.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'banned',
        device_info: expect.objectContaining({
          last_failure: expect.objectContaining({
            code: 403,
            title: 'WhatsApp account restricted',
          }),
        }),
      })
    )
  })

  it('sends to LID-addressed recipients and preserves the LID JID', async () => {
    await ctx.session.sendText({
      to: '998877665544@lid',
      text: 'hello lid',
    })
    expect(ctx.sock.sendMessage).toHaveBeenCalledWith('998877665544@lid', {
      text: 'hello lid',
    })
  })
})


describe('BaileysSession numbered prompt tracking', () => {
  const BUTTONS = {
    kind: 'buttons' as const,
    body: 'Pick one',
    buttons: [
      { id: 'home', title: 'Home' },
      { id: 'work', title: 'Work' },
    ],
  }

  async function connectedSession(
    overrides: Partial<ConstructorParameters<typeof BaileysSession>[0]> = {}
  ) {
    const ctx = setup(overrides)
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    return ctx
  }

  function publishBareReply(ctx: Awaited<ReturnType<typeof connectedSession>>, text: string) {
    ctx.publishEvents.mockClear()
    ctx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '15551230000@s.whatsapp.net',
            fromMe: false,
            id: `REPLY-${text}`,
          },
          messageTimestamp: 1_700_000_060,
          message: { conversation: text },
        },
      ],
    })
  }

  it('resolves an unquoted numeric reply against the last interactive prompt for the chat', async () => {
    const ctx = await connectedSession()
    await ctx.session.sendInteractive({ to: '15551230000', payload: BUTTONS })
    publishBareReply(ctx, '2')
    await flush()
    expect(ctx.publishEvents).toHaveBeenCalledTimes(1)
    const events = ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      kind: 'message',
      contentType: 'interactive',
      rawType: 'interactive',
      contentText: 'Work',
      interactiveReplyId: 'work',
    })
  })

  it('resolves a numeric reply to a numbered template fallback with stable quick-reply ids', async () => {
    const ctx = await connectedSession()
    const template = {
      id: 'tpl-1',
      name: 'promo',
      language: 'en_US',
      body_text: 'Choose one',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Yes' },
        { type: 'QUICK_REPLY', text: 'No' },
        { type: 'QUICK_REPLY', text: 'Maybe' },
        { type: 'QUICK_REPLY', text: 'Later' },
      ],
    }
    await ctx.session.sendTemplate({
      to: '15551230000',
      templateName: 'promo',
      template: template as never,
    })
    publishBareReply(ctx, '1')
    await flush()
    const events = ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      contentType: 'interactive',
      contentText: 'Yes',
      interactiveReplyId: 'quick_reply_1',
    })
  })

  it('returns the rendered template content on the send result for inbox persistence', async () => {
    const ctx = await connectedSession()
    const template = {
      id: 'tpl-1',
      name: 'promo',
      language: 'en_US',
      header_type: 'text',
      header_content: 'Hi {{1}}',
      body_text: 'Hello {{1}}',
      buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }],
    }
    const result = await ctx.session.sendTemplate({
      to: '15551230000',
      templateName: 'promo',
      template: template as never,
      params: ['Ada'],
      messageParams: { headerText: 'Ada' },
    })
    expect(result.content).toEqual({
      contentText: 'Hello Ada',
      headerText: 'Hi Ada',
      mediaUrl: null,
      interactivePayload: {
        kind: 'buttons',
        body: 'Hello Ada',
        header: 'Hi Ada',
        buttons: [{ id: 'quick_reply_1', title: 'Yes' }],
      },
    })
  })

  it('resolves a quoted template prompt from the session cache without a DB row', async () => {
    const ctx = await connectedSession()
    const template = {
      id: 'tpl-1',
      name: 'promo',
      language: 'en_US',
      body_text: 'Choose one',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Yes' },
        { type: 'QUICK_REPLY', text: 'No' },
        { type: 'QUICK_REPLY', text: 'Maybe' },
        { type: 'QUICK_REPLY', text: 'Later' },
      ],
    }
    await ctx.session.sendTemplate({
      to: '15551230000',
      templateName: 'promo',
      template: template as never,
    })
    ctx.publishEvents.mockClear()
    ctx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: {
            remoteJid: '15551230000@s.whatsapp.net',
            fromMe: false,
            id: 'REPLY-QUOTED',
          },
          messageTimestamp: 1_700_000_060,
          message: {
            extendedTextMessage: {
              text: '2',
              contextInfo: { stanzaId: 'OUT-1' },
            },
          },
        },
      ],
    })
    await flush()
    const events = ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      contentType: 'interactive',
      contentText: 'No',
      interactiveReplyId: 'quick_reply_2',
    })
  })

  it('falls back to the last interactive prompt lookup when no in-memory prompt exists', async () => {
    const lookup = vi.fn(async () => BUTTONS)
    const ctx = await connectedSession({ lookupLastInteractivePrompt: lookup })
    publishBareReply(ctx, '1')
    await flush()
    expect(lookup).toHaveBeenCalledWith('acc-1', '15551230000@s.whatsapp.net')
    const events = ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      contentType: 'interactive',
      contentText: 'Home',
      interactiveReplyId: 'home',
    })
  })

  it('resolves an unquoted numbered template reply after a restart through the DB fallback', async () => {
    // First process: the template prompt lives only in session memory.
    const first = await connectedSession()
    const template = {
      id: 'tpl-1',
      name: 'promo',
      language: 'en_US',
      body_text: 'Choose one',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Yes' },
        { type: 'QUICK_REPLY', text: 'No' },
        { type: 'QUICK_REPLY', text: 'Maybe' },
        { type: 'QUICK_REPLY', text: 'Later' },
      ],
    }
    await first.session.sendTemplate({
      to: '15551230000',
      templateName: 'promo',
      template: template as never,
    })
    await first.session.stop()

    // Restart: a fresh session has no in-memory prompt, so the unquoted
    // numeric reply resolves through the stored interactive_payload row.
    const storedPrompt = {
      kind: 'buttons' as const,
      body: 'Choose one',
      buttons: [
        { id: 'quick_reply_1', title: 'Yes' },
        { id: 'quick_reply_2', title: 'No' },
        { id: 'quick_reply_3', title: 'Maybe' },
        { id: 'quick_reply_4', title: 'Later' },
      ],
    }
    const lookup = vi.fn(async () => storedPrompt)
    const second = await connectedSession({ lookupLastInteractivePrompt: lookup })
    publishBareReply(second, '2')
    await flush()
    expect(lookup).toHaveBeenCalledWith('acc-1', '15551230000@s.whatsapp.net')
    const events = second.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      contentType: 'interactive',
      contentText: 'No',
      interactiveReplyId: 'quick_reply_2',
    })
  })

  it('keeps bare numeric replies as text once the prompt window expires', async () => {
    const ctx = await connectedSession({ promptTtlMs: 1000 })
    await ctx.session.sendInteractive({ to: '15551230000', payload: BUTTONS })
    ctx.advanceNow(1001)
    publishBareReply(ctx, '2')
    await flush()
    const events = ctx.publishEvents.mock.calls[0][0] as Array<Record<string, unknown>>
    expect(events[0]).toMatchObject({
      contentType: 'text',
      contentText: '2',
      interactiveReplyId: null,
    })
  })
})

async function waitUntil(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

function cachedEntry(
  message: unknown,
  overrides: Partial<CachedProtocolMessage> = {}
): CachedProtocolMessage {
  return {
    message,
    remoteJid: '15551230000@s.whatsapp.net',
    fromMe: false,
    participant: null,
    ...overrides,
  }
}

function fakePersistentCache(initial: Record<string, unknown> = {}) {
  const rows = new Map<string, CachedProtocolMessage>(
    Object.entries(initial).map(([id, message]) => [id, cachedEntry(message)])
  )
  const cache = {
    rows,
    get: vi.fn(async (_accountId: string, id: string): Promise<CachedProtocolMessage | null> =>
      rows.get(id) ?? null
    ),
    put: vi.fn(async (_accountId: string, message: WAMessage) => {
      const id = message?.key?.id
      if (id) {
        rows.set(
          id,
          cachedEntry(message.message, {
            remoteJid: message.key.remoteJid ?? null,
            fromMe: Boolean(message.key.fromMe),
            participant: message.key.participant ?? null,
          })
        )
      }
    }),
    clearAccount: vi.fn(async () => {
      rows.clear()
    }),
    cleanup: vi.fn(async () => 0),
    stats: vi.fn(() => ({
      persistedHits: 0,
      persistedMisses: 0,
      prunedOnWrite: 0,
      cleanupDeleted: 0,
    })),
  }
  return cache as typeof cache & WorkerMessageCache
}

describe('BaileysSession persistent message retrieval', () => {
  it('falls back to persisted protocol data on a memory miss and caches it in memory', async () => {
    const cache = fakePersistentCache({ 'DB-1': { conversation: 'from-db' } })
    const ctx = setup({ messageCache: cache })
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
      remoteJid?: string
      fromMe?: boolean
    }) => Promise<unknown>
    expect(
      await getMessage({
        id: 'DB-1',
        remoteJid: '15551230000@s.whatsapp.net',
        fromMe: false,
      })
    ).toEqual({ conversation: 'from-db' })
    expect(cache.get).toHaveBeenCalledWith('acc-1', 'DB-1')
    expect(await getMessage({ id: 'DB-1' })).toEqual({ conversation: 'from-db' })
    expect(cache.get).toHaveBeenCalledTimes(1)
  })

  it('persists sent and inbound messages and serves them from a restarted session', async () => {
    const cache = fakePersistentCache()
    const first = setup({ messageCache: cache })
    await first.session.start()
    first.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()

    first.sock.sendMessage.mockResolvedValueOnce({
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-P', fromMe: true },
      message: { conversation: 'sent persistent' },
      messageTimestamp: 1_700_000_200,
    })
    await first.session.sendText({ to: '15551230000', text: 'sent persistent' })
    expect(cache.put).toHaveBeenCalledWith(
      'acc-1',
      expect.objectContaining({ key: expect.objectContaining({ id: 'OUT-P' }) })
    )

    first.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false, id: 'IN-P' },
          message: { conversation: 'received persistent' },
          messageTimestamp: 1_700_000_201,
        },
      ],
    })
    await flush()
    expect(cache.put).toHaveBeenCalledWith(
      'acc-1',
      expect.objectContaining({ key: expect.objectContaining({ id: 'IN-P' }) })
    )
    await first.session.stop()

    const second = setup({ messageCache: cache })
    await second.session.start()
    second.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = second.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>
    expect(await getMessage({ id: 'OUT-P' })).toEqual({
      conversation: 'sent persistent',
    })
    expect(await getMessage({ id: 'IN-P' })).toEqual({
      conversation: 'received persistent',
    })
  })

  it('clears the persistent cache on logout', async () => {
    const cache = fakePersistentCache({ 'OUT-1': { conversation: 'old' } })
    const ctx = setup({ messageCache: cache })
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>
    expect(await getMessage({ id: 'OUT-1' })).toEqual({ conversation: 'old' })
    await ctx.session.logout()
    expect(cache.clearAccount).toHaveBeenCalledWith('acc-1')
    expect(await getMessage({ id: 'OUT-1' })).toBeUndefined()
  })

  it('returns undefined and logs when the persistent cache read throws', async () => {
    const cache = fakePersistentCache()
    cache.get.mockRejectedValue(new Error('db down'))
    const ctx = setup({ messageCache: cache })
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>
    expect(await getMessage({ id: 'MISSING' })).toBeUndefined()
    expect(ctx.lines.join('\n')).toContain('persisted message lookup failed')
  })

  it('works without a persistent cache (memory only)', async () => {
    const ctx = setup()
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>
    expect(await getMessage({ id: 'NOPE' })).toBeUndefined()
  })

  it('returns undefined when the persisted row has expired (cache miss)', async () => {
    const cache = fakePersistentCache()
    cache.get.mockResolvedValueOnce(null)
    const ctx = setup({ messageCache: cache })
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>
    expect(await getMessage({ id: 'EXPIRED-1' })).toBeUndefined()
    expect(cache.get).toHaveBeenCalledWith('acc-1', 'EXPIRED-1')
  })

  it('rebuilds the cached message from the stored key metadata and counts hits/misses', async () => {
    const cache = fakePersistentCache()
    cache.rows.set(
      'DB-KEY',
      cachedEntry(
        { conversation: 'stored with key' },
        { remoteJid: '15551230000@s.whatsapp.net', fromMe: true, participant: '200@lid' }
      )
    )
    const ctx = setup({ messageCache: cache })
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>

    // The request carries only the id; the stored key metadata is used.
    expect(await getMessage({ id: 'DB-KEY' })).toEqual({
      conversation: 'stored with key',
    })
    expect(ctx.session.cacheStats()).toEqual({ memoryHits: 0, memoryMisses: 1 })

    // Second lookup is served from memory (the persisted entry was cached).
    expect(await getMessage({ id: 'DB-KEY' })).toEqual({
      conversation: 'stored with key',
    })
    expect(cache.get).toHaveBeenCalledTimes(1)
    expect(ctx.session.cacheStats()).toEqual({ memoryHits: 1, memoryMisses: 1 })

    // A miss with no stored row counts as a memory + persisted miss.
    expect(await getMessage({ id: 'NOPE' })).toBeUndefined()
    expect(ctx.session.cacheStats()).toEqual({ memoryHits: 1, memoryMisses: 2 })
  })

  it('evicts the oldest in-memory entry once the configured size is reached', async () => {
    const ctx = setup({ messageCacheMemoryMax: 2 })
    await ctx.session.start()
    ctx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    ctx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: ['M-1', 'M-2', 'M-3'].map((id) => ({
        key: { remoteJid: '15551230000@s.whatsapp.net', fromMe: false, id },
        message: { conversation: `text ${id}` },
        messageTimestamp: 1_700_000_010,
      })),
    })
    await flush()
    const getMessage = ctx.createdConfigs[0].getMessage as (key: {
      id?: string
    }) => Promise<unknown>
    expect(await getMessage({ id: 'M-1' })).toBeUndefined()
    expect(await getMessage({ id: 'M-2' })).toEqual({ conversation: 'text M-2' })
    expect(await getMessage({ id: 'M-3' })).toEqual({ conversation: 'text M-3' })
  })
})

describe('BaileysSession parallel inbound media downloads', () => {
  function mediaStorage() {
    return {
      from: () => ({
        upload: async () => ({ error: null }),
      }),
    }
  }

  function imageMessage(id: string, timestamp: number) {
    return {
      key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id },
      messageTimestamp: timestamp,
      message: {
        imageMessage: { mimetype: 'image/jpeg', caption: id, fileLength: 4 },
      },
    }
  }

  it('downloads media with bounded concurrency and preserves message order', async () => {
    const started: string[] = []
    const releases = new Map<string, (value: Buffer) => void>()
    let active = 0
    let maxActive = 0
    const download = vi.fn(async (msg: WAMessage) => {
      const id = String(msg.key.id)
      started.push(id)
      active += 1
      maxActive = Math.max(maxActive, active)
      return await new Promise<Buffer>((resolve) => {
        releases.set(id, (value) => {
          active -= 1
          resolve(value)
        })
      })
    })
    const mediaCtx = setup({
      mediaConcurrency: 3,
      inboundMediaStorage: mediaStorage(),
      downloadInboundMedia: download,
      mediaDownloadAttempts: 1,
    })
    await mediaCtx.session.start()
    mediaCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    mediaCtx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        imageMessage('M1', 1_700_000_000),
        imageMessage('M2', 1_700_000_001),
        imageMessage('M3', 1_700_000_002),
      ],
    })
    await waitUntil(() => started.length === 3)
    expect([...started].sort()).toEqual(['M1', 'M2', 'M3'])
    expect(maxActive).toBe(3)

    releases.get('M3')!(Buffer.from('m3'))
    releases.get('M1')!(Buffer.from('m1'))
    releases.get('M2')!(Buffer.from('m2'))
    await waitUntil(() => mediaCtx.publishEvents.mock.calls.length === 1)
    const events = mediaCtx.publishEvents.mock.calls[0][0] as Array<
      Record<string, unknown>
    >
    expect(events.map((event) => event.providerMessageId)).toEqual([
      'M1',
      'M2',
      'M3',
    ])
    expect(events.map((event) => event.mediaUrl)).toEqual([
      '/api/media/chat-media/account-acc-1/inbound/M1-image-1700000000.jpg',
      '/api/media/chat-media/account-acc-1/inbound/M2-image-1700000001.jpg',
      '/api/media/chat-media/account-acc-1/inbound/M3-image-1700000002.jpg',
    ])
    expect(events.every((event) => event.errorCode === null)).toBe(true)
  })

  it('serializes downloads when mediaConcurrency is 1', async () => {
    const started: string[] = []
    const releases = new Map<string, (value: Buffer) => void>()
    const download = vi.fn(async (msg: WAMessage) => {
      const id = String(msg.key.id)
      started.push(id)
      return await new Promise<Buffer>((resolve) => {
        releases.set(id, resolve)
      })
    })
    const mediaCtx = setup({
      mediaConcurrency: 1,
      inboundMediaStorage: mediaStorage(),
      downloadInboundMedia: download,
      mediaDownloadAttempts: 1,
    })
    await mediaCtx.session.start()
    mediaCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    mediaCtx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        imageMessage('S1', 1_700_000_000),
        imageMessage('S2', 1_700_000_001),
      ],
    })
    await waitUntil(() => started.length === 1)
    expect(started).toEqual(['S1'])
    releases.get('S1')!(Buffer.from('s1'))
    await waitUntil(() => started.length === 2)
    expect(started).toEqual(['S1', 'S2'])
    releases.get('S2')!(Buffer.from('s2'))
    await waitUntil(() => mediaCtx.publishEvents.mock.calls.length === 1)
    const events = mediaCtx.publishEvents.mock.calls[0][0] as Array<
      Record<string, unknown>
    >
    expect(events.map((event) => event.providerMessageId)).toEqual(['S1', 'S2'])
  })

  it('retries a transient download failure and still publishes the batch in order', async () => {
    const download = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary network error'))
      .mockResolvedValueOnce(Buffer.from('recovered'))
    const mediaCtx = setup({
      inboundMediaStorage: mediaStorage(),
      downloadInboundMedia: download,
      mediaDownloadAttempts: 2,
      mediaDownloadRetryDelayMs: 0,
    })
    await mediaCtx.session.start()
    mediaCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    mediaCtx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        imageMessage('R1', 1_700_000_000),
        {
          key: { remoteJid: '15559990000@s.whatsapp.net', fromMe: false, id: 'T1' },
          messageTimestamp: 1_700_000_001,
          message: { conversation: 'after media' },
        },
      ],
    })
    await waitUntil(() => mediaCtx.publishEvents.mock.calls.length === 1)
    expect(download).toHaveBeenCalledTimes(2)
    const events = mediaCtx.publishEvents.mock.calls[0][0] as Array<
      Record<string, unknown>
    >
    expect(events.map((event) => event.providerMessageId)).toEqual(['R1', 'T1'])
    expect(events[0]).toMatchObject({
      contentType: 'image',
      mediaUrl: '/api/media/chat-media/account-acc-1/inbound/R1-image-1700000000.jpg',
      errorCode: null,
    })
    expect(events[1]).toMatchObject({ contentType: 'text', contentText: 'after media' })
  })

  it('turns a hung download into a placeholder after the per-item timeout', async () => {
    const download = vi.fn(() => new Promise<Buffer>(() => {}))
    const mediaCtx = setup({
      inboundMediaStorage: mediaStorage(),
      downloadInboundMedia: download,
      mediaDownloadAttempts: 1,
      mediaDownloadTimeoutMs: 10,
    })
    await mediaCtx.session.start()
    mediaCtx.sock.ev.emit('connection.update', { connection: 'open' })
    await flush()
    mediaCtx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [imageMessage('H1', 1_700_000_000)],
    })
    await waitUntil(() => mediaCtx.publishEvents.mock.calls.length === 1)
    const events = mediaCtx.publishEvents.mock.calls[0][0] as Array<
      Record<string, unknown>
    >
    expect(events[0]).toMatchObject({
      providerMessageId: 'H1',
      contentType: 'image',
      mediaUrl: null,
      errorCode: 502,
      errorTitle: 'Media download failed',
    })
    expect(String(events[0].contentText)).toContain('timed out')
  })
})
