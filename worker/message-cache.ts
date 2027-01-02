/**
 * Persistent Baileys message protocol cache (migration 088, extended by
 * migration 096).
 *
 * `BaileysSession.getMessage` answers retry receipts, poll decryption
 * and message-secret/addon lookups from memory first and falls back to
 * this store after a worker restart or cache eviction. The proto
 * `IMessage` is serialized with Baileys' BufferJSON codec and encrypted
 * with the existing ENCRYPTION_KEY keyring (`encrypt`/`decrypt`), so the
 * service-role-only table never holds plaintext protocol data.
 *
 * Retention (Phase 22.2): sliding TTL on read, write-time per-account
 * row/byte caps via `put_whatsapp_message_cache` (cleanup stays the
 * periodic backstop), stored key metadata (remote_jid / from_me /
 * participant) and lookup counters exposed through `stats()` for
 * `/health`. `get()` returns null on any miss (absent, expired,
 * undecryptable, error) — see the bounded-retrieval contract in
 * docs/whatsapp-web-baileys.md.
 */

import { BufferJSON, type WAMessage } from 'baileys'
import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt, encrypt } from '../src/lib/whatsapp/encryption'
import type { WorkerLogger } from './logger'

export interface CachedProtocolMessage {
  /** The cached Baileys proto.IMessage (revived). */
  message: unknown
  /** Key metadata stored with the row (null for pre-096 rows). */
  remoteJid: string | null
  fromMe: boolean | null
  participant: string | null
}

export interface MessageCacheStoreStats {
  persistedHits: number
  persistedMisses: number
  prunedOnWrite: number
  cleanupDeleted: number
}

export interface WorkerMessageCache {
  get(accountId: string, messageId: string): Promise<CachedProtocolMessage | null>
  put(accountId: string, message: WAMessage): Promise<void>
  clearAccount(accountId: string): Promise<void>
  cleanup(): Promise<number>
  stats(): MessageCacheStoreStats
}

export interface MessageCacheStoreOptions {
  supabase: SupabaseClient
  logger: WorkerLogger
  now?: () => number
  /** How long a cached message stays retrievable (default 7 days). */
  ttlMs?: number
  /** Maximum cached messages per account (default 2000). */
  maxRowsPerAccount?: number
  /** Maximum encrypted payload bytes per account (default 25 MiB). */
  maxBytesPerAccount?: number
}

export const DEFAULT_MESSAGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_MESSAGE_CACHE_MAX_ROWS = 2000
export const DEFAULT_MESSAGE_CACHE_MAX_BYTES = 25 * 1024 * 1024

const TABLE = 'whatsapp_message_cache'

const errorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err)
const asString = (value: unknown) =>
  typeof value === 'string' && value ? value : null

export function createMessageCacheStore(
  options: MessageCacheStoreOptions
): WorkerMessageCache {
  const { supabase, logger } = options
  const now = options.now ?? (() => Date.now())
  const ttlMs = Math.max(1000, Math.floor(options.ttlMs ?? DEFAULT_MESSAGE_CACHE_TTL_MS))
  const maxRows = Math.max(1, Math.floor(options.maxRowsPerAccount ?? DEFAULT_MESSAGE_CACHE_MAX_ROWS))
  const maxBytes = Math.max(1024, Math.floor(options.maxBytesPerAccount ?? DEFAULT_MESSAGE_CACHE_MAX_BYTES))
  let encryptionWarned = false
  const stats: MessageCacheStoreStats = {
    persistedHits: 0,
    persistedMisses: 0,
    prunedOnWrite: 0,
    cleanupDeleted: 0,
  }

  async function loadEntry(
    accountId: string,
    id: string
  ): Promise<CachedProtocolMessage | null> {
    try {
      const { data, error } = await supabase
        .from(TABLE)
        .select('payload, expires_at, remote_jid, from_me, participant')
        .eq('account_id', accountId)
        .eq('message_id', id)
        .maybeSingle()
      if (error) {
        logger.warn('reading cached message failed', { accountId, error: error.message })
        return null
      }
      const row = data as {
        payload?: unknown
        expires_at?: unknown
        remote_jid?: unknown
        from_me?: unknown
        participant?: unknown
      } | null
      if (!row || typeof row.payload !== 'string' || !row.payload) return null
      const expiresAt = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : NaN
      if (Number.isFinite(expiresAt) && expiresAt <= now()) return null
      let parsed: unknown
      try {
        parsed = JSON.parse(decrypt(row.payload), BufferJSON.reviver)
      } catch (err) {
        logger.warn('decrypting cached message failed', { accountId, error: errorMessage(err) })
        return null
      }
      if (!parsed || typeof parsed !== 'object') return null
      if (Number.isFinite(expiresAt) && expiresAt - now() < ttlMs / 2) {
        // Sliding TTL: a row read in the second half of its lifetime gets
        // a full TTL from now, so retries keep resolving while in use.
        void Promise.resolve(
          supabase
            .from(TABLE)
            .update({ expires_at: new Date(now() + ttlMs).toISOString() })
            .eq('account_id', accountId)
            .eq('message_id', id)
        ).catch(() => undefined)
      }
      return {
        message: parsed,
        remoteJid: asString(row.remote_jid),
        fromMe: typeof row.from_me === 'boolean' ? row.from_me : null,
        participant: asString(row.participant),
      }
    } catch (err) {
      logger.warn('reading cached message threw', { accountId, error: errorMessage(err) })
      return null
    }
  }

  return {
    async get(accountId, messageId) {
      const id = typeof messageId === 'string' ? messageId.trim() : ''
      const entry = accountId && id ? await loadEntry(accountId, id) : null
      if (entry) stats.persistedHits += 1
      else stats.persistedMisses += 1
      return entry
    },

    async put(accountId, message) {
      const id = message?.key?.id?.trim()
      if (!accountId || !id || !message?.message) return
      let payload: string
      try {
        payload = encrypt(JSON.stringify(message.message, BufferJSON.replacer))
      } catch (err) {
        if (!encryptionWarned) {
          encryptionWarned = true
          logger.warn(
            'message cache encryption unavailable; keeping protocol data in memory only',
            { accountId, error: errorMessage(err) }
          )
        }
        return
      }
      const timestamp = now()
      try {
        const { data, error } = await supabase.rpc('put_whatsapp_message_cache', {
          p_account_id: accountId,
          p_message_id: id,
          p_remote_jid: message.key.remoteJid ?? null,
          p_from_me: Boolean(message.key.fromMe),
          p_participant: message.key.participant ?? null,
          p_payload: payload,
          p_payload_bytes: Buffer.byteLength(payload, 'utf8'),
          p_created_at: new Date(timestamp).toISOString(),
          p_expires_at: new Date(timestamp + ttlMs).toISOString(),
          p_max_rows: maxRows,
          p_max_bytes: maxBytes,
        })
        if (error) {
          logger.warn('persisting cached message failed', { accountId, error: error.message })
          return
        }
        const pruned = Number(data ?? 0)
        if (pruned > 0) {
          stats.prunedOnWrite += pruned
          logger.info('pruned cached messages on write', { accountId, messageId: id, pruned })
        }
      } catch (err) {
        logger.warn('persisting cached message threw', { accountId, error: errorMessage(err) })
      }
    },

    async clearAccount(accountId) {
      if (!accountId) return
      try {
        const { error } = await supabase.from(TABLE).delete().eq('account_id', accountId)
        if (error) logger.warn('clearing cached messages failed', { accountId, error: error.message })
      } catch (err) {
        logger.warn('clearing cached messages threw', { accountId, error: errorMessage(err) })
      }
    },

    async cleanup() {
      try {
        const { data, error } = await supabase.rpc('cleanup_whatsapp_message_cache', {
          p_max_rows: maxRows,
          p_max_bytes: maxBytes,
        })
        if (error) {
          logger.warn('cleaning cached messages failed', { error: error.message })
          return 0
        }
        const deleted = Number(data ?? 0)
        if (!Number.isFinite(deleted)) return 0
        stats.cleanupDeleted += deleted
        return deleted
      } catch (err) {
        logger.warn('cleaning cached messages threw', { error: errorMessage(err) })
        return 0
      }
    },

    stats() {
      return { ...stats }
    },
  }
}
