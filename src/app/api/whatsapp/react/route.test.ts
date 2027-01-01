import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  sendReaction: vi.fn(),
  getTransport: vi.fn(),
  setBusinessReaction: vi.fn(),
  removeBusinessReaction: vi.fn(),
  config: {
    provider: 'baileys',
    phone_number_id: null,
    access_token: null,
  } as Record<string, unknown> | null,
  targetMessage: {
    id: 'msg-1',
    message_id: '3EB0ABC',
    conversation_id: 'conv-1',
    sender_type: 'customer',
    whatsapp_message_key: {
      remoteJid: '15551230000@s.whatsapp.net',
      id: '3EB0ABC',
      fromMe: false,
    },
  } as Record<string, unknown> | null,
  conversation: {
    id: 'conv-1',
    account_id: 'acct-1',
    contact: { phone: '+15551230000', wa_jid: null, wa_lid: null },
  } as Record<string, unknown> | null,
}))

function builder(table: string) {
  const b: Record<string, unknown> = {}
  const chain = () => b
  for (const m of ['select', 'eq', 'update', 'delete', 'insert', 'upsert']) {
    b[m] = vi.fn(chain)
  }
  b.maybeSingle = vi.fn(async () => {
    if (table === 'messages') return { data: h.targetMessage, error: null }
    if (table === 'conversations') return { data: h.conversation, error: null }
    return { data: null, error: null }
  })
  b.single = vi.fn(async () => {
    if (table === 'whatsapp_config') return { data: h.config, error: null }
    return { data: null, error: null }
  })
  return b
}

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>(
    '@/lib/auth/account',
  )
  return {
    ...actual,
    requireRole: vi.fn(async () => ({
      supabase: { from: (table: string) => builder(table) },
      accountId: 'acct-1',
      userId: 'user-1',
      role: 'agent',
    })),
  }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({ from: (table: string) => builder(table) }),
}))

vi.mock('@/lib/whatsapp/transport', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp/transport')>(
    '@/lib/whatsapp/transport',
  )
  return {
    ...actual,
    getTransport: (...args: unknown[]) =>
      (h.getTransport as (...a: unknown[]) => unknown)(...args),
  }
})

vi.mock('@/lib/inbox/business-reaction', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/inbox/business-reaction')
  >('@/lib/inbox/business-reaction')
  return {
    ...actual,
    setBusinessReaction: (...args: unknown[]) =>
      (h.setBusinessReaction as (...a: unknown[]) => unknown)(...args),
    removeBusinessReaction: (...args: unknown[]) =>
      (h.removeBusinessReaction as (...a: unknown[]) => unknown)(...args),
  }
})

vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { react: { limit: 100, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}))

import { BaileysTransportError } from '@/lib/whatsapp/transport-baileys'
import { POST } from './route'

function request(body: unknown) {
  return new Request('http://localhost/api/whatsapp/react', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  h.sendReaction.mockReset()
  h.getTransport.mockReset()
  h.setBusinessReaction.mockClear()
  h.removeBusinessReaction.mockClear()
  h.config = { provider: 'baileys', phone_number_id: null, access_token: null }
  h.targetMessage = {
    id: 'msg-1',
    message_id: '3EB0ABC',
    conversation_id: 'conv-1',
    sender_type: 'customer',
    whatsapp_message_key: {
      remoteJid: '15551230000@s.whatsapp.net',
      id: '3EB0ABC',
      fromMe: false,
    },
  }
  h.conversation = {
    id: 'conv-1',
    account_id: 'acct-1',
    contact: { phone: '+15551230000', wa_jid: null, wa_lid: null },
  }
  h.getTransport.mockResolvedValue({
    provider: 'baileys',
    sendReaction: h.sendReaction,
  })
})

describe('POST /api/whatsapp/react — WhatsApp Web (Baileys)', () => {
  it('sends the reaction through the provider transport with the stored Baileys key', async () => {
    h.sendReaction.mockResolvedValue({ providerMessageId: '3EB0ABC' })
    const res = await POST(request({ message_id: 'msg-1', emoji: '👍' }))
    expect(res.status).toBe(200)
    expect(h.sendReaction).toHaveBeenCalledWith({
      to: '15551230000',
      targetMessageId: '3EB0ABC',
      emoji: '👍',
      targetKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: '3EB0ABC',
        fromMe: false,
      },
    })
    expect(h.setBusinessReaction).toHaveBeenCalledTimes(1)
  })

  it('maps a disconnected session to 503 with the provider message', async () => {
    h.sendReaction.mockRejectedValue(
      new BaileysTransportError(
        'not_connected',
        'WhatsApp session is disconnected; connect the number first',
        503,
      ),
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await POST(request({ message_id: 'msg-1', emoji: '👍' }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({
      error: 'WhatsApp session is disconnected; connect the number first',
    })
    expect(h.setBusinessReaction).not.toHaveBeenCalled()
  })

  it('rejects a non-emoji or multi-emoji reaction before sending', async () => {
    for (const bad of ['hello', '👍👍', '1', '👍\n', ' ']) {
      const res = await POST(request({ message_id: 'msg-1', emoji: bad }))
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: 'emoji must be a single emoji character',
      })
    }
    expect(h.sendReaction).not.toHaveBeenCalled()
  })

  it('accepts a single emoji grapheme (including ZWJ sequences)', async () => {
    h.sendReaction.mockResolvedValue({ providerMessageId: '3EB0ABC' })
    const res = await POST(request({ message_id: 'msg-1', emoji: '👨‍👩‍👧‍👦' }))
    expect(res.status).toBe(200)
    expect(h.sendReaction).toHaveBeenCalledWith(
      expect.objectContaining({ emoji: '👨‍👩‍👧‍👦' }),
    )
  })

  it('maps an unsupported feature to 501', async () => {
    h.sendReaction.mockRejectedValue(
      new BaileysTransportError('baileys_unsupported', 'not available', 501),
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await POST(request({ message_id: 'msg-1', emoji: '👍' }))
    expect(res.status).toBe(501)
  })

  it('keeps the Cloud API error envelope for Meta failures', async () => {
    h.config = { provider: 'cloud_api', phone_number_id: 'pn-1', access_token: 'enc' }
    h.getTransport.mockResolvedValue({
      provider: 'cloud_api',
      sendReaction: h.sendReaction,
    })
    h.sendReaction.mockRejectedValue(new Error('Meta down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await POST(request({ message_id: 'msg-1', emoji: '👍' }))
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'WhatsApp API error: Meta down' })
  })
})
