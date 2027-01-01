import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  config: null as Record<string, unknown> | null,
  decryptCalls: 0,
  verifyPhoneNumber: vi.fn(async () => ({})),
  getSubscribedApps: vi.fn(async () => []),
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) =>
      new Response(JSON.stringify(body), { status: init?.status ?? 200 }),
  },
}))

vi.mock('@/lib/auth/session-user', () => ({
  getSessionUser: async () => ({ ok: true, supabase: {}, user: { id: 'user-1' } }),
  resolveProfileAccountId: async () => 'acct-1',
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: h.config, error: null }),
        }),
      }),
    }),
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => {
    h.decryptCalls++
    return value
  },
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  verifyPhoneNumber: h.verifyPhoneNumber,
  getSubscribedApps: h.getSubscribedApps,
}))

vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { whatsappAdmin: { limit: 100, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}))

import { GET } from './route'

beforeEach(() => {
  h.config = null
  h.decryptCalls = 0
  h.verifyPhoneNumber.mockClear()
  h.getSubscribedApps.mockClear()
})

describe('GET /api/whatsapp/config/verify-registration — provider guard', () => {
  it('skips Meta diagnostics and token decryption for Baileys accounts', async () => {
    h.config = {
      provider: 'baileys',
      phone_number_id: null,
      access_token: 'enc-retained-token',
      waba_id: 'waba-1',
      registered_at: null,
    }
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      live: false,
      checks: { config_exists: true, meta_registration_applicable: false },
    })
    expect(h.decryptCalls).toBe(0)
    expect(h.verifyPhoneNumber).not.toHaveBeenCalled()
    expect(h.getSubscribedApps).not.toHaveBeenCalled()
  })

  it('runs Meta diagnostics for Cloud API accounts', async () => {
    h.config = {
      provider: 'cloud_api',
      phone_number_id: 'pn-1',
      access_token: 'enc-token',
      waba_id: 'waba-1',
      registered_at: '2027-01-01T00:00:00Z',
    }
    const res = await GET()
    expect(res.status).toBe(200)
    expect(h.decryptCalls).toBe(1)
    expect(h.verifyPhoneNumber).toHaveBeenCalled()
    expect(h.getSubscribedApps).toHaveBeenCalled()
  })
})
