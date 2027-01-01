import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({
  decrypt: vi.fn((value: string) => `decrypted:${value}`),
  state: {
    config: null as Record<string, unknown> | null,
    adminQueries: [] as string[],
  },
}))

vi.mock('./encryption', () => ({
  decrypt: h.decrypt,
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      h.state.adminQueries.push(table)
      return {
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: h.state.config,
              error: null,
            }),
          }),
        }),
      }
    },
  }),
}))

import {
  getTransport,
  normalizeProvider,
  WhatsAppNotConfiguredError,
} from './transport'

const BAILEYS_CONFIG = { provider: 'baileys' }

beforeEach(() => {
  vi.clearAllMocks()
  h.state.config = BAILEYS_CONFIG
  h.state.adminQueries = []
})

describe('normalizeProvider', () => {
  it('defaults missing or unknown values to baileys', () => {
    expect(normalizeProvider(undefined)).toBe('baileys')
    expect(normalizeProvider(null)).toBe('baileys')
    expect(normalizeProvider('something-else')).toBe('baileys')
    expect(normalizeProvider('baileys')).toBe('baileys')
  })

  it('keeps an explicit legacy cloud_api value labelled as such', () => {
    expect(normalizeProvider('cloud_api')).toBe('cloud_api')
  })
})

describe('getTransport', () => {
  it('loads the account config and defaults a legacy row to baileys', async () => {
    h.state.config = {}

    const transport = await getTransport('acc-1')

    expect(h.state.adminQueries).toEqual(['whatsapp_config'])
    expect(transport.provider).toBe('baileys')
    expect(h.decrypt).not.toHaveBeenCalled()
  })

  it('uses a passed config row without querying the database again', async () => {
    const transport = await getTransport('acc-1', { config: BAILEYS_CONFIG })

    expect(h.state.adminQueries).toEqual([])
    expect(transport.provider).toBe('baileys')
    expect(h.decrypt).not.toHaveBeenCalled()
  })

  it('loads the config through a caller-supplied db client', async () => {
    const from = vi.fn((table: string) => {
      expect(table).toBe('whatsapp_config')
      return {
        select: () => ({
          eq: () => ({
            single: async () => ({ data: BAILEYS_CONFIG, error: null }),
          }),
        }),
      }
    })
    const transport = await getTransport('acc-1', {
      db: { from } as unknown as SupabaseClient,
    })

    expect(from).toHaveBeenCalledTimes(1)
    expect(h.state.adminQueries).toEqual([])
    expect(transport.provider).toBe('baileys')
  })

  it('throws WhatsAppNotConfiguredError when the account has no config row', async () => {
    h.state.config = null
    await expect(getTransport('acc-1')).rejects.toBeInstanceOf(
      WhatsAppNotConfiguredError
    )
  })

  it('fails closed with an actionable message for a lingering cloud_api row', async () => {
    await expect(
      getTransport('acc-1', { config: { provider: 'cloud_api' } })
    ).rejects.toThrow(/Cloud API is no longer supported/)
  })
})
