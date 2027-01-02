import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkerError } from './errors'
import type { BaileysSessionDeps } from './session'
import { SessionManager, snapshotFromRow } from './session-manager'
import type { WorkerAuthStore } from './auth-store'
import {
  createFakeSession,
  createFakeSupabase,
  makeSnapshot,
  makeTestConfig,
  testLogger,
  type Row,
  type RpcHandler,
} from './test-helpers'

function setup(
  opts: {
    configRow?: Row | null
    tables?: Record<string, Row[]>
    rpc?: RpcHandler
    authHas?: (accountId: string) => boolean
    onSession?: (session: ReturnType<typeof createFakeSession>) => void
    config?: Partial<ReturnType<typeof makeTestConfig>>
  } = {}
) {
  const configRow =
    opts.configRow === undefined
      ? { account_id: 'acc-1', user_id: 'owner-1', status: 'disconnected' }
      : opts.configRow
  const tables: Record<string, Row[]> = {
    whatsapp_config: configRow ? [configRow] : [],
    whatsapp_sessions: [],
    messages: [],
    conversations: [],
    ...opts.tables,
  }
  const rpc: RpcHandler =
    opts.rpc ??
    ((name) => {
      if (name === 'claim_whatsapp_session') return { data: true }
      if (name === 'renew_whatsapp_session_lease') return { data: true }
      return { data: null }
    })
  const db = createFakeSupabase({ tables, rpc })
  const authStore: WorkerAuthStore = {
    backend: 'postgres',
    open: vi.fn(async () => {
      throw new Error('not used in manager tests')
    }),
    has: vi.fn(async (accountId: string) =>
      opts.authHas ? opts.authHas(accountId) : true
    ),
    clear: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  const { logger, lines } = testLogger('manager-test')
  const publishEvents = vi.fn()
  const sessions = new Map<string, ReturnType<typeof createFakeSession>>()
  const createdArgs: Array<{ accountId: string; ownerUserId: string }> = []
  const sessionDeps: Array<Record<string, unknown>> = []
  const sessionFactory = vi.fn(
    (args: BaileysSessionDeps) => {
      createdArgs.push({
        accountId: args.accountId,
        ownerUserId: args.configOwnerUserId,
      })
      sessionDeps.push(args as unknown as Record<string, unknown>)
      const session = createFakeSession(args.accountId)
      opts.onSession?.(session)
      sessions.set(args.accountId, session)
      return session as never
    }
  )
  const manager = new SessionManager({
    config: makeTestConfig(opts.config),
    supabase: db.client,
    authStore,
    logger,
    publishEvents,
    sessionFactory,
    now: () => 1_700_000_000_000,
    leaseSeconds: 90,
    heartbeatIntervalMs: 1000,
  })
  return {
    manager,
    db,
    authStore,
    publishEvents,
    sessions,
    createdArgs,
    sessionDeps,
    sessionFactory,
    lines,
  }
}

describe('snapshotFromRow', () => {
  it('returns a safe disconnected snapshot for a missing row', () => {
    const snapshot = snapshotFromRow(null, 1_700_000_000_000)
    expect(snapshot).toEqual({
      accountId: '',
      status: 'disconnected',
      qr: null,
      meJid: null,
      meLid: null,
      phoneE164: null,
      pushName: null,
      lastConnectedAt: null,
      lastDisconnectCode: null,
      lastError: null,
      reconnectAttempts: 0,
      workerId: null,
      updatedAt: '2023-11-14T22:13:20.000Z',
    })
  })

  it('maps known fields and coerces unknown statuses to disconnected', () => {
    const snapshot = snapshotFromRow(
      {
        account_id: 'acc-1',
        status: 'weird',
        me_jid: '1555@s.whatsapp.net',
        me_lid: '9988@lid',
        phone_e164: '+1555',
        push_name: 'Shop',
        last_connected_at: '2027-01-01T00:00:00.000Z',
        last_disconnect_code: 440,
        last_error: 'conflict',
        reconnect_attempts: 2,
        lock_owner: 'worker-a',
        updated_at: '2027-01-01T00:01:00.000Z',
      },
      1_700_000_000_000
    )
    expect(snapshot).toMatchObject({
      accountId: 'acc-1',
      status: 'disconnected',
      meJid: '1555@s.whatsapp.net',
      meLid: '9988@lid',
      phoneE164: '+1555',
      pushName: 'Shop',
      lastDisconnectCode: 440,
      lastError: 'conflict',
      reconnectAttempts: 2,
      workerId: 'worker-a',
      updatedAt: '2027-01-01T00:01:00.000Z',
      qr: null,
    })
  })
})

describe('SessionManager.sessionSummaries', () => {
  it('returns a safe summary per in-memory session for /health', async () => {
    const ctx = setup({
      onSession: (session) => {
        session.snapshot.mockReturnValue(
          makeSnapshot('acc-1', 'connected', {
            phoneE164: '+15551230000',
            pushName: 'Shop',
            lastDisconnectCode: 408,
            lastError: 'timeout',
          })
        )
      },
    })
    await ctx.manager.connect('acc-1')
    expect(ctx.manager.sessionSummaries()).toEqual([
      {
        accountId: 'acc-1',
        status: 'connected',
        phoneE164: '+15551230000',
        pushName: 'Shop',
        lastDisconnectCode: 408,
        lastError: 'timeout',
      },
    ])
  })
})

describe('SessionManager message-cache stats and prompt fallback', () => {
  it('aggregates in-memory cache hit/miss counters across live sessions', async () => {
    const ctx = setup({
      configRow: { account_id: 'acc-1', user_id: 'owner-1', status: 'disconnected' },
      tables: {
        whatsapp_config: [
          { account_id: 'acc-1', user_id: 'owner-1', status: 'disconnected' },
          { account_id: 'acc-2', user_id: 'owner-2', status: 'disconnected' },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    await ctx.manager.connect('acc-2')
    ctx.sessions.get('acc-1')!.cacheStats.mockReturnValue({ memoryHits: 2, memoryMisses: 1 })
    ctx.sessions.get('acc-2')!.cacheStats.mockReturnValue({ memoryHits: 3, memoryMisses: 4 })
    expect(ctx.manager.memoryCacheStats()).toEqual({ memoryHits: 5, memoryMisses: 5 })
  })

  it('passes the configured in-memory cache size into sessions', async () => {
    const ctx = setup({ config: { messageCacheMemoryMax: 900 } })
    await ctx.manager.connect('acc-1')
    expect(ctx.sessionDeps[0].messageCacheMemoryMax).toBe(900)
  })

  it('resolves the last stored interactive prompt within 24h for the contact', async () => {
    const now = 1_700_000_000_000
    const recent = new Date(now - 60_000).toISOString()
    const old = new Date(now - 25 * 60 * 60 * 1000).toISOString()
    const prompt = {
      kind: 'buttons',
      body: 'Choose one',
      buttons: [{ id: 'quick_reply_1', title: 'Yes' }],
    }
    const ctx = setup({
      tables: {
        contacts: [
          { id: 'ct-1', account_id: 'acc-1', wa_jid: '15551230000@s.whatsapp.net' },
        ],
        conversations: [{ id: 'cv-1', account_id: 'acc-1', contact_id: 'ct-1' }],
        messages: [
          {
            id: 'm-old',
            conversation_id: 'cv-1',
            interactive_payload: { kind: 'buttons', body: 'Old', buttons: [{ id: 'old', title: 'Old' }] },
            created_at: old,
          },
          {
            id: 'm-recent',
            conversation_id: 'cv-1',
            interactive_payload: prompt,
            created_at: recent,
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const lookupPrompt = ctx.sessionDeps[0].lookupLastInteractivePrompt as (
      accountId: string,
      jid: string
    ) => Promise<Record<string, unknown> | null>
    await expect(
      lookupPrompt('acc-1', '15551230000@s.whatsapp.net')
    ).resolves.toEqual(prompt)
    await expect(lookupPrompt('acc-1', '99999999@s.whatsapp.net')).resolves.toBeNull()
  })

  it('returns null when the stored prompt is older than the 24h window', async () => {
    const now = 1_700_000_000_000
    const old = new Date(now - 25 * 60 * 60 * 1000).toISOString()
    const ctx = setup({
      tables: {
        contacts: [
          { id: 'ct-1', account_id: 'acc-1', wa_jid: '15551230000@s.whatsapp.net' },
        ],
        conversations: [{ id: 'cv-1', account_id: 'acc-1', contact_id: 'ct-1' }],
        messages: [
          {
            id: 'm-old',
            conversation_id: 'cv-1',
            interactive_payload: { kind: 'buttons', body: 'Old', buttons: [{ id: 'old', title: 'Old' }] },
            created_at: old,
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const lookupPrompt = ctx.sessionDeps[0].lookupLastInteractivePrompt as (
      accountId: string,
      jid: string
    ) => Promise<Record<string, unknown> | null>
    await expect(
      lookupPrompt('acc-1', '15551230000@s.whatsapp.net')
    ).resolves.toBeNull()
  })
})

describe('SessionManager.connect', () => {
  it('claims the lease, creates a session and starts it', async () => {
    const ctx = setup()
    const snapshot = await ctx.manager.connect('acc-1')
    expect(snapshot.status).toBe('pairing')
    expect(ctx.manager.sessionCount()).toBe(1)
    expect(ctx.createdArgs).toEqual([{ accountId: 'acc-1', ownerUserId: 'owner-1' }])
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'claim_whatsapp_session',
      args: { p_account_id: 'acc-1', p_owner: 'worker-test', p_lease_seconds: 90 },
    })
    expect(ctx.sessions.get('acc-1')!.start).toHaveBeenCalledTimes(1)
  })

  it('returns the existing snapshot when already active without reclaiming', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    const claimCallsBefore = ctx.db.rpcCalls.filter(
      (c) => c.name === 'claim_whatsapp_session'
    ).length
    const snapshot = await ctx.manager.connect('acc-1')
    expect(snapshot.status).toBe('connected')
    expect(ctx.sessionFactory).toHaveBeenCalledTimes(1)
    const claimCallsAfter = ctx.db.rpcCalls.filter(
      (c) => c.name === 'claim_whatsapp_session'
    ).length
    expect(claimCallsAfter).toBe(claimCallsBefore)
  })

  it('stops and replaces a terminal session on reconnect', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const first = ctx.sessions.get('acc-1')!
    first.status = 'logged_out'
    const snapshot = await ctx.manager.connect('acc-1')
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(ctx.sessionFactory).toHaveBeenCalledTimes(2)
    expect(snapshot.status).toBe('pairing')
    expect(ctx.sessions.get('acc-1')).not.toBe(first)
  })

  it('rejects when the account has no WhatsApp config', async () => {
    const ctx = setup({ configRow: null })
    await expect(ctx.manager.connect('acc-1')).rejects.toMatchObject({
      code: 'not_configured',
    })
    expect(ctx.sessionFactory).not.toHaveBeenCalled()
  })

  it('rejects when another worker holds the session lease', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session') return { data: false }
        return { data: null }
      },
    })
    await expect(ctx.manager.connect('acc-1')).rejects.toMatchObject({
      code: 'locked',
    })
    expect(ctx.sessionFactory).not.toHaveBeenCalled()
    expect(ctx.manager.sessionCount()).toBe(0)
  })

  it('releases the lease and stops the session when start fails', async () => {
    const ctx = setup({
      onSession: (session) => {
        session.start.mockRejectedValueOnce(new Error('auth store offline'))
      },
    })
    await expect(ctx.manager.connect('acc-1')).rejects.toMatchObject({
      code: 'internal',
      message: 'auth store offline',
    })
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(ctx.sessions.get('acc-1')!.stop).toHaveBeenCalledTimes(1)
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'release_whatsapp_session_lock',
      args: { p_account_id: 'acc-1', p_owner: 'worker-test' },
    })
  })

  it('passes through WorkerError thrown by start', async () => {
    const ctx = setup({
      onSession: (session) => {
        session.start.mockRejectedValueOnce(
          new WorkerError('not_connected', 'socket closed during pairing')
        )
      },
    })
    await expect(ctx.manager.connect('acc-1')).rejects.toMatchObject({
      code: 'not_connected',
      message: 'socket closed during pairing',
    })
  })
})

describe('SessionManager disconnect / logout / restart', () => {
  it('disconnects a live session and releases its lease', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    const snapshot = await ctx.manager.disconnect('acc-1')
    expect(session.disconnect).toHaveBeenCalledTimes(1)
    expect(snapshot.status).toBe('disconnected')
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'release_whatsapp_session_lock',
      args: { p_account_id: 'acc-1', p_owner: 'worker-test' },
    })
  })

  it('persists disconnected state when no session is loaded', async () => {
    const ctx = setup()
    const snapshot = await ctx.manager.disconnect('acc-1')
    expect(snapshot.status).toBe('disconnected')
    expect(ctx.db.upserts).toContainEqual({
      table: 'whatsapp_sessions',
      onConflict: 'account_id',
      payload: expect.objectContaining({
        account_id: 'acc-1',
        status: 'disconnected',
        reconnect_attempts: 0,
      }),
    })
    expect(ctx.db.updates).toContainEqual({
      table: 'whatsapp_config',
      patch: { status: 'disconnected' },
      filters: [['account_id', 'acc-1']],
    })
  })

  it('stops the session and releases the lease if disconnect throws', async () => {
    const ctx = setup({
      onSession: (session) => {
        session.disconnect.mockRejectedValueOnce(new Error('socket hung'))
      },
    })
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    await expect(ctx.manager.disconnect('acc-1')).rejects.toMatchObject({
      code: 'internal',
    })
    expect(session.stop).toHaveBeenCalledTimes(1)
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'release_whatsapp_session_lock',
      args: { p_account_id: 'acc-1', p_owner: 'worker-test' },
    })
  })

  it('logs out a live session', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    const snapshot = await ctx.manager.logout('acc-1')
    expect(session.logout).toHaveBeenCalledTimes(1)
    expect(snapshot.status).toBe('logged_out')
    expect(ctx.manager.sessionCount()).toBe(0)
  })

  it('clears auth state and identity when logging out without a live session', async () => {
    const ctx = setup()
    const snapshot = await ctx.manager.logout('acc-1')
    expect(ctx.authStore.clear).toHaveBeenCalledWith('acc-1')
    expect(snapshot).toMatchObject({
      status: 'logged_out',
      meJid: null,
      meLid: null,
      phoneE164: null,
      pushName: null,
    })
    expect(ctx.db.upserts).toContainEqual({
      table: 'whatsapp_sessions',
      onConflict: 'account_id',
      payload: expect.objectContaining({
        status: 'logged_out',
        me_jid: null,
        me_lid: null,
        phone_e164: null,
        push_name: null,
      }),
    })
  })

  it('restarts a live session in place', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    const snapshot = await ctx.manager.restart('acc-1')
    expect(session.restart).toHaveBeenCalledTimes(1)
    expect(snapshot.status).toBe('connecting')
    expect(ctx.sessionFactory).toHaveBeenCalledTimes(1)
  })

  it('connects when restarting an account without a live session', async () => {
    const ctx = setup()
    const snapshot = await ctx.manager.restart('acc-1')
    expect(snapshot.status).toBe('pairing')
    expect(ctx.sessions.get('acc-1')!.start).toHaveBeenCalledTimes(1)
  })
})

describe('SessionManager.send', () => {
  it('rejects with not_connected when no session is loaded', async () => {
    const ctx = setup()
    await expect(
      ctx.manager.send('acc-1', { accountId: 'acc-1', kind: 'text', to: '1555', text: 'hi' })
    ).rejects.toMatchObject({ code: 'not_connected', message: expect.stringContaining('disconnected') })
  })

  it('rejects with not_connected and the current status while pairing', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    await expect(
      ctx.manager.send('acc-1', { accountId: 'acc-1', kind: 'text', to: '1555', text: 'hi' })
    ).rejects.toMatchObject({ code: 'not_connected', message: expect.stringContaining('pairing') })
  })

  it('sends text through the connected session', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    const result = await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'text',
      to: '+15551230000',
      text: 'hello',
      contextMessageId: 'IN-1',
    })
    expect(session.sendText).toHaveBeenCalledWith({
      to: '+15551230000',
      text: 'hello',
      contextMessageId: 'IN-1',
    })
    expect(result.providerMessageId).toBe('OUT-1')
  })

  it('sends reactions through the connected session', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    const result = await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'reaction',
      to: '+15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
    })
    expect(session.sendReaction).toHaveBeenCalledWith({
      to: '+15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
    })
    expect(result.providerMessageId).toBe('OUT-2')
  })

  it('resolves typing targets through the stored message and contact phone', async () => {
    const ctx = setup({
      tables: {
        messages: [
          {
            message_id: 'IN-1',
            conversation_id: 'conv-1',
            'conversations.account_id': 'acc-1',
          },
        ],
        conversations: [
          {
            id: 'conv-1',
            account_id: 'acc-1',
            contact: { phone: '+1 (555) 123-0000' },
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    const result = await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'typing',
      messageId: 'IN-1',
    })
    expect(session.sendTyping).toHaveBeenCalledWith({ to: '15551230000', messageId: 'IN-1' })
    expect(result).toEqual({ providerMessageId: '' })
  })

  it('skips typing silently when the target cannot be resolved', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    const result = await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'typing',
      messageId: 'unknown',
    })
    expect(session.sendTyping).not.toHaveBeenCalled()
    expect(result).toEqual({ providerMessageId: '' })
  })

  it('sends media, templates and interactive messages through the connected session', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'

    const media = await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'media',
      to: '15551230000',
      mediaKind: 'image',
      link: '/api/media/chat-media/account-acc-1/inbound/x.jpg',
      caption: 'Look',
      filename: 'x.jpg',
      contextMessageId: 'IN-1',
      contextKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-1', fromMe: false },
    })
    expect(session.sendMedia).toHaveBeenCalledWith({
      to: '15551230000',
      kind: 'image',
      link: '/api/media/chat-media/account-acc-1/inbound/x.jpg',
      caption: 'Look',
      filename: 'x.jpg',
      contextMessageId: 'IN-1',
      contextKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-1', fromMe: false },
    })
    expect(media.providerMessageId).toBe('OUT-3')

    const template = {
      id: 'tpl-1',
      user_id: 'user-1',
      name: 'promo',
      category: 'Marketing' as const,
      language: 'en_US',
      body_text: 'Hi',
      created_at: '2027-01-01T00:00:00Z',
    }
    const tpl = await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'template',
      to: '15551230000',
      templateName: 'promo',
      language: 'en_US',
      template,
      params: ['Ada'],
      messageParams: { headerText: 'Hello' },
    })
    expect(session.sendTemplate).toHaveBeenCalledWith({
      to: '15551230000',
      templateName: 'promo',
      language: 'en_US',
      template,
      params: ['Ada'],
      messageParams: { headerText: 'Hello' },
      contextMessageId: undefined,
    })
    expect(tpl.providerMessageId).toBe('OUT-4')

    const interactive = await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'interactive',
      to: '15551230000',
      payload: {
        kind: 'buttons',
        body: 'Pick one',
        buttons: [{ id: 'a', title: 'A' }],
      },
      contextMessageId: 'IN-2',
    })
    expect(session.sendInteractive).toHaveBeenCalledWith({
      to: '15551230000',
      payload: {
        kind: 'buttons',
        body: 'Pick one',
        buttons: [{ id: 'a', title: 'A' }],
      },
      contextMessageId: 'IN-2',
    })
    expect(interactive.providerMessageId).toBe('OUT-5')
  })

  it('forwards reaction targetKey to the session', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'reaction',
      to: '15551230000',
      targetMessageId: 'OUT-9',
      emoji: '❤️',
      targetKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-9', fromMe: true },
    })
    expect(session.sendReaction).toHaveBeenCalledWith({
      to: '15551230000',
      targetMessageId: 'OUT-9',
      emoji: '❤️',
      targetKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-9', fromMe: true },
    })
  })

  it('resolves typing targets to a LID JID when the contact has no phone', async () => {
    const ctx = setup({
      tables: {
        messages: [
          {
            message_id: 'IN-LID',
            conversation_id: 'conv-lid',
            'conversations.account_id': 'acc-1',
          },
        ],
        conversations: [
          {
            id: 'conv-lid',
            account_id: 'acc-1',
            contact: { phone: null, wa_jid: null, wa_lid: '998877665544@lid' },
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    await ctx.manager.send('acc-1', {
      accountId: 'acc-1',
      kind: 'typing',
      messageId: 'IN-LID',
    })
    expect(session.sendTyping).toHaveBeenCalledWith({ to: '998877665544@lid', messageId: 'IN-LID' })
  })

  it('wires media/template/quote deps into the session and looks keys up by key id', async () => {
    const ctx = setup({
      tables: {
        messages: [
          {
            id: 'm-1',
            'whatsapp_message_key->>id': 'KEY-ONLY',
            'conversations.account_id': 'acc-1',
            whatsapp_message_key: {
              remoteJid: '15551230000@s.whatsapp.net',
              id: 'KEY-ONLY',
              fromMe: false,
            },
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const deps = ctx.sessionDeps[0]
    expect(typeof deps.loadOutboundMedia).toBe('function')
    expect(typeof deps.loadTemplate).toBe('function')
    expect(typeof deps.lookupQuotedInteractivePayload).toBe('function')
    expect(typeof deps.lookupMessageKey).toBe('function')
    const lookup = deps.lookupMessageKey as (
      accountId: string,
      providerMessageId: string
    ) => Promise<Record<string, unknown> | null>
    await expect(lookup('acc-1', 'KEY-ONLY')).resolves.toEqual({
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'KEY-ONLY',
      fromMe: false,
    })
  })

  it('loads the template row for the Baileys session', async () => {
    const ctx = setup({
      tables: {
        message_templates: [
          {
            id: 'tpl-local',
            user_id: 'user-1',
            account_id: 'acc-1',
            name: 'promo',
            language: 'en_US',
            body_text: 'Local copy',
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const deps = ctx.sessionDeps[0]
    const loadTemplate = deps.loadTemplate as (args: {
      accountId: string
      name: string
      language?: string
    }) => Promise<Record<string, unknown> | null>
    await expect(
      loadTemplate({ accountId: 'acc-1', name: 'promo', language: 'en_US' })
    ).resolves.toMatchObject({ id: 'tpl-local' })
  })

  it('resolves keys and interactive prompts for later template parts', async () => {
    const ctx = setup({
      tables: {
        messages: [
          {
            id: 'm-2',
            'conversations.account_id': 'acc-1',
            message_id: 'PART-1',
            whatsapp_message_key: {
              remoteJid: '15551230000@s.whatsapp.net',
              id: 'PART-1',
              fromMe: true,
            },
            whatsapp_message_parts: [
              {
                providerMessageId: 'PART-1',
                key: {
                  remoteJid: '15551230000@s.whatsapp.net',
                  id: 'PART-1',
                  fromMe: true,
                },
              },
              {
                providerMessageId: 'PART-2',
                key: {
                  remoteJid: '15551230000@s.whatsapp.net',
                  id: 'PART-2',
                  fromMe: true,
                },
              },
            ],
            interactive_payload: {
              kind: 'buttons',
              body: 'Pick one',
              buttons: [{ id: 'quick_reply_1', title: 'One' }],
            },
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const deps = ctx.sessionDeps[0]
    const lookup = deps.lookupMessageKey as (
      accountId: string,
      providerMessageId: string
    ) => Promise<Record<string, unknown> | null>
    await expect(lookup('acc-1', 'PART-2')).resolves.toEqual({
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'PART-2',
      fromMe: true,
    })
    const lookupPrompt = deps.lookupQuotedInteractivePayload as (
      accountId: string,
      providerMessageId: string
    ) => Promise<Record<string, unknown> | null>
    const prompt = await lookupPrompt('acc-1', 'PART-2')
    expect(prompt).toEqual({
      kind: 'buttons',
      body: 'Pick one',
      buttons: [{ id: 'quick_reply_1', title: 'One' }],
    })
  })

  it('rejects unknown send kinds', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    await expect(
      ctx.manager.send('acc-1', {
        accountId: 'acc-1',
        kind: 'carrier-pigeon',
      } as never)
    ).rejects.toMatchObject({ code: 'bad_request' })
  })
})

describe('SessionManager.status', () => {
  it('returns the live session snapshot when loaded', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const snapshot = await ctx.manager.status('acc-1')
    expect(snapshot.status).toBe('pairing')
  })

  it('reads persisted state when no session is loaded', async () => {
    const ctx = setup({
      tables: {
        whatsapp_sessions: [
          {
            account_id: 'acc-1',
            status: 'connected',
            me_jid: '1555@s.whatsapp.net',
            phone_e164: '+1555',
            push_name: 'Shop',
            lock_owner: 'worker-a',
          },
        ],
      },
    })
    const snapshot = await ctx.manager.status('acc-1')
    expect(snapshot).toMatchObject({
      accountId: 'acc-1',
      status: 'connected',
      meJid: '1555@s.whatsapp.net',
      phoneE164: '+1555',
      pushName: 'Shop',
      workerId: 'worker-a',
      qr: null,
    })
  })

  it('defaults to disconnected when no row exists', async () => {
    const ctx = setup()
    const snapshot = await ctx.manager.status('acc-1')
    expect(snapshot).toMatchObject({
      accountId: 'acc-1',
      status: 'disconnected',
      qr: null,
    })
  })
})

describe('SessionManager.resumeAll', () => {
  it('resumes connected baileys sessions, skips others and marks missing auth', async () => {
    const ctx = setup({
      tables: {
        whatsapp_config: [
          { account_id: 'acc-1', user_id: 'owner-1' },
          { account_id: 'acc-3', user_id: 'owner-1' },
          { account_id: 'acc-4', user_id: 'owner-1' },
        ],
        whatsapp_sessions: [
          { account_id: 'acc-1', status: 'connected' },
          { account_id: 'acc-2', status: 'reconnecting' },
          { account_id: 'acc-3', status: 'connecting' },
          { account_id: 'acc-4', status: 'connected' },
        ],
      },
      authHas: (accountId) => accountId !== 'acc-3',
      rpc: (name, args) => {
        if (name === 'claim_whatsapp_session') {
          return { data: args.p_account_id !== 'acc-4' }
        }
        return { data: null }
      },
    })
    const resumed = await ctx.manager.resumeAll()
    expect(resumed).toBe(1)
    expect(ctx.sessions.has('acc-1')).toBe(true)
    expect(ctx.sessions.has('acc-2')).toBe(false)
    expect(ctx.sessions.has('acc-3')).toBe(false)
    expect(ctx.sessions.has('acc-4')).toBe(false)
    expect(ctx.db.upserts).toContainEqual({
      table: 'whatsapp_sessions',
      onConflict: 'account_id',
      payload: expect.objectContaining({
        account_id: 'acc-3',
        status: 'logged_out',
        last_error: expect.stringContaining('Auth state is missing'),
      }),
    })
    const warnLines = ctx.lines.filter((line) => line.includes('session resume skipped'))
    expect(warnLines.join('\n')).toContain('acc-4')
  })
})

describe('SessionManager heartbeat and shutdown', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('renews held leases and stops sessions whose lease was lost', async () => {
    vi.useFakeTimers()
    const renewCalls: Array<Record<string, unknown>> = []
    const ctx = setup({
      rpc: (name, args) => {
        if (name === 'claim_whatsapp_session') return { data: true }
        if (name === 'renew_whatsapp_session_lease') {
          renewCalls.push(args)
          return { data: false }
        }
        return { data: null }
      },
    })
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    ctx.manager.startHeartbeat()
    ctx.manager.startHeartbeat()
    await vi.advanceTimersByTimeAsync(1000)
    expect(renewCalls).toEqual([
      { p_account_id: 'acc-1', p_owner: 'worker-test', p_lease_seconds: 90 },
    ])
    expect(session.stop).toHaveBeenCalledTimes(1)
    expect(ctx.manager.sessionCount()).toBe(0)
    await ctx.manager.stopAll()
  })

  it('does not overlap lease renewals while a previous renewal is in flight', async () => {
    vi.useFakeTimers()
    const pending: Array<() => void> = []
    let renewCalls = 0
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session') return { data: true }
        if (name === 'renew_whatsapp_session_lease') {
          renewCalls += 1
          if (renewCalls === 1) {
            return new Promise((resolve) => {
              pending.push(() => resolve({ data: true }))
            })
          }
          return { data: true }
        }
        return { data: null }
      },
    })
    await ctx.manager.connect('acc-1')
    ctx.manager.startHeartbeat()
    await vi.advanceTimersByTimeAsync(1000)
    expect(renewCalls).toBe(1)
    // Two more heartbeat ticks while the first renewal is still pending:
    // no stacked renewal calls.
    await vi.advanceTimersByTimeAsync(2000)
    expect(renewCalls).toBe(1)
    pending[0]()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(renewCalls).toBe(2)
    expect(ctx.manager.sessionCount()).toBe(1)
    await ctx.manager.stopAll()
  })

  it('keeps sessions alive while the lease renews', async () => {
    vi.useFakeTimers()
    let renewals = 0
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session') return { data: true }
        if (name === 'renew_whatsapp_session_lease') {
          renewals += 1
          return { data: true }
        }
        return { data: null }
      },
    })
    await ctx.manager.connect('acc-1')
    ctx.manager.startHeartbeat()
    await vi.advanceTimersByTimeAsync(3000)
    expect(renewals).toBe(3)
    expect(ctx.manager.sessionCount()).toBe(1)
    await ctx.manager.stopAll()
  })

  it('stopAll stops sessions in parallel rather than one after another', async () => {
    const ctx = setup({
      tables: {
        whatsapp_config: [
          { account_id: 'acc-1', user_id: 'owner-1' },
          { account_id: 'acc-2', user_id: 'owner-1' },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    await ctx.manager.connect('acc-2')
    const resolvers: Array<() => void> = []
    for (const id of ['acc-1', 'acc-2']) {
      ctx.sessions.get(id)!.stop.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvers.push(resolve)
          })
      )
    }
    const stopping = ctx.manager.stopAll()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Both sessions must be draining before either one finishes: a
    // sequential loop would only have called the first session's stop.
    expect(ctx.sessions.get('acc-1')!.stop).toHaveBeenCalledTimes(1)
    expect(ctx.sessions.get('acc-2')!.stop).toHaveBeenCalledTimes(1)
    expect(resolvers).toHaveLength(2)
    for (const resolve of resolvers) resolve()
    await stopping
  })

  it('stopAll stops every session and releases its lease', async () => {
    const ctx = setup({
      tables: {
        whatsapp_config: [
          { account_id: 'acc-1', user_id: 'owner-1' },
          { account_id: 'acc-2', user_id: 'owner-1' },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    await ctx.manager.connect('acc-2')
    await ctx.manager.stopAll()
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(ctx.sessions.get('acc-1')!.stop).toHaveBeenCalledTimes(1)
    expect(ctx.sessions.get('acc-2')!.stop).toHaveBeenCalledTimes(1)
    const releases = ctx.db.rpcCalls.filter(
      (c) => c.name === 'release_whatsapp_session_lock'
    )
    expect(releases.map((c) => c.args.p_account_id).sort()).toEqual(['acc-1', 'acc-2'])
    await ctx.manager.stopAll()
    const releasesAfter = ctx.db.rpcCalls.filter(
      (c) => c.name === 'release_whatsapp_session_lock'
    )
    expect(releasesAfter).toHaveLength(2)
  })

  it('releases the lease and stops a session that reached a terminal status', async () => {
    vi.useFakeTimers()
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'logged_out'
    ctx.manager.startHeartbeat()
    await vi.advanceTimersByTimeAsync(1000)
    expect(
      ctx.db.rpcCalls.filter((c) => c.name === 'renew_whatsapp_session_lease')
    ).toHaveLength(0)
    expect(session.stop).toHaveBeenCalledTimes(1)
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'release_whatsapp_session_lock',
      args: { p_account_id: 'acc-1', p_owner: 'worker-test' },
    })
    await ctx.manager.stopAll()
  })

  it('retries a session skipped at boot once the lease is free', async () => {
    vi.useFakeTimers()
    let leaseFree = false
    const ctx = setup({
      tables: {
        whatsapp_config: [
          { account_id: 'acc-1', user_id: 'owner-1' },
        ],
        whatsapp_sessions: [{ account_id: 'acc-1', status: 'connected' }],
      },
      rpc: (name) => {
        if (name === 'claim_whatsapp_session') return { data: leaseFree }
        if (name === 'renew_whatsapp_session_lease') return { data: true }
        return { data: null }
      },
    })

    expect(await ctx.manager.resumeAll()).toBe(0)
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(ctx.lines.join('\n')).toContain('session resume skipped')

    ctx.manager.startHeartbeat()
    leaseFree = true
    await vi.advanceTimersByTimeAsync(15_000)

    expect(ctx.manager.sessionCount()).toBe(1)
    expect(ctx.sessions.get('acc-1')!.start).toHaveBeenCalledTimes(1)
    await ctx.manager.stopAll()
  })
})

describe('SessionManager concurrency and reconciliation', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('serializes concurrent connects for the same account into one socket', async () => {
    const ctx = setup()
    const [first, second] = await Promise.all([
      ctx.manager.connect('acc-1'),
      ctx.manager.connect('acc-1'),
    ])
    expect(first.status).toBe('pairing')
    expect(second.status).toBe('pairing')
    expect(ctx.sessionFactory).toHaveBeenCalledTimes(1)
    expect(ctx.sessions.get('acc-1')!.start).toHaveBeenCalledTimes(1)
    expect(
      ctx.db.rpcCalls.filter((c) => c.name === 'claim_whatsapp_session')
    ).toHaveLength(1)
  })

  it('resumes a session that was pairing before restart without requiring paired auth', async () => {
    const ctx = setup({
      tables: {
        whatsapp_config: [
          { account_id: 'acc-1', user_id: 'owner-1' },
        ],
        whatsapp_sessions: [{ account_id: 'acc-1', status: 'pairing' }],
      },
      authHas: () => false,
    })
    expect(await ctx.manager.resumeAll()).toBe(1)
    expect(ctx.sessions.has('acc-1')).toBe(true)
    expect(
      ctx.db.upserts.some(
        (u) => u.table === 'whatsapp_sessions' && u.payload.status === 'logged_out'
      )
    ).toBe(false)
  })

  it('removes a terminal session and releases its lease via onTerminal', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    const onTerminal = ctx.sessionDeps[0].onTerminal as () => Promise<void>
    await onTerminal()
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(session.stop).toHaveBeenCalled()
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'release_whatsapp_session_lock',
      args: { p_account_id: 'acc-1', p_owner: 'worker-test' },
    })
  })

  it('stops a local session when the account config is removed', async () => {
    const ctx = setup()
    await ctx.manager.connect('acc-1')
    const session = ctx.sessions.get('acc-1')!
    session.status = 'connected'
    ctx.db.tables.whatsapp_config.length = 0

    await ctx.manager.reconcile()

    expect(session.stop).toHaveBeenCalledTimes(1)
    expect(ctx.manager.sessionCount()).toBe(0)
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'release_whatsapp_session_lock',
      args: { p_account_id: 'acc-1', p_owner: 'worker-test' },
    })
    expect(ctx.db.updates).toContainEqual({
      table: 'whatsapp_sessions',
      patch: expect.objectContaining({ status: 'disconnected' }),
      filters: [['account_id', 'acc-1']],
    })
    expect(
      ctx.db.updates.filter((u) => u.table === 'whatsapp_config')
    ).toHaveLength(0)
  })

  it('resumes a DB session that is not held locally', async () => {
    const ctx = setup({
      tables: {
        whatsapp_config: [
          { account_id: 'acc-1', user_id: 'owner-1' },
        ],
        whatsapp_sessions: [{ account_id: 'acc-1', status: 'reconnecting' }],
      },
    })
    expect(await ctx.manager.reconcile()).toBe(1)
    expect(ctx.sessions.has('acc-1')).toBe(true)
  })
})

describe('SessionManager.applyLidMapping', () => {
  const LID = '998877665544@lid'
  const PN = '15551230000@s.whatsapp.net'

  it('backfills the PN JID and phone on a contact keyed by LID', async () => {
    const ctx = setup({
      tables: {
        contacts: [
          {
            id: 'c-lid',
            account_id: 'acc-1',
            phone: '',
            phone_normalized: '',
            wa_lid: LID,
            wa_jid: null,
          },
        ],
      },
    })
    await ctx.manager.applyLidMapping('acc-1', {
      lid: '998877665544:2@lid',
      pn: '15551230000:1@s.whatsapp.net',
    })
    expect(ctx.db.updates).toContainEqual({
      table: 'contacts',
      patch: expect.objectContaining({ wa_jid: PN, phone: '15551230000' }),
      filters: [
        ['id', 'c-lid'],
        ['account_id', 'acc-1'],
      ],
    })
  })

  it('backfills the LID on a contact keyed by PN JID', async () => {
    const ctx = setup({
      tables: {
        contacts: [
          {
            id: 'c-jid',
            account_id: 'acc-1',
            phone: '15551230000',
            phone_normalized: '15551230000',
            wa_jid: PN,
            wa_lid: null,
          },
        ],
      },
    })
    await ctx.manager.applyLidMapping('acc-1', { lid: LID, pn: PN })
    expect(ctx.db.updates).toContainEqual({
      table: 'contacts',
      patch: expect.objectContaining({ wa_lid: LID }),
      filters: [
        ['id', 'c-jid'],
        ['account_id', 'acc-1'],
      ],
    })
  })

  it('backfills both JIDs on a contact matched by phone', async () => {
    const ctx = setup({
      tables: {
        contacts: [
          {
            id: 'c-phone',
            account_id: 'acc-1',
            phone: '+1 (555) 123-0000',
            phone_normalized: '15551230000',
            wa_jid: null,
            wa_lid: null,
          },
        ],
      },
    })
    await ctx.manager.applyLidMapping('acc-1', { lid: LID, pn: PN })
    expect(ctx.db.updates).toContainEqual({
      table: 'contacts',
      patch: expect.objectContaining({ wa_lid: LID, wa_jid: PN }),
      filters: [
        ['id', 'c-phone'],
        ['account_id', 'acc-1'],
      ],
    })
  })

  it('persists the LID/PN mapping even when no contact exists yet', async () => {
    const ctx = setup({ tables: { contacts: [] } })
    await ctx.manager.applyLidMapping('acc-1', { lid: LID, pn: PN })
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'record_contact_lid_mapping',
      args: { p_account_id: 'acc-1', p_lid: LID, p_pn: PN },
    })
    expect(ctx.db.updates).toHaveLength(0)
  })

  it('merges a LID contact into the older phone contact when the mapping links them', async () => {
    const ctx = setup({
      tables: {
        contacts: [
          {
            id: 'c-phone',
            account_id: 'acc-1',
            phone: '15551230000',
            phone_normalized: '15551230000',
            wa_jid: PN,
            wa_lid: null,
            created_at: '2027-01-01T00:00:00.000Z',
          },
          {
            id: 'c-lid',
            account_id: 'acc-1',
            phone: '',
            phone_normalized: '',
            wa_jid: null,
            wa_lid: LID,
            created_at: '2027-01-02T00:00:00.000Z',
          },
        ],
      },
      rpc: (name, args) => {
        if (name === 'merge_contacts') {
          return { data: { merged: true, ...args } }
        }
        return { data: null }
      },
    })
    await ctx.manager.applyLidMapping('acc-1', { lid: LID, pn: PN })
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'merge_contacts',
      args: {
        p_account_id: 'acc-1',
        p_survivor_id: 'c-phone',
        p_loser_id: 'c-lid',
      },
    })
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'record_contact_lid_mapping',
      args: { p_account_id: 'acc-1', p_lid: LID, p_pn: PN },
    })
    expect(ctx.db.updates).toContainEqual({
      table: 'contacts',
      patch: expect.objectContaining({ wa_lid: LID }),
      filters: [
        ['id', 'c-phone'],
        ['account_id', 'acc-1'],
      ],
    })
  })

  it('backfills the survivor when the merge RPC fails', async () => {
    const ctx = setup({
      tables: {
        contacts: [
          {
            id: 'c-phone',
            account_id: 'acc-1',
            phone: '15551230000',
            phone_normalized: '15551230000',
            wa_jid: null,
            wa_lid: null,
            created_at: '2027-01-01T00:00:00.000Z',
          },
          {
            id: 'c-lid',
            account_id: 'acc-1',
            phone: '',
            phone_normalized: '',
            wa_jid: null,
            wa_lid: LID,
            created_at: '2027-01-02T00:00:00.000Z',
          },
        ],
      },
      rpc: (name) => {
        if (name === 'merge_contacts') return { error: { message: 'boom' } }
        return { data: null }
      },
    })
    await ctx.manager.applyLidMapping('acc-1', { lid: LID, pn: PN })
    expect(ctx.db.updates).toContainEqual({
      table: 'contacts',
      patch: expect.objectContaining({ wa_lid: LID, wa_jid: PN }),
      filters: [
        ['id', 'c-phone'],
        ['account_id', 'acc-1'],
      ],
    })
    expect(ctx.lines.some((line) => line.includes('merging contacts from lid mapping failed'))).toBe(true)
  })

  it('ignores mappings that are not a LID/PN pair', async () => {
    const ctx = setup({
      tables: {
        contacts: [
          {
            id: 'c-1',
            account_id: 'acc-1',
            phone: '15551230000',
            phone_normalized: '15551230000',
            wa_lid: LID,
            wa_jid: PN,
          },
        ],
      },
    })
    await ctx.manager.applyLidMapping('acc-1', { lid: LID, pn: LID })
    expect(ctx.db.updates).toHaveLength(0)
  })
})


describe('SessionManager last interactive prompt lookup', () => {
  it('finds the latest outbound interactive payload for a chat JID', async () => {
    const payload = {
      kind: 'buttons',
      body: 'Pick one',
      buttons: [{ id: 'home', title: 'Home' }],
    }
    const ctx = setup({
      tables: {
        contacts: [
          { id: 'contact-1', account_id: 'acc-1', wa_jid: '15551230000@s.whatsapp.net' },
        ],
        conversations: [
          { id: 'conv-1', account_id: 'acc-1', contact_id: 'contact-1' },
        ],
        messages: [
          {
            id: 'msg-1',
            conversation_id: 'conv-1',
            interactive_payload: payload,
            created_at: '2027-01-01T00:00:00.000Z',
          },
        ],
      },
    })
    await ctx.manager.connect('acc-1')
    const lookup = ctx.sessionDeps[0].lookupLastInteractivePrompt as (
      accountId: string,
      jid: string
    ) => Promise<unknown>
    await expect(lookup('acc-1', '15551230000@s.whatsapp.net')).resolves.toEqual(payload)
  })
})

describe('SessionManager auth lookup failures', () => {
  it('does not mark a session logged_out when auth lookup errors', async () => {
    const ctx = setup({
      tables: {
        whatsapp_sessions: [
          { account_id: 'acc-1', status: 'connected' },
        ],
      },
      authHas: () => {
        throw new Error('keyring unavailable')
      },
    })
    await ctx.manager.reconcile()
    expect(ctx.sessions.has('acc-1')).toBe(false)
    expect(
      ctx.db.upserts.some(
        (u) => u.table === 'whatsapp_sessions' && u.payload.status === 'logged_out'
      )
    ).toBe(false)
    expect(ctx.lines.join('\n')).toContain('session reconcile skipped')
  })
})
