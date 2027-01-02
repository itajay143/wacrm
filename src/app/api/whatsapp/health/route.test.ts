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
import {
  getContactIdentityHealth,
  resetContactIdentityHealth,
  searchContactIdsByIdentity,
} from '@/lib/contacts/identity'

beforeEach(() => {
  storedConfig = null
  storedSession = null
  resetContactIdentityHealth()
})

describe('GET /api/whatsapp/health', () => {
  it('reports disconnected when no config exists', async () => {
    const res = await GET()
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=300')
    expect(await res.json()).toMatchObject({
      state: 'disconnected',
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
      session: { status: 'connected', pushName: 'Acme' },
    })
  })

  it('surfaces contact identity resolution counters (alias-table fallbacks)', async () => {
    storedConfig = { account_id: 'acct-1' }
    storedSession = { status: 'connected' }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const brokenDb = {
        from: () => {
          throw new Error('contact_identities unavailable')
        },
      } as unknown as Parameters<typeof searchContactIdsByIdentity>[0]
      await expect(
        searchContactIdsByIdentity(brokenDb, 'acct-1', 'Ada')
      ).resolves.toEqual([])
      expect(getContactIdentityHealth().aliasTableFailures).toBe(1)

      const res = await GET()
      expect(await res.json()).toMatchObject({
        state: 'connected',
        contactIdentity: {
          aliasTableFailures: 1,
          mergeFailures: 0,
          mergesSucceeded: 0,
          failedOperations: ['search'],
          lastFailure: {
            operation: 'search',
            message: 'contact_identities unavailable',
            at: expect.any(String),
          },
        },
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('surfaces a session fault as disconnected with the session status', async () => {
    storedConfig = { account_id: 'acct-1' }
    storedSession = { status: 'logged_out', last_error: 'Logged out' }
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      state: 'disconnected',
      session: { status: 'logged_out', lastError: 'Logged out' },
    })
  })
})
