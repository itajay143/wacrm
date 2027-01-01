import { beforeEach, describe, expect, it, vi } from 'vitest'

let callerRole = 'admin'
let signedIn = true

const configInserts: Record<string, unknown>[] = []
const configUpdates: Record<string, unknown>[] = []
const serviceRoleConfigScopes: [string, unknown][] = []
let userClientConfigWrites = 0
let configDeletes = 0

const STORED_CONFIG = {
  id: 'cfg-1',
  phone_number_id: '111222333',
  waba_id: '444555666',
  access_token: 'enc-token',
  status: 'connected',
  registered_at: null,
  verify_token: null,
}

interface StoredConfig {
  id: string
  phone_number_id: string | null
  waba_id: string | null
  access_token: string | null
  status: string
  registered_at: string | null
  verify_token: string | null
  provider?: string | null
}

let storedConfig: StoredConfig | null = null
let storedSession: Record<string, unknown> | null = null
const sessionUpdates: Record<string, unknown>[] = []

function makeSupabaseMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return { data: storedConfig, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'neq']) b[m] = vi.fn(chain)
    b.insert = vi.fn(() => {
      if (table === 'whatsapp_config') userClientConfigWrites += 1
      return b
    })
    b.update = vi.fn(() => {
      if (table === 'whatsapp_config') userClientConfigWrites += 1
      return b
    })
    b.delete = vi.fn(() => {
      if (table === 'whatsapp_config') configDeletes += 1
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () =>
        signedIn
          ? { data: { user: { id: 'user-1' } }, error: null }
          : { data: { user: null }, error: { message: 'no session' } },
      ),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

const serviceRole = vi.hoisted(() => ({ lookups: 0 }))
const workerClient = vi.hoisted(() => ({ workerSessionCommand: vi.fn() }))

vi.mock('@/lib/whatsapp/worker-client', () => workerClient)

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      serviceRole.lookups += 1
      const b: Record<string, unknown> = {}
      let sawNeq = false
      b.select = vi.fn(() => b)
      b.neq = vi.fn(() => {
        sawNeq = true
        return b
      })
      b.eq = vi.fn((column: string, value: unknown) => {
        if (table === 'whatsapp_config') serviceRoleConfigScopes.push([column, value])
        return b
      })
      b.insert = vi.fn((row: Record<string, unknown>) => {
        if (table === 'whatsapp_config') configInserts.push(row)
        return b
      })
      b.update = vi.fn((patch: Record<string, unknown>) => {
        if (table === 'whatsapp_config') configUpdates.push(patch)
        if (table === 'whatsapp_sessions') sessionUpdates.push(patch)
        return b
      })
      const read = () => {
        if (table === 'whatsapp_sessions') return { data: storedSession, error: null }
        return table === 'whatsapp_config' && !sawNeq
          ? { data: storedConfig, error: null }
          : { data: null, error: null }
      }
      b.single = vi.fn(async () => read())
      b.maybeSingle = vi.fn(async () => read())
      b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
      return b
    }),
  })),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
}))

const meta = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(async () => ({ id: '111222333', display_phone_number: '+1 555 0100' })),
  listWabaPhoneNumbers: vi.fn(async () => [{ id: '111222333' }]),
  registerPhoneNumber: vi.fn(async () => ({ success: true })),
  subscribeWabaToApp: vi.fn(async () => ({ success: true })),
  getSubscribedApps: vi.fn(async () => []),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)

import { DELETE, GET, PATCH, POST } from './route'
import {
  __resetRateLimitForTests,
  checkRateLimit,
  RATE_LIMITS,
} from '@/lib/rate-limit'

function saveConfig(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_number_id: '111222333',
        waba_id: '444555666',
        access_token: 'caller-supplied-token',
        pin: '123456',
        ...overrides,
      }),
    }),
  )
}

function metaCallCount() {
  return (
    meta.verifyPhoneNumber.mock.calls.length +
    meta.listWabaPhoneNumbers.mock.calls.length +
    meta.registerPhoneNumber.mock.calls.length +
    meta.subscribeWabaToApp.mock.calls.length +
    meta.getSubscribedApps.mock.calls.length
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  callerRole = 'admin'
  signedIn = true
  storedConfig = null
  storedSession = null
  sessionUpdates.length = 0
  workerClient.workerSessionCommand.mockReset()
  workerClient.workerSessionCommand.mockResolvedValue({})
  configInserts.length = 0
  configUpdates.length = 0
  configDeletes = 0
  serviceRoleConfigScopes.length = 0
  userClientConfigWrites = 0
  serviceRole.lookups = 0
  supabaseMock = makeSupabaseMock()
  for (const fn of Object.values(meta)) fn.mockClear()
})

describe('POST /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])('refuses the %s role before any Meta call', async (role) => {
    callerRole = role

    const res = await saveConfig()

    expect(res.status).toBe(403)
    expect(metaCallCount()).toBe(0)
    expect(serviceRole.lookups).toBe(0)
    expect(configInserts).toHaveLength(0)
    expect(configUpdates).toHaveLength(0)
  })

  it('answers 401 without a session and calls nothing', async () => {
    signedIn = false

    const res = await saveConfig()

    expect(res.status).toBe(401)
    expect(metaCallCount()).toBe(0)
    expect(serviceRole.lookups).toBe(0)
  })

  it.each(['admin', 'owner'])('lets the %s role verify, register, subscribe and save', async (role) => {
    callerRole = role

    const res = await saveConfig()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, saved: true, registered: true })
    expect(meta.verifyPhoneNumber).toHaveBeenCalledTimes(1)
    expect(meta.listWabaPhoneNumbers).toHaveBeenCalledTimes(1)
    expect(meta.registerPhoneNumber).toHaveBeenCalledTimes(1)
    expect(meta.subscribeWabaToApp).toHaveBeenCalledTimes(1)
    expect(configInserts).toHaveLength(1)
    expect(configInserts[0]).toMatchObject({ account_id: 'acct-1', user_id: 'user-1' })
  })
})

describe('POST /api/whatsapp/config write path', () => {
  it('inserts a new config through the service role, never the caller session', async () => {
    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(configInserts).toHaveLength(1)
    expect(userClientConfigWrites).toBe(0)
  })

  it('updates an existing config through the service role, scoped to the caller account', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: null }

    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(configUpdates).toHaveLength(1)
    expect(userClientConfigWrites).toBe(0)
    expect(serviceRoleConfigScopes).toContainEqual(['account_id', 'acct-1'])
  })
})

describe('POST /api/whatsapp/config provider switch', () => {
  it('disconnects a live Baileys session before saving Meta credentials', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys', status: 'connected' }

    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(workerClient.workerSessionCommand).toHaveBeenCalledWith(
      'disconnect',
      'acct-1'
    )
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({
      provider: 'cloud_api',
      status: 'connected',
    })
  })

  it('marks the session disconnected when the worker is unreachable while saving Meta credentials', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys' }
    workerClient.workerSessionCommand.mockRejectedValueOnce(new Error('down'))

    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(sessionUpdates).toEqual([{ status: 'disconnected' }])
    expect(configUpdates[0]).toMatchObject({ provider: 'cloud_api' })
  })
})

describe('POST /api/whatsapp/config registration state', () => {
  const REGISTERED_AT = '2026-01-01T00:00:00.000Z'

  it('clears registered_at when the phone number changes and no PIN is given', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT }
    meta.verifyPhoneNumber.mockResolvedValueOnce({
      id: '999888777',
      display_phone_number: '+1 555 0199',
    })
    meta.listWabaPhoneNumbers.mockResolvedValueOnce([{ id: '999888777' }])

    const res = await saveConfig({ phone_number_id: '999888777', pin: undefined })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({
      success: true,
      saved: true,
      registered: false,
      registration_skipped: true,
    })
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({
      phone_number_id: '999888777',
      registered_at: null,
    })
  })

  it('keeps registered_at when the same registered number is saved without a PIN', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT }

    const res = await saveConfig({ pin: undefined })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, registered: true, registration_skipped: false })
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(configUpdates[0]).toMatchObject({ registered_at: REGISTERED_AT })
  })
})

describe('DELETE /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])('refuses the %s role and deletes nothing', async (role) => {
    callerRole = role
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(403)
    expect(configDeletes).toBe(0)
  })

  it('lets an admin reset the configuration', async () => {
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(configDeletes).toBe(1)
    expect(workerClient.workerSessionCommand).not.toHaveBeenCalled()
  })

  it('disconnects the worker session when deleting a baileys configuration', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys' }

    const res = await DELETE()

    expect(res.status).toBe(200)
    expect(configDeletes).toBe(1)
    expect(workerClient.workerSessionCommand).toHaveBeenCalledWith(
      'disconnect',
      'acct-1'
    )
  })

  it('marks the session disconnected when the worker is unreachable on delete', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys' }
    workerClient.workerSessionCommand.mockRejectedValueOnce(new Error('down'))

    const res = await DELETE()

    expect(res.status).toBe(200)
    expect(sessionUpdates).toEqual([{ status: 'disconnected' }])
  })

  it('rate-limits repeated admin deletes', async () => {
    storedConfig = STORED_CONFIG
    for (let i = 0; i < RATE_LIMITS.whatsappAdmin.limit; i++) {
      checkRateLimit('whatsapp-admin:user-1', RATE_LIMITS.whatsappAdmin)
    }

    const res = await DELETE()

    expect(res.status).toBe(429)
    expect(configDeletes).toBe(0)
  })
})

describe('GET /api/whatsapp/config', () => {
  it('stays readable for a viewer and never returns the token', async () => {
    callerRole = 'viewer'
    storedConfig = STORED_CONFIG

    const res = await GET()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.connected).toBe(true)
    expect(JSON.stringify(body)).not.toContain('plaintext-token')
    expect(JSON.stringify(body)).not.toContain('enc-token')
  })

  it.each([
    ['enc-verify', true],
    [null, false],
  ])('says whether a verify token is saved without returning it (%s)', async (saved, expected) => {
    storedConfig = { ...STORED_CONFIG, verify_token: saved }

    const body = await (await GET()).json()

    expect(body.has_verify_token).toBe(expected)
    expect(JSON.stringify(body)).not.toContain('enc-verify')
  })
})

function patchProvider(body: unknown) {
  return PATCH(
    new Request('http://localhost/api/whatsapp/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  )
}

describe('GET /api/whatsapp/config on the baileys provider', () => {
  it('reports the stored session without calling Meta', async () => {
    callerRole = 'viewer'
    storedConfig = { ...STORED_CONFIG, provider: 'baileys', verify_token: 'enc-verify' }
    storedSession = {
      status: 'connected',
      phone_e164: '+15551230000',
      push_name: 'Shop',
    }

    const res = await GET()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(metaCallCount()).toBe(0)
    expect(body).toEqual({
      connected: true,
      provider: 'baileys',
      has_verify_token: true,
      session: {
        status: 'connected',
        phone_e164: '+15551230000',
        push_name: 'Shop',
      },
    })
    expect(JSON.stringify(body)).not.toContain('enc-token')
  })

  it('reports disconnected when no session row exists yet', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys' }
    storedSession = null

    const body = await (await GET()).json()

    expect(body.connected).toBe(false)
    expect(body.provider).toBe('baileys')
    expect(body.session).toEqual({
      status: 'disconnected',
      phone_e164: null,
      push_name: null,
    })
    expect(body.message).toBeTruthy()
    expect(metaCallCount()).toBe(0)
  })

  it('reports provider cloud_api for Meta-configured accounts', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api' }
    const body = await (await GET()).json()
    expect(body.provider).toBe('cloud_api')
  })
})

describe('PATCH /api/whatsapp/config provider switch', () => {
  it.each(['viewer', 'agent'])('refuses the %s role and writes nothing', async (role) => {
    callerRole = role
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api' }

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(403)
    expect(configUpdates).toHaveLength(0)
    expect(configInserts).toHaveLength(0)
    expect(workerClient.workerSessionCommand).not.toHaveBeenCalled()
  })

  it('answers 401 without a session', async () => {
    signedIn = false
    const res = await patchProvider({ provider: 'baileys' })
    expect(res.status).toBe(401)
    expect(configUpdates).toHaveLength(0)
  })

  it('rejects malformed bodies and unknown providers', async () => {
    const badJson = await patchProvider('{not json')
    expect(badJson.status).toBe(400)
    const badProvider = await patchProvider({ provider: 'twilio' })
    expect(badProvider.status).toBe(400)
    const missing = await patchProvider({})
    expect(missing.status).toBe(400)
    expect(configUpdates).toHaveLength(0)
  })

  it('switches an existing account to baileys and keeps Meta credentials for rollback', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api' }

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, provider: 'baileys' })
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({ provider: 'baileys' })
    expect(configUpdates[0]).not.toHaveProperty('access_token')
    expect(serviceRoleConfigScopes).toContainEqual(['account_id', 'acct-1'])
    expect(workerClient.workerSessionCommand).not.toHaveBeenCalled()
  })

  it('creates a config row when switching to baileys without Meta credentials', async () => {
    storedConfig = null

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, provider: 'baileys' })
    expect(configInserts).toEqual([
      {
        account_id: 'acct-1',
        user_id: 'user-1',
        provider: 'baileys',
        status: 'disconnected',
      },
    ])
    expect(configUpdates).toHaveLength(0)
  })

  it('switches back to cloud_api and disconnects the worker session', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys' }

    const res = await patchProvider({ provider: 'cloud_api' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, provider: 'cloud_api' })
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({
      provider: 'cloud_api',
      status: 'disconnected',
    })
    expect(workerClient.workerSessionCommand).toHaveBeenCalledWith(
      'disconnect',
      'acct-1'
    )
    expect(sessionUpdates).toHaveLength(0)
  })

  it('marks the session row disconnected when the worker is unreachable on rollback', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys' }
    workerClient.workerSessionCommand.mockRejectedValueOnce(new Error('worker down'))

    const res = await patchProvider({ provider: 'cloud_api' })

    expect(res.status).toBe(200)
    expect(workerClient.workerSessionCommand).toHaveBeenCalledWith(
      'disconnect',
      'acct-1'
    )
    expect(sessionUpdates).toEqual([{ status: 'disconnected' }])
  })

  it('does not call the worker when switching from cloud_api to cloud_api', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api' }

    const res = await patchProvider({ provider: 'cloud_api' })

    expect(res.status).toBe(200)
    expect(workerClient.workerSessionCommand).not.toHaveBeenCalled()
    expect(sessionUpdates).toHaveLength(0)
    expect(configUpdates).toHaveLength(0)
  })

  it('treats selecting baileys again as a no-op', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'baileys' }

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, provider: 'baileys' })
    expect(configUpdates).toHaveLength(0)
    expect(configInserts).toHaveLength(0)
    expect(workerClient.workerSessionCommand).not.toHaveBeenCalled()
  })

  it('marks the config disconnected when first switching to baileys', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api', status: 'connected' }

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(200)
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({
      provider: 'baileys',
      status: 'disconnected',
    })
  })

  it('requires stored Meta credentials to switch back to cloud_api', async () => {
    storedConfig = {
      ...STORED_CONFIG,
      provider: 'baileys',
      phone_number_id: null,
      access_token: null,
    }

    const res = await patchProvider({ provider: 'cloud_api' })

    expect(res.status).toBe(400)
    expect((await res.json()).error).toBeTruthy()
    expect(configUpdates).toHaveLength(0)
    expect(workerClient.workerSessionCommand).not.toHaveBeenCalled()
  })

  it('requires stored Meta credentials when no config row exists at all', async () => {
    storedConfig = null
    const res = await patchProvider({ provider: 'cloud_api' })
    expect(res.status).toBe(400)
    expect(configUpdates).toHaveLength(0)
  })
})
