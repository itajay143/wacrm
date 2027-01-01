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
  provider: 'baileys',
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
      b.select = vi.fn(() => b)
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
        return table === 'whatsapp_config'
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

import { DELETE, GET, PATCH } from './route'
import { __resetRateLimitForTests, checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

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

describe('DELETE /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])('refuses the %s role and deletes nothing', async (role) => {
    callerRole = role
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(403)
    expect(configDeletes).toBe(0)
  })

  it('lets an admin reset the configuration and disconnects the worker session', async () => {
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(configDeletes).toBe(1)
    expect(workerClient.workerSessionCommand).toHaveBeenCalledWith(
      'disconnect',
      'acct-1'
    )
  })

  it('marks the session disconnected when the worker is unreachable on delete', async () => {
    storedConfig = STORED_CONFIG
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
    storedSession = { status: 'connected', phone_e164: '+15551230000', push_name: 'Shop' }

    const res = await GET()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.connected).toBe(true)
    expect(body.provider).toBe('baileys')
    expect(body.session).toEqual({
      status: 'connected',
      phone_e164: '+15551230000',
      push_name: 'Shop',
    })
    expect(JSON.stringify(body)).not.toContain('enc-token')
  })

  it('reports disconnected when no session row exists yet', async () => {
    storedConfig = STORED_CONFIG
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
  })

  it('reports no_config with a disconnected session when no config row exists', async () => {
    storedConfig = null

    const body = await (await GET()).json()

    expect(body.connected).toBe(false)
    expect(body.provider).toBe('baileys')
    expect(body.reason).toBe('no_config')
    expect(body.session).toEqual({
      status: 'disconnected',
      phone_e164: null,
      push_name: null,
    })
  })

  it('labels a lingering cloud_api row and explains that it was removed', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api' }
    const body = await (await GET()).json()
    expect(body.provider).toBe('cloud_api')
    expect(body.connected).toBe(false)
    expect(body.message).toMatch(/Cloud API/i)
  })

  it('never reports a legacy cloud_api account connected from a stale session row', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api' }
    storedSession = { status: 'connected', phone_e164: '+15551230000', push_name: 'Shop' }
    const body = await (await GET()).json()
    expect(body.connected).toBe(false)
    expect(body.message).toMatch(/Cloud API/i)
  })
})

describe('PATCH /api/whatsapp/config provider selection', () => {
  it.each(['viewer', 'agent'])('refuses the %s role and writes nothing', async (role) => {
    callerRole = role
    storedConfig = STORED_CONFIG

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(403)
    expect(configUpdates).toHaveLength(0)
    expect(configInserts).toHaveLength(0)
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

  it('rejects switching to the removed cloud_api provider', async () => {
    storedConfig = STORED_CONFIG

    const res = await patchProvider({ provider: 'cloud_api' })

    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/Cloud API/i)
    expect(configUpdates).toHaveLength(0)
  })

  it('creates a config row when selecting baileys without an existing row', async () => {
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

  it('treats selecting baileys again as a no-op', async () => {
    storedConfig = STORED_CONFIG

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, provider: 'baileys' })
    expect(configUpdates).toHaveLength(0)
    expect(configInserts).toHaveLength(0)
    expect(workerClient.workerSessionCommand).not.toHaveBeenCalled()
  })

  it('flips a lingering cloud_api row to baileys when selecting baileys', async () => {
    storedConfig = { ...STORED_CONFIG, provider: 'cloud_api' }

    const res = await patchProvider({ provider: 'baileys' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, provider: 'baileys' })
    expect(configUpdates).toEqual([
      {
        provider: 'baileys',
        status: 'disconnected',
        updated_at: expect.any(String),
      },
    ])
    expect(configInserts).toHaveLength(0)
  })
})
