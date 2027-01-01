import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WASocket } from 'baileys'

const h = vi.hoisted(() => ({
  pipeline: {
    processInboundEvent: vi.fn<(db: unknown, event: unknown) => Promise<void>>(
      async () => {}
    ),
  },
  adminDb: { marker: 'admin-db' },
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => h.adminDb,
}))
vi.mock('@/lib/whatsapp/inbound-pipeline', () => h.pipeline)

import { POST as eventsPost } from '../src/app/api/internal/whatsapp/events/route'
import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import type { MessageTemplate } from '../src/types'
import { createBaileysTransport, BaileysTransportError } from '../src/lib/whatsapp/transport-baileys'
import { createMetaTransport } from '../src/lib/whatsapp/transport-meta'
import type { WorkerAuthStore } from './auth-store'
import { createHttpEventSink } from './event-forwarder'
import { createInternalServer } from './internal-server'
import { createLogger } from './logger'
import { OutboundQueueConsumer, type OutboundQueueRow } from './outbound-queue'
import { TokenBucketPacer } from './pacer'
import { SessionManager } from './session-manager'
import {
  createFakeSupabase,
  makeTestConfig,
  type Row,
  type RpcResult,
} from './test-helpers'

const SECRET = 'integration-worker-secret-0123456789'
const ACCOUNT = 'acc-1'
const CUSTOMER_JID = '15551230000@s.whatsapp.net'
const CUSTOMER_LID = '998877665544@lid'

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
  user: Record<string, unknown> | undefined = {
    id: '15550001111:1@s.whatsapp.net',
    lid: '998800001111@lid',
    name: 'Shop',
  }
  status = 'idle'
  authState = { creds: { platform: 'android' }, keys: {} }
  seq = 0
  connect = vi.fn(async () => {
    this.status = 'open'
  })
  disconnect = vi.fn(async () => {})
  end = vi.fn(async () => {
    this.status = 'destroyed'
  })
  logout = vi.fn(async () => {})
  sendMessage = vi.fn<(jid: string, content: unknown) => Promise<unknown>>(
    async (jid) => {
      this.seq += 1
      return {
        key: { remoteJid: jid, id: `OUT-${this.seq}`, fromMe: true },
        messageTimestamp: 1_700_000_200 + this.seq,
      }
    }
  )
  sendPresenceUpdate = vi.fn(async () => {})
  updateMediaMessage = vi.fn(async (msg: unknown) => msg)
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const originalEnv = {
  secret: process.env.WHATSAPP_WORKER_SECRET,
  url: process.env.WHATSAPP_WORKER_URL,
}

beforeAll(() => {
  process.env.WHATSAPP_WORKER_SECRET = SECRET
})

afterAll(() => {
  if (originalEnv.secret === undefined) delete process.env.WHATSAPP_WORKER_SECRET
  else process.env.WHATSAPP_WORKER_SECRET = originalEnv.secret
  if (originalEnv.url === undefined) delete process.env.WHATSAPP_WORKER_URL
  else process.env.WHATSAPP_WORKER_URL = originalEnv.url
})

function fakeAuthStore(): WorkerAuthStore {
  return {
    backend: 'postgres',
    open: vi.fn(async () => ({
      state: { creds: { platform: 'android' }, keys: {} } as never,
      saveCreds: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    })),
    has: vi.fn(async () => true),
    clear: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

const INTERACTIVE_PAYLOAD = {
  kind: 'buttons' as const,
  body: 'Pick one',
  buttons: [
    { id: 'home', title: 'Home' },
    { id: 'work', title: 'Work' },
  ],
}

interface HarnessOptions {
  tables?: Record<string, Row[]>
  rpc?: (name: string, args: Record<string, unknown>) => RpcResult | null
  outboundMedia?: {
    buffer: Buffer
    mimetype: string
    fileName: string | null
  }
}

async function createHarness(options: HarnessOptions = {}) {
  const tables: Record<string, Row[]> = {
    whatsapp_config: [
      {
        account_id: ACCOUNT,
        provider: 'baileys',
        user_id: 'owner-1',
        status: 'disconnected',
      },
    ],
    whatsapp_sessions: [],
    messages: [
      {
        id: 'msg-fallback',
        message_id: 'FALLBACK-1',
        conversation_id: 'conv-1',
        'conversations.account_id': ACCOUNT,
        interactive_payload: INTERACTIVE_PAYLOAD,
      },
      {
        id: 'msg-text',
        message_id: 'IN-TEXT',
        conversation_id: 'conv-1',
        'conversations.account_id': ACCOUNT,
      },
    ],
    conversations: [
      {
        id: 'conv-1',
        account_id: ACCOUNT,
        contact: { phone: '15551230000', wa_jid: null, wa_lid: null },
      },
    ],
    ...options.tables,
  }
  let dbRef: ReturnType<typeof createFakeSupabase> | null = null
  const db = createFakeSupabase({
    tables,
    rpc: (name, args) => {
      if (options.rpc) {
        const custom = options.rpc(name, args)
        if (custom) return custom
      }
      if (name === 'claim_whatsapp_session') return { data: true }
      if (name === 'renew_whatsapp_session_lease') return { data: true }
      if (
        name === 'complete_whatsapp_outbound_queue' ||
        name === 'defer_whatsapp_outbound_queue' ||
        name === 'renew_whatsapp_outbound_queue_lease'
      ) {
        return { data: true }
      }
      if (name === 'complete_whatsapp_outbound_queue_broadcast') {
        const recipient = (dbRef?.tables.broadcast_recipients ?? []).find(
          (r) =>
            r.id === args.p_recipient_id && r.broadcast_id === args.p_broadcast_id
        )
        if (recipient && args.p_recipient_status === 'sent') {
          recipient.status = 'sent'
          recipient.sent_at = '2023-11-14T22:13:20.000Z'
          const result = args.p_result as {
            providerMessageId?: string
            parts?: Array<{ providerMessageId?: string }>
          } | null
          recipient.whatsapp_message_id = result?.providerMessageId ?? null
          if (Array.isArray(result?.parts) && result.parts.length > 1) {
            recipient.whatsapp_message_ids = result.parts
              .map((part) => part.providerMessageId)
              .filter(Boolean)
          }
          recipient.error_message = null
        } else if (recipient && args.p_recipient_status === 'failed') {
          recipient.status = 'failed'
          recipient.error_message = args.p_error ?? null
        }
        return { data: true }
      }
      return { data: null }
    },
  })
  dbRef = db
  const sock = new FakeSocket()
  const lines: string[] = []
  const logger = createLogger('integration', {
    sink: (line) => lines.push(line),
    level: 'debug',
  })
  const uploads: Array<{ bucket: string; path: string; contentType: string }> = []
  const inboundMediaStorage = {
    from(bucket: string) {
      return {
        upload: async (
          path: string,
          _body: Uint8Array | Buffer,
          uploadOptions: { contentType: string }
        ) => {
          uploads.push({ bucket, path, contentType: uploadOptions.contentType })
          return { error: null }
        },
      }
    },
  }
  const loadOutboundMedia = vi.fn(
    async ({ kind }: { accountId: string; link: string; kind: string }) => ({
      buffer:
        options.outboundMedia?.buffer ?? Buffer.from(`${kind}-bytes`),
      mimetype:
        options.outboundMedia?.mimetype ??
        (kind === 'image'
          ? 'image/jpeg'
          : kind === 'video'
            ? 'video/mp4'
            : kind === 'audio'
              ? 'audio/ogg'
              : 'application/pdf'),
      fileName:
        options.outboundMedia?.fileName ??
        (kind === 'document' ? 'file.pdf' : null),
      source: 'storage' as const,
    })
  )

  const sink = createHttpEventSink({
    appUrl: 'http://app.test',
    secret: SECRET,
    logger: logger.child('events'),
    maxAttempts: 2,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      return eventsPost(
        new Request(String(url), {
          method: init?.method ?? 'POST',
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: init?.body as string,
        })
      )
    }) as unknown as typeof fetch,
    sleep: async () => {},
  })

  const manager = new SessionManager({
    config: makeTestConfig(),
    supabase: db.client,
    authStore: fakeAuthStore(),
    logger: logger.child('manager'),
    publishEvents: (batch) => sink.enqueue(batch),
    makeSocket: () => sock as unknown as WASocket,
    now: () => 1_700_000_000_000,
    inboundMediaStorage,
    downloadInboundMedia: async (msg, context) => {
      await context.reuploadRequest(msg)
      return Buffer.from('image-bytes')
    },
    loadOutboundMedia,
  })
  await manager.connect(ACCOUNT)
  sock.ev.emit('connection.update', { connection: 'open' })
  await flushMicrotasks()
  return { db, sock, manager, sink, logger, lines, uploads, loadOutboundMedia }
}

describe('end-to-end inbound: Baileys events → normalizer → HTTP sink → internal route → pipeline', () => {
  beforeEach(() => {
    h.pipeline.processInboundEvent.mockReset()
    h.pipeline.processInboundEvent.mockResolvedValue(undefined)
  })

  it('delivers text, media, interactive, numbered reply, reaction and status events', async () => {
    const ctx = await createHarness()
    const processed = () => h.pipeline.processInboundEvent.mock.calls.length
    expect(ctx.manager.sessionCount()).toBe(1)

    ctx.sock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: CUSTOMER_JID, fromMe: false, id: 'IN-TEXT' },
          messageTimestamp: 1_700_000_050,
          pushName: 'Ada',
          message: { conversation: 'Hello' },
        },
        {
          key: { remoteJid: CUSTOMER_JID, fromMe: false, id: 'IN-IMG' },
          messageTimestamp: 1_700_000_100,
          pushName: 'Ada',
          message: {
            imageMessage: {
              mimetype: 'image/jpeg',
              caption: 'Look',
              fileLength: 11,
            },
          },
        },
        {
          key: { remoteJid: CUSTOMER_JID, fromMe: false, id: 'IN-BTN' },
          messageTimestamp: 1_700_000_110,
          message: {
            buttonsResponseMessage: {
              selectedButtonId: 'yes',
              selectedDisplayText: 'Yes',
            },
          },
        },
        {
          key: { remoteJid: CUSTOMER_JID, fromMe: false, id: 'IN-NUM' },
          messageTimestamp: 1_700_000_120,
          message: {
            extendedTextMessage: {
              text: '2',
              contextInfo: { stanzaId: 'FALLBACK-1' },
            },
          },
        },
      ],
    })
    ctx.sock.ev.emit('messages.reaction', [
      {
        key: { remoteJid: CUSTOMER_JID, id: 'IN-TEXT', fromMe: false },
        reaction: {
          key: { remoteJid: CUSTOMER_JID, id: 'REACT-1', fromMe: false },
          text: '👍',
        },
      },
    ])
    ctx.sock.ev.emit('messages.update', [
      {
        key: { remoteJid: CUSTOMER_JID, id: 'OUT-1', fromMe: true },
        update: { status: 0, messageStubParameters: ['463', 'timelock'] },
      },
    ])
    ctx.sock.ev.emit('message-receipt.update', [
      {
        key: { remoteJid: CUSTOMER_JID, id: 'OUT-1', fromMe: true },
        receipt: { readTimestamp: 1_700_000_300 },
      },
    ])

    await waitFor(() => processed() >= 7)

    const events = h.pipeline.processInboundEvent.mock.calls.map(
      (call) => call[1] as NormalizedInboundEvent
    )
    const messageEvents = events.filter((e) => e.kind === 'message')
    const textEvent = messageEvents.find((e) => e.providerMessageId === 'IN-TEXT')!
    expect(textEvent).toMatchObject({
      kind: 'message',
      provider: 'baileys',
      accountId: ACCOUNT,
      configOwnerUserId: 'owner-1',
      contentType: 'text',
      rawType: 'text',
      contentText: 'Hello',
      mediaUrl: null,
      providerMessageKey: { remoteJid: CUSTOMER_JID, id: 'IN-TEXT', fromMe: false },
    })
    expect(textEvent.identity).toMatchObject({
      phone: '15551230000',
      jid: CUSTOMER_JID,
      name: 'Ada',
    })

    const imageEvent = messageEvents.find((e) => e.providerMessageId === 'IN-IMG')!
    expect(imageEvent).toMatchObject({
      contentType: 'image',
      rawType: 'image',
      contentText: 'Look',
      mediaType: 'image/jpeg',
      mediaUrl: `/api/media/chat-media/account-${ACCOUNT}/inbound/IN-IMG-image-1700000100.jpg`,
      errorCode: null,
    })
    expect(ctx.uploads).toEqual([
      {
        bucket: 'chat-media',
        path: `account-${ACCOUNT}/inbound/IN-IMG-image-1700000100.jpg`,
        contentType: 'image/jpeg',
      },
    ])
    expect(ctx.sock.updateMediaMessage).toHaveBeenCalledTimes(1)

    const buttonEvent = messageEvents.find((e) => e.providerMessageId === 'IN-BTN')!
    expect(buttonEvent).toMatchObject({
      contentType: 'interactive',
      rawType: 'interactive',
      interactiveReplyId: 'yes',
      contentText: 'Yes',
    })

    const numberedEvent = messageEvents.find((e) => e.providerMessageId === 'IN-NUM')!
    expect(numberedEvent).toMatchObject({
      contentType: 'interactive',
      interactiveReplyId: 'work',
      contentText: 'Work',
      replyToProviderMessageId: 'FALLBACK-1',
    })

    const reactionEvent = events.find((e) => e.kind === 'reaction')!
    expect(reactionEvent).toMatchObject({
      kind: 'reaction',
      provider: 'baileys',
      accountId: ACCOUNT,
      targetProviderMessageId: 'IN-TEXT',
      emoji: '👍',
    })

    const statusEvents = events.filter((e) => e.kind === 'status')
    expect(statusEvents).toHaveLength(2)
    expect(statusEvents[0]).toMatchObject({
      kind: 'status',
      provider: 'baileys',
      accountId: ACCOUNT,
      providerMessageId: 'OUT-1',
      status: 'failed',
      failure: { code: 463, title: 'New chats restricted' },
    })
    expect(statusEvents[1]).toMatchObject({
      providerMessageId: 'OUT-1',
      status: 'read',
    })
  })
})

describe('end-to-end outbound: transport-baileys → worker RPC → session → socket', () => {
  let ctx: Awaited<ReturnType<typeof createHarness>>
  let server: ReturnType<typeof createInternalServer>

  beforeEach(async () => {
    ctx = await createHarness()
    server = createInternalServer({
      manager: ctx.manager,
      commandConsumer: { runCommand: vi.fn() } as never,
      logger: ctx.logger.child('http'),
      secret: SECRET,
      workerId: 'worker-test',
      authStore: 'postgres',
      embedded: false,
      host: '127.0.0.1',
      port: 0,
      now: () => 1_700_000_000_000,
    })
    const address = await server.start()
    process.env.WHATSAPP_WORKER_URL = `http://127.0.0.1:${address.port}`
    process.env.WHATSAPP_WORKER_SECRET = SECRET
  })

  afterEach(async () => {
    await server.stop()
    await ctx.manager.stopAll()
  })

  it('sends text, media, template, interactive, reaction and typing through the real RPC', async () => {
    const transport = createBaileysTransport({ accountId: ACCOUNT })
    const contextKey = { remoteJid: CUSTOMER_JID, id: 'IN-TEXT', fromMe: false }

    const text = await transport.sendText({
      to: '15551230000',
      text: 'Hi back',
      contextKey,
    })
    expect(text.providerMessageId).toBe('OUT-1')
    expect(ctx.sock.sendMessage).toHaveBeenNthCalledWith(1, CUSTOMER_JID, {
      text: 'Hi back',
      contextInfo: {
        stanzaId: 'IN-TEXT',
        participant: CUSTOMER_JID,
      },
    })

    const media = await transport.sendMedia({
      to: '15551230000',
      accountId: ACCOUNT,
      kind: 'document',
      link: `/api/media/chat-media/account-${ACCOUNT}/inbound/invoice.pdf`,
      caption: 'Invoice',
      filename: 'invoice.pdf',
    })
    expect(media.providerMessageId).toBe('OUT-2')
    const mediaContent = ctx.sock.sendMessage.mock.calls[1][1] as Record<string, unknown>
    expect(Buffer.isBuffer(mediaContent.document)).toBe(true)
    expect(mediaContent).toMatchObject({
      mimetype: 'application/pdf',
      fileName: 'invoice.pdf',
      caption: 'Invoice',
    })
    expect(ctx.loadOutboundMedia).toHaveBeenCalledWith({
      accountId: ACCOUNT,
      link: `/api/media/chat-media/account-${ACCOUNT}/inbound/invoice.pdf`,
      kind: 'document',
    })

    const template: MessageTemplate = {
      id: 'tpl-1',
      user_id: 'user-1',
      name: 'pick',
      category: 'Utility',
      language: 'en_US',
      body_text: 'Pick one',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Home' },
        { type: 'QUICK_REPLY', text: 'Work' },
      ],
      created_at: '2027-01-01T00:00:00Z',
    }
    const tpl = await transport.sendTemplate({
      to: '15551230000',
      accountId: ACCOUNT,
      templateName: 'pick',
      language: 'en_US',
      template,
      contextKey,
    })
    expect(tpl.providerMessageId).toBe('OUT-3')
    const tplContent = ctx.sock.sendMessage.mock.calls[2][1] as Record<string, unknown>
    expect(tplContent.replyButtons).toMatchObject({
      body: 'Pick one',
      buttons: [
        { id: 'quick_reply_1', text: 'Home' },
        { id: 'quick_reply_2', text: 'Work' },
      ],
    })
    expect(tplContent.contextInfo).toEqual({
      stanzaId: 'IN-TEXT',
      participant: CUSTOMER_JID,
    })

    const buttons = await transport.sendInteractiveButtons({
      to: '15551230000',
      bodyText: 'Confirm?',
      headerText: 'Order',
      footerText: 'Acme',
      buttons: [
        { id: 'yes', title: 'Yes' },
        { id: 'no', title: 'No' },
      ],
    })
    expect(buttons.providerMessageId).toBe('OUT-4')
    expect(ctx.sock.sendMessage.mock.calls[3][1]).toMatchObject({
      replyButtons: {
        body: 'Confirm?',
        header: { title: 'Order' },
        footer: 'Acme',
      },
    })

    const list = await transport.sendInteractiveList({
      to: '15551230000',
      bodyText: 'Pick a plan',
      buttonLabel: 'Plans',
      sections: [
        {
          title: 'Plans',
          rows: [{ id: 'pro', title: 'Pro', description: 'Everything' }],
        },
      ],
    })
    expect(list.providerMessageId).toBe('OUT-5')
    expect(ctx.sock.sendMessage.mock.calls[4][1]).toMatchObject({
      list: {
        body: 'Pick a plan',
        buttonText: 'Plans',
      },
    })

    const targetKey = { remoteJid: CUSTOMER_JID, id: 'IN-TEXT', fromMe: false }
    const reaction = await transport.sendReaction({
      to: '15551230000',
      targetMessageId: 'IN-TEXT',
      emoji: '❤️',
      targetKey,
    })
    expect(reaction.providerMessageId).toBe('OUT-6')
    expect(ctx.sock.sendMessage.mock.calls[5][1]).toEqual({
      react: {
        text: '❤️',
        key: {
          remoteJid: CUSTOMER_JID,
          id: 'IN-TEXT',
          fromMe: false,
        },
      },
    })

    await transport.sendTyping({ messageId: 'IN-TEXT' })
    expect(ctx.sock.sendPresenceUpdate).toHaveBeenCalledWith(
      'composing',
      CUSTOMER_JID
    )
  })

  it('falls back to numbered text when the native interactive send fails', async () => {
    const transport = createBaileysTransport({ accountId: ACCOUNT })
    ctx.sock.sendMessage
      .mockRejectedValueOnce(new Error('interactive not supported'))
      .mockResolvedValueOnce({
        key: { remoteJid: CUSTOMER_JID, id: 'FALLBACK-OUT-1', fromMe: true },
        messageTimestamp: 1_700_000_250,
      })
    const result = await transport.sendInteractiveButtons({
      to: '15551230000',
      bodyText: 'Confirm?',
      buttons: [
        { id: 'yes', title: 'Yes' },
        { id: 'no', title: 'No' },
      ],
    })
    expect(result.providerMessageId).toBe('FALLBACK-OUT-1')
    const fallback = ctx.sock.sendMessage.mock.calls[1][1] as Record<string, unknown>
    expect(fallback.text).toContain('Confirm?')
    expect(fallback.text).toContain('1. Yes')
    expect(fallback.text).toContain('2. No')
  })

  it('preserves LID JIDs and maps send errors onto the failure shape', async () => {
    const transport = createBaileysTransport({ accountId: ACCOUNT })
    await transport.sendText({ to: CUSTOMER_LID, text: 'hello lid' })
    expect(ctx.sock.sendMessage).toHaveBeenLastCalledWith(CUSTOMER_LID, {
      text: 'hello lid',
    })

    ctx.sock.sendMessage.mockRejectedValueOnce({
      message: 'rate-overlimit',
      output: { statusCode: 429 },
    })
    const err = (await transport
      .sendText({ to: '15551230000', text: 'hi' })
      .catch((e: unknown) => e)) as BaileysTransportError
    expect(err).toBeInstanceOf(BaileysTransportError)
    expect(err.code).toBe('send_failed')
    expect(err.failure).toMatchObject({
      code: 429,
      title: 'Rate limited by WhatsApp',
    })
    expect(err.action).toBe('retry')
    expect(err.retryable).toBe(true)
  })

  it('keeps the cloud_api Meta transport unchanged', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messages: [{ id: 'wamid.cloud-1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const meta = createMetaTransport({
        phoneNumberId: 'pn-1',
        accessToken: 'token-1',
      })
      expect(meta.provider).toBe('cloud_api')
      const result = await meta.sendText({
        to: '15551230000',
        text: 'hello cloud',
      })
      expect(result).toEqual({ providerMessageId: 'wamid.cloud-1' })
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/pn-1/messages'),
        expect.objectContaining({ method: 'POST' })
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('end-to-end broadcast queue: claim → render → socket → recipient + broadcast updates', () => {
  const TEMPLATE_BUTTONS: MessageTemplate = {
    id: 'tpl-1',
    user_id: 'user-1',
    name: 'pick',
    category: 'Utility',
    language: 'en_US',
    body_text: 'Hi {{1}}',
    buttons: [
      { type: 'QUICK_REPLY', text: 'Yes' },
      { type: 'QUICK_REPLY', text: 'No' },
    ],
    created_at: '2027-01-01T00:00:00Z',
  }
  const TEMPLATE_MEDIA: MessageTemplate = {
    id: 'tpl-2',
    user_id: 'user-1',
    name: 'promo',
    category: 'Marketing',
    language: 'en_US',
    header_type: 'image',
    header_media_url: `/api/media/chat-media/account-${ACCOUNT}/inbound/promo.jpg`,
    body_text: 'Sale {{1}}',
    footer_text: 'Acme',
    buttons: [{ type: 'QUICK_REPLY', text: 'Buy' }],
    created_at: '2027-01-01T00:00:00Z',
  }

  function queueRow(
    id: string,
    recipientId: string,
    template: MessageTemplate,
    params: string[]
  ): OutboundQueueRow {
    return {
      id,
      account_id: ACCOUNT,
      kind: 'template',
      attempts: 1,
      max_attempts: 5,
      status: 'processing',
      broadcast_id: 'bc-1',
      recipient_id: recipientId,
      payload: {
        version: 1,
        accountId: ACCOUNT,
        broadcastId: 'bc-1',
        recipientId,
        to: '15551230000',
        templateName: template.name,
        templateLanguage: template.language ?? 'en_US',
        templateParams: params,
        template,
      },
    }
  }

  it('renders and dispatches template parts, updates recipients and finalizes the broadcast', async () => {
    const rows = [
      queueRow('row-1', 'rec-1', TEMPLATE_BUTTONS, ['Ada']),
      queueRow('row-2', 'rec-2', TEMPLATE_MEDIA, ['20%']),
    ]
    const ctx = await createHarness({
      rpc: (name) => {
        if (name === 'claim_whatsapp_outbound_queue') {
          return { data: rows, error: null }
        }
        return null
      },
      tables: {
        broadcast_recipients: [
          {
            id: 'rec-1',
            broadcast_id: 'bc-1',
            status: 'pending',
            sent_at: null,
            whatsapp_message_id: null,
            error_message: null,
          },
          {
            id: 'rec-2',
            broadcast_id: 'bc-1',
            status: 'pending',
            sent_at: null,
            whatsapp_message_id: null,
            error_message: null,
          },
        ],
        broadcasts: [{ id: 'bc-1', account_id: ACCOUNT, status: 'sending' }],
        message_templates: [],
      },
    })
    const pacer = new TokenBucketPacer({
      ratePerSec: 1000,
      burst: 1000,
      now: () => 1_700_000_000_000,
    })
    const consumer = new OutboundQueueConsumer({
      supabase: ctx.db.client,
      manager: ctx.manager,
      logger: ctx.logger.child('queue'),
      workerId: 'worker-test',
      pollIntervalMs: 1000,
      pacer,
      now: () => 1_700_000_000_000,
    })
    const processed = await consumer.pollOnce()
    expect(processed).toBe(2)

    expect(ctx.sock.sendMessage).toHaveBeenCalledTimes(2)
    const buttonsContent = ctx.sock.sendMessage.mock.calls[0][1] as Record<string, unknown>
    expect(buttonsContent.replyButtons).toMatchObject({
      body: 'Hi Ada',
      buttons: [
        { id: 'quick_reply_1', text: 'Yes' },
        { id: 'quick_reply_2', text: 'No' },
      ],
    })
    const mediaContent = ctx.sock.sendMessage.mock.calls[1][1] as Record<string, unknown>
    expect(Buffer.isBuffer(mediaContent.image)).toBe(true)
    expect(mediaContent.caption).toContain('Sale 20%')
    expect(mediaContent.caption).toContain('1. Buy')
    expect(mediaContent.caption).toContain('Reply with a number')

    expect(ctx.db.tables.broadcast_recipients).toEqual([
      expect.objectContaining({
        id: 'rec-1',
        status: 'sent',
        whatsapp_message_id: 'OUT-1',
        error_message: null,
      }),
      expect.objectContaining({
        id: 'rec-2',
        status: 'sent',
        whatsapp_message_id: 'OUT-2',
        error_message: null,
      }),
    ])
    expect(ctx.db.tables.broadcasts[0].status).toBe('sent')
    const completions = ctx.db.rpcCalls.filter(
      (call) => call.name === 'complete_whatsapp_outbound_queue_broadcast'
    )
    expect(completions).toHaveLength(2)
    expect(completions[0].args).toMatchObject({
      p_id: 'row-1',
      p_account_id: ACCOUNT,
      p_broadcast_id: 'bc-1',
      p_recipient_id: 'rec-1',
      p_recipient_status: 'sent',
      p_status: 'sent',
      p_result: expect.objectContaining({ providerMessageId: 'OUT-1' }),
    })
    expect(completions[1].args).toMatchObject({
      p_id: 'row-2',
      p_account_id: ACCOUNT,
      p_broadcast_id: 'bc-1',
      p_recipient_id: 'rec-2',
      p_recipient_status: 'sent',
      p_status: 'sent',
      p_result: expect.objectContaining({ providerMessageId: 'OUT-2' }),
    })
  })
})
