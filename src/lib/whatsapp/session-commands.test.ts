import { describe, expect, it, vi } from 'vitest'

import type { SupabaseClient } from '@supabase/supabase-js'

import {
  WorkerClientError,
  WorkerUnavailableError,
} from './worker-client'
import {
  enqueueAndDispatchSessionCommand,
  loadAccountProvider,
  normalizeConfigProvider,
} from './session-commands'

type Row = Record<string, unknown>

function createFakeDb(opts: {
  config?: Row | null
  configError?: { message: string } | null
  insertedId?: string | null
  insertError?: { message: string } | null
} = {}) {
  const inserts: Array<{ table: string; row: Row }> = []
  const updates: Array<{
    table: string
    patch: Row
    filters: Array<[string, unknown]>
  }> = []

  function from(table: string) {
    let mode: 'select' | 'insert' | 'update' = 'select'
    let patch: Row = {}
    const filters: Array<[string, unknown]> = []
    const b = {
      select: () => b,
      insert: (row: Row) => {
        mode = 'insert'
        inserts.push({ table, row })
        return b
      },
      update: (p: Row) => {
        mode = 'update'
        patch = p
        return b
      },
      eq: (col: string, val: unknown) => {
        filters.push([col, val])
        return b
      },
      in: (col: string, vals: unknown) => {
        filters.push([col, vals])
        return b
      },
      maybeSingle: async () => {
        if (table === 'whatsapp_config') {
          return { data: opts.config ?? null, error: opts.configError ?? null }
        }
        return { data: null, error: null }
      },
      single: async () => {
        if (opts.insertError) return { data: null, error: opts.insertError }
        return {
          data: opts.insertedId === null ? null : { id: opts.insertedId ?? 'cmd-1' },
          error: null,
        }
      },
      then: (resolve: (v: unknown) => unknown) => {
        if (mode === 'update') {
          updates.push({ table, patch, filters })
        }
        return resolve({ data: null, error: null })
      },
    }
    return b
  }

  return { db: { from } as unknown as SupabaseClient, inserts, updates }
}

describe('normalizeConfigProvider', () => {
  it('defaults missing or unknown providers to baileys and keeps explicit cloud_api labelled', () => {
    expect(normalizeConfigProvider('baileys')).toBe('baileys')
    expect(normalizeConfigProvider('cloud_api')).toBe('cloud_api')
    expect(normalizeConfigProvider(undefined)).toBe('baileys')
    expect(normalizeConfigProvider('BAILEYS')).toBe('baileys')
  })
})

describe('loadAccountProvider', () => {
  it('returns the normalized provider and owner', async () => {
    const { db } = createFakeDb({
      config: { provider: 'baileys', user_id: 'owner-1' },
    })
    await expect(loadAccountProvider(db, 'acc-1')).resolves.toEqual({
      provider: 'baileys',
      ownerUserId: 'owner-1',
    })
  })

  it('defaults missing provider to baileys', async () => {
    const { db } = createFakeDb({ config: { user_id: 'owner-1' } })
    await expect(loadAccountProvider(db, 'acc-1')).resolves.toEqual({
      provider: 'baileys',
      ownerUserId: 'owner-1',
    })
  })

  it('returns an unowned baileys provider when there is no config row', async () => {
    const empty = createFakeDb({ config: null })
    await expect(loadAccountProvider(empty.db, 'acc-1')).resolves.toEqual({
      provider: 'baileys',
      ownerUserId: '',
    })
  })

  it('returns null when the query errors', async () => {
    const failing = createFakeDb({ configError: { message: 'db down' } })
    await expect(loadAccountProvider(failing.db, 'acc-1')).resolves.toBeNull()
  })
})

describe('enqueueAndDispatchSessionCommand', () => {
  it('inserts the command then dispatches it and reports executed', async () => {
    const { db, inserts } = createFakeDb({ insertedId: 'cmd-9' })
    const dispatch = vi.fn(async () => ({
      accountId: 'acc-1',
      provider: 'baileys' as const,
      status: 'pairing' as const,
      qr: null,
      meJid: null,
      meLid: null,
      phoneE164: null,
      pushName: null,
      lastConnectedAt: null,
      lastDisconnectCode: null,
      lastError: null,
      reconnectAttempts: 0,
      workerId: null,
      updatedAt: '2027-01-01T00:00:00.000Z',
    }))
    const result = await enqueueAndDispatchSessionCommand(db, {
      accountId: 'acc-1',
      type: 'connect',
      requestedBy: 'user-1',
      dispatch,
    })
    expect(inserts).toEqual([
      {
        table: 'whatsapp_session_commands',
        row: { account_id: 'acc-1', type: 'connect', requested_by: 'user-1' },
      },
    ])
    expect(dispatch).toHaveBeenCalledWith('connect', 'acc-1', 'cmd-9')
    expect(result).toMatchObject({
      kind: 'executed',
      commandId: 'cmd-9',
      session: { status: 'pairing' },
    })
  })

  it('leaves the command pending and reports queued when the worker is unreachable', async () => {
    const { db, updates } = createFakeDb({ insertedId: 'cmd-2' })
    const dispatch = vi.fn(async () => {
      throw new WorkerUnavailableError('worker not reachable')
    })
    const result = await enqueueAndDispatchSessionCommand(db, {
      accountId: 'acc-1',
      type: 'disconnect',
      requestedBy: 'user-1',
      dispatch,
    })
    expect(result).toEqual({ kind: 'queued', commandId: 'cmd-2' })
    expect(updates).toHaveLength(0)
  })

  it('marks the command failed and reports rejected when the worker refuses it', async () => {
    const { db, updates } = createFakeDb({ insertedId: 'cmd-3' })
    const dispatch = vi.fn(async () => {
      throw new WorkerClientError('not_configured', 'WhatsApp is not configured', 400)
    })
    const result = await enqueueAndDispatchSessionCommand(db, {
      accountId: 'acc-1',
      type: 'connect',
      requestedBy: 'user-1',
      dispatch,
    })
    expect(result).toEqual({
      kind: 'rejected',
      commandId: 'cmd-3',
      code: 'not_configured',
      message: 'WhatsApp is not configured',
      httpStatus: 400,
    })
    expect(updates).toEqual([
      {
        table: 'whatsapp_session_commands',
        patch: {
          status: 'failed',
          error: 'WhatsApp is not configured',
          processed_at: expect.any(String),
        },
        filters: [
          ['id', 'cmd-3'],
          ['status', ['pending', 'processing']],
        ],
      },
    ])
  })

  it('rethrows unexpected dispatch errors', async () => {
    const { db } = createFakeDb({ insertedId: 'cmd-4' })
    const dispatch = vi.fn(async () => {
      throw new Error('unexpected')
    })
    await expect(
      enqueueAndDispatchSessionCommand(db, {
        accountId: 'acc-1',
        type: 'restart',
        requestedBy: 'user-1',
        dispatch,
      })
    ).rejects.toThrow('unexpected')
  })

  it('throws when the command row cannot be recorded', async () => {
    const failing = createFakeDb({ insertError: { message: 'insert failed' } })
    await expect(
      enqueueAndDispatchSessionCommand(failing.db, {
        accountId: 'acc-1',
        type: 'connect',
        requestedBy: 'user-1',
        dispatch: vi.fn(),
      })
    ).rejects.toThrow('Failed to record session command: insert failed')

    const noRow = createFakeDb({ insertedId: null })
    await expect(
      enqueueAndDispatchSessionCommand(noRow.db, {
        accountId: 'acc-1',
        type: 'connect',
        requestedBy: 'user-1',
        dispatch: vi.fn(),
      })
    ).rejects.toThrow('no row returned')
  })
})
