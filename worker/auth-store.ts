/**
 * Baileys auth-state adapter.
 *
 * Two backends:
 *
 * 1. `postgres` (primary) — Baileys' official Postgres auth store
 *    (`openPostgresAuthStore` from `baileys` over `pg`), reached through
 *    SUPABASE_DB_URL. Its whatsmeow-compatible tables live in the
 *    dedicated `whatsapp_auth` schema (migration 077), selected via the
 *    connection's `search_path`. Opening an account also claims it: a
 *    second opener takes over and the old socket is closed with
 *    `connectionReplaced` on its next save.
 *
 * 2. `supabase-encrypted` (fallback) — when no direct database
 *    connection is available: BufferJSON payloads encrypted with the
 *    existing ENCRYPTION_KEY keyring and stored in the service-role-only
 *    `whatsapp_auth_creds` / `whatsapp_auth_keys` tables (migration 077).
 *    Single-socket ownership is then enforced by the
 *    `whatsapp_sessions` lease in SessionManager.
 *
 * Auth state is session-hijack material: nothing here logs creds, keys
 * or decrypted payloads.
 */

import {
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  openPostgresAuthStore,
  type AuthenticationState,
  type AuthStore,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from 'baileys'
import type { SupabaseClient } from '@supabase/supabase-js'
import { Pool } from 'pg'

import { decrypt, encrypt } from '../src/lib/whatsapp/encryption'
import { createBaileysLogger, type WorkerLogger } from './logger'

export interface OpenedAuthState {
  state: AuthenticationState
  saveCreds(): Promise<void>
  close(): Promise<void>
}

export interface WorkerAuthStore {
  readonly backend: 'postgres' | 'supabase-encrypted'
  /** Opens (or creates) the account's auth state. */
  open(accountId: string): Promise<OpenedAuthState>
  /** True when the account has paired credentials on disk/DB. */
  has(accountId: string): Promise<boolean>
  /** Deletes the account's credentials and keys (logout / 401). */
  clear(accountId: string): Promise<void>
  /** Releases pooled resources. */
  close(): Promise<void>
}

export interface PostgresAuthStoreOptions {
  dbUrl: string
  schema: string
  logger: WorkerLogger
  /** Test seam: replaces openPostgresAuthStore. */
  openStore?: typeof openPostgresAuthStore
  /** Test seam: replaces pg Pool construction. */
  createPool?: (dbUrl: string, schema: string) => Pool
}

const AUTH_SCHEMA_PATTERN = /^[a-z_][a-z0-9_]*$/

export function createPostgresAuthStore(
  options: PostgresAuthStoreOptions
): WorkerAuthStore {
  const { dbUrl, schema, logger } = options
  if (!AUTH_SCHEMA_PATTERN.test(schema)) {
    throw new Error(
      'auth schema must be a plain lowercase identifier (letters, digits, underscores)'
    )
  }
  const openStore = options.openStore ?? openPostgresAuthStore
  const createPool =
    options.createPool ??
    ((url: string, searchPath: string) => {
      const pool = new Pool({
        connectionString: url,
        options: `-c search_path=${searchPath}`,
        keepAlive: true,
        connectionTimeoutMillis: 30_000,
        query_timeout: 60_000,
        idle_in_transaction_session_timeout: 60_000,
      })
      pool.on('error', (err) => {
        logger.error('postgres auth pool error', { error: err })
      })
      return pool
    })

  let pool: Pool | null = null
  let storePromise: Promise<AuthStore> | null = null

  async function getStore(): Promise<AuthStore> {
    if (!storePromise) {
      pool = createPool(dbUrl, schema)
      const currentPool = pool
      storePromise = openStore({
        pool: currentPool,
        logger: createBaileysLogger(logger.child('baileys-auth')) as never,
      }).catch(async (err) => {
        storePromise = null
        try {
          await currentPool.end()
        } catch {
          // pool already broken
        }
        pool = null
        throw err
      })
    }
    return storePromise
  }

  return {
    backend: 'postgres',

    async open(accountId) {
      const store = await getStore()
      const opened = await store.account(accountId)
      return {
        state: opened.state,
        saveCreds: () => opened.saveCreds(),
        close: () => opened.close(),
      }
    },

    async has(accountId) {
      const store = await getStore()
      const accounts = await store.listAccounts()
      return accounts.some((account) => account.id === accountId && Boolean(account.jid))
    },

    async clear(accountId) {
      const store = await getStore()
      await store.deleteAccount(accountId)
    },

    async close() {
      if (storePromise) {
        try {
          const store = await storePromise
          await store.close()
        } catch (err) {
          logger.warn('closing postgres auth store failed', { error: err })
        }
        storePromise = null
      }
      if (pool) {
        try {
          await pool.end()
        } catch {
          // already closed
        }
        pool = null
      }
    },
  }
}

export interface EncryptedAuthStoreOptions {
  supabase: SupabaseClient
  logger: WorkerLogger
}

const CREDS_TABLE = 'whatsapp_auth_creds'
const KEYS_TABLE = 'whatsapp_auth_keys'

function serializeEncrypted(value: unknown): string {
  return encrypt(JSON.stringify(value, BufferJSON.replacer))
}

function deserializeEncrypted<T>(payload: string): T {
  return JSON.parse(decrypt(payload), BufferJSON.reviver) as T
}

export function createEncryptedSupabaseAuthStore(
  options: EncryptedAuthStoreOptions
): WorkerAuthStore {
  const { supabase, logger } = options

  async function loadCreds(accountId: string) {
    const { data, error } = await supabase
      .from(CREDS_TABLE)
      .select('value')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      throw new Error(`whatsapp auth creds read failed: ${error.message}`)
    }
    if (!data?.value) return initAuthCreds()
    return deserializeEncrypted<AuthenticationState['creds']>(data.value)
  }

  async function saveCredsRow(accountId: string, creds: AuthenticationState['creds']) {
    const value = serializeEncrypted(creds)
    const { error } = await supabase
      .from(CREDS_TABLE)
      .upsert({ account_id: accountId, value }, { onConflict: 'account_id' })
    if (error) {
      throw new Error(`whatsapp auth creds save failed: ${error.message}`)
    }
  }

  function createKeys(accountId: string): SignalKeyStore {
    return {
      async get<T extends keyof SignalDataTypeMap>(
        type: T,
        ids: string[]
      ): Promise<{ [id: string]: SignalDataTypeMap[T] }> {
        if (ids.length === 0) return {}
        const { data, error } = await supabase
          .from(KEYS_TABLE)
          .select('key_id, value')
          .eq('account_id', accountId)
          .eq('key_type', type)
          .in('key_id', ids)
        if (error) {
          throw new Error(`whatsapp auth keys read failed: ${error.message}`)
        }
        const result: { [id: string]: SignalDataTypeMap[T] } = {}
        for (const row of data ?? []) {
          try {
            result[row.key_id as string] = deserializeEncrypted<SignalDataTypeMap[T]>(
              row.value as string
            )
          } catch (err) {
            logger.warn('skipping unreadable auth key record', {
              keyType: String(type),
              error: err,
            })
          }
        }
        return result
      },

      async set(data) {
        const upserts: Array<Record<string, unknown>> = []
        const deletes: Array<{ type: string; id: string }> = []
        for (const [type, entries] of Object.entries(data)) {
          if (!entries) continue
          for (const [id, value] of Object.entries(entries)) {
            if (value === undefined) continue
            if (value === null) {
              deletes.push({ type, id })
            } else {
              upserts.push({
                account_id: accountId,
                key_type: type,
                key_id: id,
                value: serializeEncrypted(value),
              })
            }
          }
        }
        if (upserts.length > 0) {
          const { error } = await supabase
            .from(KEYS_TABLE)
            .upsert(upserts, { onConflict: 'account_id,key_type,key_id' })
          if (error) {
            throw new Error(`whatsapp auth keys save failed: ${error.message}`)
          }
        }
        for (const entry of deletes) {
          const { error } = await supabase
            .from(KEYS_TABLE)
            .delete()
            .eq('account_id', accountId)
            .eq('key_type', entry.type)
            .eq('key_id', entry.id)
          if (error) {
            throw new Error(`whatsapp auth key delete failed: ${error.message}`)
          }
        }
      },

      async clear() {
        const { error } = await supabase
          .from(KEYS_TABLE)
          .delete()
          .eq('account_id', accountId)
        if (error) {
          throw new Error(`whatsapp auth keys clear failed: ${error.message}`)
        }
      },
    }
  }

  return {
    backend: 'supabase-encrypted',

    async open(accountId) {
      const creds = await loadCreds(accountId)
      const rawKeys = createKeys(accountId)
      const cachedKeys = makeCacheableSignalKeyStore(
        rawKeys,
        createBaileysLogger(logger.child('baileys-keys')) as never
      )
      return {
        state: { creds, keys: cachedKeys },
        saveCreds: () => saveCredsRow(accountId, creds),
        close: async () => {
          // The Supabase store has no open connection or lock to release;
          // creds are saved on every creds.update.
        },
      }
    },

    async has(accountId) {
      // Let DB/decrypt errors propagate: callers must distinguish "no
      // credentials row" from "could not read credentials" so a transient
      // outage or keyring mismatch does not mark a healthy session logged_out.
      const creds = await loadCreds(accountId)
      return Boolean(creds.me?.id)
    },

    async clear(accountId) {
      const { error: keysError } = await supabase
        .from(KEYS_TABLE)
        .delete()
        .eq('account_id', accountId)
      if (keysError) {
        throw new Error(`whatsapp auth keys clear failed: ${keysError.message}`)
      }
      const { error: credsError } = await supabase
        .from(CREDS_TABLE)
        .delete()
        .eq('account_id', accountId)
      if (credsError) {
        throw new Error(`whatsapp auth creds clear failed: ${credsError.message}`)
      }
    },

    async close() {
      // nothing pooled
    },
  }
}

export function createWorkerAuthStore(options: {
  supabaseDbUrl: string | null
  authSchema: string
  supabase: SupabaseClient
  logger: WorkerLogger
  openStore?: typeof openPostgresAuthStore
  createPool?: (dbUrl: string, schema: string) => Pool
}): WorkerAuthStore {
  if (options.supabaseDbUrl) {
    return createPostgresAuthStore({
      dbUrl: options.supabaseDbUrl,
      schema: options.authSchema,
      logger: options.logger,
      openStore: options.openStore,
      createPool: options.createPool,
    })
  }
  return createEncryptedSupabaseAuthStore({
    supabase: options.supabase,
    logger: options.logger,
  })
}
