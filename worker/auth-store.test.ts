import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AuthStore } from 'baileys'
import { decrypt } from '../src/lib/whatsapp/encryption'
import {
  createEncryptedSupabaseAuthStore,
  createPostgresAuthStore,
  createWorkerAuthStore,
} from './auth-store'
import { createLogger } from './logger'

type Row = Record<string, unknown>

function createFakeSupabase() {
  const tables: Record<string, Row[]> = {
    whatsapp_auth_creds: [],
    whatsapp_auth_keys: [],
  }
  function builder(table: string) {
    const rows = (tables[table] ??= [])
    const filters: Array<(r: Row) => boolean> = []
    let mode: 'select' | 'delete' = 'select'
    const runSelect = () =>
      rows.filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }))
    const runDelete = () => {
      const kept = rows.filter((r) => !filters.every((f) => f(r)))
      rows.length = 0
      rows.push(...kept)
    }
    const b = {
      select: () => {
        mode = 'select'
        return b
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val)
        return b
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]))
        return b
      },
      maybeSingle: async () => {
        const found = runSelect()
        return { data: found[0] ?? null, error: null }
      },
      delete: () => {
        mode = 'delete'
        return b
      },
      upsert: async (
        payload: Row | Row[],
        opts?: { onConflict?: string }
      ) => {
        const list = Array.isArray(payload) ? payload : [payload]
        const keys = (opts?.onConflict ?? 'id').split(',').map((k) => k.trim())
        for (const item of list) {
          const idx = rows.findIndex((r) => keys.every((k) => r[k] === item[k]))
          if (idx >= 0) rows[idx] = { ...rows[idx], ...item }
          else rows.push({ id: `row-${rows.length + 1}`, ...item })
        }
        return { error: null }
      },
      then: (resolve: (value: unknown) => unknown) => {
        if (mode === 'delete') {
          runDelete()
          return resolve({ data: null, error: null })
        }
        return resolve({ data: runSelect(), error: null })
      },
    }
    return b
  }
  return {
    tables,
    client: { from: builder } as unknown as SupabaseClient,
  }
}

function testLogger() {
  const lines: string[] = []
  const logger = createLogger('test', { sink: (l) => lines.push(l), level: 'debug' })
  return { logger, lines }
}

describe('createEncryptedSupabaseAuthStore', () => {
  it('round-trips creds and keys through AES-256-GCM encrypted rows', async () => {
    const { tables, client } = createFakeSupabase()
    const { logger, lines } = testLogger()
    const store = createEncryptedSupabaseAuthStore({ supabase: client, logger })

    const opened = await store.open('acc-1')
    expect(opened.state.creds.me).toBeUndefined()
    expect(await store.has('acc-1')).toBe(false)

    // Mutate creds the way Baileys does, then persist.
    opened.state.creds.me = {
      id: '15551230000:1@s.whatsapp.net',
      name: 'Shop',
    } as never
    await opened.saveCreds()

    expect(tables.whatsapp_auth_creds).toHaveLength(1)
    const storedCreds = String(tables.whatsapp_auth_creds[0].value)
    expect(storedCreds).not.toContain('15551230000')
    expect(storedCreds).not.toContain('Shop')
    expect(decrypt(storedCreds)).toContain('15551230000')

    // Signal keys round-trip with BufferJSON (Uint8Array / objects).
    const sessionBytes = new Uint8Array([1, 2, 3, 4, 5])
    await opened.state.keys.set({
      session: { '15559990000.0': sessionBytes },
      'pre-key': { 1: { public: new Uint8Array([9, 9]), private: new Uint8Array([8, 8]) } as never },
    })
    const fetched = await opened.state.keys.get('session', ['15559990000.0', 'missing'])
    expect(Array.from(fetched['15559990000.0'] as Uint8Array)).toEqual([1, 2, 3, 4, 5])
    expect(fetched.missing).toBeUndefined()

    const storedKey = String(tables.whatsapp_auth_keys[0].value)
    expect(storedKey).not.toContain('AQIDBAU')

    // A fresh store instance reads the persisted creds + keys back.
    const second = createEncryptedSupabaseAuthStore({ supabase: client, logger })
    expect(await second.has('acc-1')).toBe(true)
    const reopened = await second.open('acc-1')
    expect(reopened.state.creds.me).toMatchObject({ id: '15551230000:1@s.whatsapp.net' })
    const reread = await reopened.state.keys.get('session', ['15559990000.0'])
    expect(Array.from(reread['15559990000.0'] as Uint8Array)).toEqual([1, 2, 3, 4, 5])

    // null deletes a key row.
    await reopened.state.keys.set({ session: { '15559990000.0': null } })
    const afterDelete = await reopened.state.keys.get('session', ['15559990000.0'])
    expect(afterDelete['15559990000.0']).toBeUndefined()

    await second.clear('acc-1')
    expect(tables.whatsapp_auth_creds).toHaveLength(0)
    expect(tables.whatsapp_auth_keys).toHaveLength(0)
    expect(await second.has('acc-1')).toBe(false)

    // Nothing sensitive leaked into logs.
    expect(lines.join('\n')).not.toContain('15551230000')
  })

  it('propagates decrypt/read failures from has() instead of reporting missing creds', async () => {
    const { tables, client } = createFakeSupabase()
    const { logger } = testLogger()
    const store = createEncryptedSupabaseAuthStore({ supabase: client, logger })
    tables.whatsapp_auth_creds.push({ account_id: 'acc-1', value: 'corrupted-ciphertext' })
    await expect(store.has('acc-1')).rejects.toThrow()
  })

  it('isolates accounts', async () => {
    const { client } = createFakeSupabase()
    const { logger } = testLogger()
    const store = createEncryptedSupabaseAuthStore({ supabase: client, logger })
    const a = await store.open('acc-a')
    const b = await store.open('acc-b')
    a.state.creds.me = { id: '111@s.whatsapp.net' } as never
    await a.saveCreds()
    await a.state.keys.set({ session: { k: new Uint8Array([1]) } })
    expect(await store.has('acc-a')).toBe(true)
    expect(await store.has('acc-b')).toBe(false)
    expect((await b.state.keys.get('session', ['k'])).k).toBeUndefined()
  })
})

describe('createPostgresAuthStore', () => {
  function fakePool() {
    return {
      on: vi.fn(),
      end: vi.fn(async () => {}),
    }
  }

  function fakeAuthStore() {
    const closeAccount = vi.fn(async () => {})
    const saveCreds = vi.fn(async () => {})
    const closeStore = vi.fn(async () => {})
    const store = {
      account: vi.fn(async () => ({
        state: { creds: { me: { id: '1555@s.whatsapp.net' } }, keys: {} },
        saveCreds,
        close: closeAccount,
      })),
      listAccounts: vi.fn(async () => [
        { id: 'paired', jid: '1555@s.whatsapp.net' },
        { id: 'unpaired' },
      ]),
      deleteAccount: vi.fn(async () => true),
      close: closeStore,
    } as unknown as AuthStore
    return { store, closeAccount, saveCreds, closeStore }
  }

  it('opens accounts through openPostgresAuthStore with the dedicated schema', async () => {
    const pool = fakePool()
    const createPool = vi.fn(() => pool as never)
    const { store, saveCreds, closeAccount, closeStore } = fakeAuthStore()
    const openStore = vi.fn(async () => store)
    const { logger } = testLogger()

    const authStore = createPostgresAuthStore({
      dbUrl: 'postgresql://user:pw@db.example.co:5432/postgres',
      schema: 'whatsapp_auth',
      logger,
      createPool,
      openStore,
    })
    expect(authStore.backend).toBe('postgres')

    const opened = await authStore.open('acc-1')
    expect(createPool).toHaveBeenCalledWith(
      'postgresql://user:pw@db.example.co:5432/postgres',
      'whatsapp_auth'
    )
    expect(openStore).toHaveBeenCalledWith({
      pool,
      logger: expect.anything(),
    })
    expect(opened.state.creds.me).toMatchObject({ id: '1555@s.whatsapp.net' })
    await opened.saveCreds()
    expect(saveCreds).toHaveBeenCalledTimes(1)
    await opened.close()
    expect(closeAccount).toHaveBeenCalledTimes(1)

    expect(await authStore.has('paired')).toBe(true)
    expect(await authStore.has('unpaired')).toBe(false)
    expect(await authStore.has('unknown')).toBe(false)

    await authStore.clear('acc-1')
    expect(store.deleteAccount).toHaveBeenCalledWith('acc-1')

    await authStore.close()
    expect(closeStore).toHaveBeenCalledTimes(1)
    expect(pool.end).toHaveBeenCalledTimes(1)
  })

  it('propagates listAccounts errors from has()', async () => {
    const pool = fakePool()
    const { store } = fakeAuthStore()
    vi.mocked(store.listAccounts).mockRejectedValueOnce(new Error('db read failed'))
    const { logger } = testLogger()
    const authStore = createPostgresAuthStore({
      dbUrl: 'postgresql://u:p@h/db',
      schema: 'whatsapp_auth',
      logger,
      createPool: () => pool as never,
      openStore: vi.fn(async () => store),
    })
    await expect(authStore.has('acc-1')).rejects.toThrow('db read failed')
  })

  it('rejects an unsafe auth schema identifier before creating a pool', () => {
    const createPool = vi.fn()
    const { logger } = testLogger()
    expect(() =>
      createPostgresAuthStore({
        dbUrl: 'postgresql://u:p@h/db',
        schema: 'whatsapp_auth;drop schema public',
        logger,
        createPool: createPool as never,
      })
    ).toThrow(/schema/)
    expect(createPool).not.toHaveBeenCalled()
  })

  it('ends the pool and retries when opening the store fails', async () => {
    const pool = fakePool()
    const createPool = vi.fn(() => pool as never)
    const openStore = vi
      .fn()
      .mockRejectedValueOnce(new Error('schema version mismatch'))
      .mockResolvedValueOnce(fakeAuthStore().store)
    const { logger } = testLogger()
    const authStore = createPostgresAuthStore({
      dbUrl: 'postgresql://u:p@h/db',
      schema: 'whatsapp_auth',
      logger,
      createPool,
      openStore,
    })

    await expect(authStore.open('acc-1')).rejects.toThrow('schema version mismatch')
    expect(pool.end).toHaveBeenCalledTimes(1)

    await expect(authStore.open('acc-1')).resolves.toBeTruthy()
    expect(createPool).toHaveBeenCalledTimes(2)
  })
})

describe('createWorkerAuthStore', () => {
  it('picks the official Postgres store when SUPABASE_DB_URL is set', () => {
    const { client } = createFakeSupabase()
    const { logger } = testLogger()
    const authStore = createWorkerAuthStore({
      supabaseDbUrl: 'postgresql://u:p@h/db',
      authSchema: 'whatsapp_auth',
      supabase: client,
      logger,
      openStore: vi.fn(async () => ({}) as unknown as AuthStore),
      createPool: vi.fn(() => ({ on: vi.fn(), end: vi.fn() }) as never),
    })
    expect(authStore.backend).toBe('postgres')
  })

  it('falls back to the encrypted Supabase store without a direct DB URL', () => {
    const { client } = createFakeSupabase()
    const { logger } = testLogger()
    const authStore = createWorkerAuthStore({
      supabaseDbUrl: null,
      authSchema: 'whatsapp_auth',
      supabase: client,
      logger,
    })
    expect(authStore.backend).toBe('supabase-encrypted')
  })
})
