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
            maybeSingle: async () => ({
              data: h.state.config,
              error: null,
            }),
          }),
        }),
      }
    },
  }),
}))

import { getTransport, WhatsAppNotConfiguredError } from './transport'

const BAILEYS_CONFIG = { account_id: 'acc-1' }

beforeEach(() => {
  vi.clearAllMocks()
  h.state.config = BAILEYS_CONFIG
  h.state.adminQueries = []
})

describe('getTransport', () => {
  it('loads the account config and returns the Baileys transport', async () => {
    const transport = await getTransport('acc-1')

    expect(h.state.adminQueries).toEqual(['whatsapp_config'])
    expect(typeof transport.sendText).toBe('function')
    expect(h.decrypt).not.toHaveBeenCalled()
  })

  it('uses a passed config row without querying the database again', async () => {
    const transport = await getTransport('acc-1', { config: BAILEYS_CONFIG })

    expect(h.state.adminQueries).toEqual([])
    expect(typeof transport.sendText).toBe('function')
    expect(h.decrypt).not.toHaveBeenCalled()
  })

  it('loads the config through a caller-supplied db client', async () => {
    const from = vi.fn((table: string) => {
      expect(table).toBe('whatsapp_config')
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: BAILEYS_CONFIG, error: null }),
          }),
        }),
      }
    })
    const transport = await getTransport('acc-1', {
      db: { from } as unknown as SupabaseClient,
    })

    expect(from).toHaveBeenCalledTimes(1)
    expect(h.state.adminQueries).toEqual([])
    expect(typeof transport.sendText).toBe('function')
  })

  it('throws WhatsAppNotConfiguredError when the account has no config row', async () => {
    h.state.config = null
    await expect(getTransport('acc-1')).rejects.toBeInstanceOf(
      WhatsAppNotConfiguredError
    )
  })
})
