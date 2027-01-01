import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  configs: [] as { id: string; verify_token: string | null; provider?: string | null }[],
  decryptCalls: [] as string[],
}))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => cb,
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) =>
      new Response(JSON.stringify(body), { status: init?.status ?? 200 }),
  },
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: async () => ({ data: h.configs, error: null }),
      update: () => ({ eq: async () => ({ error: null }) }),
    }),
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => {
    h.decryptCalls.push(value)
    return value.replace(/^enc:/, '')
  },
  encrypt: (value: string) => `enc:${value}`,
  isLegacyFormat: () => false,
}))

vi.mock('@/lib/whatsapp/webhook-signature', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/webhook-signature')>()),
  verifyTokenMatches: (stored: string, provided: string) => stored === provided,
}))

import { GET } from './route'

function handshake(token = 'verify-me') {
  return new Request(
    `http://localhost/api/whatsapp/webhook?hub.mode=subscribe&hub.challenge=challenge-123&hub.verify_token=${token}`,
  )
}

beforeEach(() => {
  h.configs = []
  h.decryptCalls = []
})

describe('GET /api/whatsapp/webhook — provider guard', () => {
  it('completes the handshake for a matching Cloud API config', async () => {
    h.configs = [
      { id: 'cfg-1', verify_token: 'enc:verify-me', provider: 'cloud_api' },
    ]
    const res = await GET(handshake())
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('challenge-123')
  })

  it('ignores a Baileys account that retains a matching rollback verify token', async () => {
    h.configs = [
      { id: 'cfg-1', verify_token: 'enc:verify-me', provider: 'baileys' },
    ]
    const res = await GET(handshake())
    expect(res.status).toBe(403)
    expect(h.decryptCalls).toEqual([])
  })
})
