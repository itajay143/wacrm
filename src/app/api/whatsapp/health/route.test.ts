import { beforeEach, describe, expect, it, vi } from 'vitest'

let storedConfig: Record<string, unknown> | null = null
let storedSession: Record<string, unknown> | null = null
const getPhoneNumberHealth = vi.fn()

function tableChain(table: string) {
  const b: Record<string, unknown> = {}
  b.select = () => b
  b.eq = () => b
  b.maybeSingle = async () => ({
    data: table === 'whatsapp_sessions' ? storedSession : storedConfig,
    error: null,
  })
  return b
}

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => ({
      userId: 'user-1',
      accountId: 'acct-1',
      role: 'viewer',
      account: { id: 'acct-1', name: 'Acme' },
      supabase: { from: () => tableChain('whatsapp_config') },
    })),
  }
})

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `plain:${v}` }))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({ from: (table: string) => tableChain(table) }),
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  getPhoneNumberHealth: (args: unknown) => getPhoneNumberHealth(args),
}))

import { GET } from './route'

beforeEach(() => {
  storedConfig = null
  storedSession = null
  getPhoneNumberHealth.mockReset()
})

describe('GET /api/whatsapp/health', () => {
  it('reports disconnected without calling Meta when no number is connected', async () => {
    const res = await GET()
    expect(await res.json()).toMatchObject({ state: 'disconnected', quality: 'UNKNOWN', limit: null })
    expect(getPhoneNumberHealth).not.toHaveBeenCalled()
  })

  it('returns the quality rating and messaging limit from Meta', async () => {
    storedConfig = { phone_number_id: 'pn-1', access_token: 'enc', status: 'connected' }
    getPhoneNumberHealth.mockResolvedValue({
      id: 'pn-1',
      display_phone_number: '+44 7700 900123',
      quality_rating: 'GREEN',
      whatsapp_business_manager_messaging_limit: 'TIER_2K',
    })
    const res = await GET()
    expect(getPhoneNumberHealth).toHaveBeenCalledWith({ phoneNumberId: 'pn-1', accessToken: 'plain:enc' })
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=300')
    expect(await res.json()).toEqual({
      state: 'connected',
      displayPhoneNumber: '+44 7700 900123',
      quality: 'GREEN',
      limit: { kind: 'tier', perDay: 2000 },
    })
  })

  it('still checks Meta for a rolled-back Cloud API account whose status was reset', async () => {
    storedConfig = {
      provider: 'cloud_api',
      phone_number_id: 'pn-1',
      access_token: 'enc',
      status: 'disconnected',
    }
    getPhoneNumberHealth.mockResolvedValue({
      id: 'pn-1',
      display_phone_number: '+44 7700 900123',
      quality_rating: 'GREEN',
      whatsapp_business_manager_messaging_limit: 'TIER_2K',
    })
    const res = await GET()
    expect(getPhoneNumberHealth).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'plain:enc',
    })
    expect(await res.json()).toMatchObject({
      state: 'connected',
      displayPhoneNumber: '+44 7700 900123',
    })
  })

  it('degrades to unavailable when Meta rejects the lookup', async () => {
    storedConfig = { phone_number_id: 'pn-1', access_token: 'enc', status: 'connected' }
    getPhoneNumberHealth.mockRejectedValue(new Error('expired token'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ state: 'unavailable' })
  })

  it('reports the Baileys session state instead of calling Meta for WhatsApp Web accounts', async () => {
    storedConfig = { provider: 'baileys', phone_number_id: null, access_token: null, status: 'connected' }
    storedSession = {
      status: 'connected',
      phone_e164: '+15551230000',
      push_name: 'Acme Support',
      me_jid: '15551230000:1@s.whatsapp.net',
      last_connected_at: '2027-01-01T10:00:00.000Z',
      last_disconnect_code: null,
      last_error: null,
      reconnect_attempts: 0,
    }
    const res = await GET()
    expect(getPhoneNumberHealth).not.toHaveBeenCalled()
    expect(await res.json()).toEqual({
      state: 'connected',
      displayPhoneNumber: '+15551230000',
      quality: 'GREEN',
      limit: null,
      provider: 'baileys',
      session: {
        status: 'connected',
        phoneE164: '+15551230000',
        pushName: 'Acme Support',
        lastConnectedAt: '2027-01-01T10:00:00.000Z',
        lastDisconnectCode: null,
        lastError: null,
        reconnectAttempts: 0,
      },
    })
  })

  it('reports a disconnected Baileys session (never paired / logged out) without Meta', async () => {
    storedConfig = { provider: 'baileys', status: 'disconnected' }
    storedSession = { status: 'logged_out', last_error: 'Logged out', reconnect_attempts: 0 }
    const res = await GET()
    expect(getPhoneNumberHealth).not.toHaveBeenCalled()
    const body = await res.json()
    expect(body).toMatchObject({
      state: 'disconnected',
      displayPhoneNumber: null,
      quality: 'UNKNOWN',
      limit: null,
      provider: 'baileys',
      session: { status: 'logged_out', lastError: 'Logged out' },
    })
  })

  it('reports a missing Baileys session row as disconnected', async () => {
    storedConfig = { provider: 'baileys', status: 'disconnected' }
    storedSession = null
    const res = await GET()
    const body = await res.json()
    expect(body).toMatchObject({
      state: 'disconnected',
      provider: 'baileys',
      session: { status: 'disconnected' },
    })
  })
})
