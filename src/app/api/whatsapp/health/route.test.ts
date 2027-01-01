import { beforeEach, describe, expect, it, vi } from 'vitest'

let storedConfig: Record<string, unknown> | null = null
let storedSession: Record<string, unknown> | null = null

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => ({
      userId: 'user-1',
      accountId: 'acct-1',
      role: 'viewer',
      account: { id: 'acct-1', name: 'Acme' },
      supabase: {
        from: () => {
          const b: Record<string, unknown> = {}
          b.select = () => b
          b.eq = () => b
          b.maybeSingle = async () => ({ data: null, error: null })
          return b
        },
      },
    })),
  }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.eq = () => b
      b.maybeSingle = async () => ({
        data: table === 'whatsapp_config' ? storedConfig : storedSession,
        error: null,
      })
      return b
    },
  }),
}))

import { GET } from './route'

beforeEach(() => {
  storedConfig = null
  storedSession = null
})

describe('GET /api/whatsapp/health', () => {
  it('reports disconnected when no config exists', async () => {
    const res = await GET()
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=300')
    expect(await res.json()).toMatchObject({
      state: 'disconnected',
      provider: 'baileys',
      session: { status: 'disconnected' },
    })
  })

  it('reports the connected WhatsApp Web session', async () => {
    storedConfig = { account_id: 'acct-1' }
    storedSession = {
      status: 'connected',
      phone_e164: '+15551230000',
      push_name: 'Acme',
      last_connected_at: '2026-01-01T00:00:00Z',
      reconnect_attempts: 0,
    }
    const res = await GET()
    expect(await res.json()).toMatchObject({
      state: 'connected',
      displayPhoneNumber: '+15551230000',
      quality: 'GREEN',
      provider: 'baileys',
      session: { status: 'connected', pushName: 'Acme' },
    })
  })

  it('surfaces a session fault as disconnected with the session status', async () => {
    storedConfig = { account_id: 'acct-1' }
    storedSession = { status: 'logged_out', last_error: 'Logged out' }
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      state: 'disconnected',
      provider: 'baileys',
      session: { status: 'logged_out', lastError: 'Logged out' },
    })
  })
})
