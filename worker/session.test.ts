import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  UserFacingSocketConfig,
  WASocket,
} from 'baileys'
import { BaileysSession, resolveRecipientJid } from './session'
import type { WorkerAuthStore } from './auth-store'
import { createLogger } from './logger'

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
  sendMessage = vi.fn(async (): Promise<unknown> => ({
    key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
    messageTimestamp: 1_700_000_200,
  }))
  sendPresenceUpdate = vi.fn(async () => {})
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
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
    expect(resolveRecipientJid('998877665544@lid')).toBe('998877665544@lid')
  })

  it('rejects empty, malformed or unsupported targets', () => {
    expect(() => resolveRecipientJid('')).toThrow(/required/)
    expect(() => resolveRecipientJid('abc')).toThrow(/invalid/)
    expect(() => resolveRecipientJid('123@g.us')).toThrow(/Unsupported/)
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
    expect(ctx.publishEvents).toHaveBeenCalledTimes(1)
    const events = ctx.publishEvents.mock.calls[0][0]
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: 'message',
      provider: 'baileys',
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
  })
})
