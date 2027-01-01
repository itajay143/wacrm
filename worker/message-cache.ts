/**
 * Persistent Baileys message protocol cache (migration 088).
 *
 * `BaileysSession.getMessage` answers retry receipts, poll decryption
 * and message-secret/addon lookups from memory first and falls back to
 * this store after a worker restart or cache eviction. The proto
 * `IMessage` is serialized with Baileys' BufferJSON codec and encrypted
 * with the existing ENCRYPTION_KEY keyring (`encrypt`/`decrypt`), so the
 * service-role-only table never holds plaintext protocol data.
 *
 * Growth is bounded by a TTL (`expires_at`) and per-account row/byte
 * caps enforced by `cleanup()` (the worker runs it periodically).
 */

import { BufferJSON, type WAMessage } from 'baileys'
import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt, encrypt } from '../src/lib/whatsapp/encryption'
import type { WorkerLogger } from './logger'

export interface WorkerMessageCache {
  get(accountId: string, messageId: string): Promise<unknown | null>
  put(accountId: string, message: WAMessage): Promise<void>
  clearAccount(accountId: string): Promise<void>
  cleanup(): Promise<number>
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createMessageCacheStore(
  options: MessageCacheStoreOptions
): WorkerMessageCache {
  const { supabase, logger } = options
  const now = options.now ?? (() => Date.now())
  const ttlMs = Math.max(1000, Math.floor(options.ttlMs ?? DEFAULT_MESSAGE_CACHE_TTL_MS))
  const maxRows = Math.max(1, Math.floor(options.maxRowsPerAccount ?? DEFAULT_MESSAGE_CACHE_MAX_ROWS))
  const maxBytes = Math.max(1024, Math.floor(options.maxBytesPerAccount ?? DEFAULT_MESSAGE_CACHE_MAX_BYTES))
  let encryptionWarned = false

  return {
    async get(accountId, messageId) {
      const id = typeof messageId === 'string' ? messageId.trim() : ''
      if (!accountId || !id) return null
      try {
        const { data, error } = await supabase
          .from(TABLE)
          .select('payload, expires_at')
          .eq('account_id', accountId)
          .eq('message_id', id)
          .maybeSingle()
        if (error) {
          logger.warn('reading cached message failed', {
            accountId,
            messageId: id,
            error: error.message,
          })
          return null
        }
        if (!data) return null
        const row = data as { payload?: unknown; expires_at?: unknown }
        const payload = typeof row.payload === 'string' ? row.payload : ''
        if (!payload) return null
        if (typeof row.expires_at === 'string') {
          const expiresAt = Date.parse(row.expires_at)
          if (Number.isFinite(expiresAt) && expiresAt <= now()) return null
        }
        try {
          const json = decrypt(payload)
          const parsed = JSON.parse(json, BufferJSON.reviver)
          return parsed && typeof parsed === 'object' ? parsed : null
        } catch (err) {
          logger.warn('decrypting cached message failed', {
            accountId,
            messageId: id,
            error: errorMessage(err),
          })
          return null
        }
      } catch (err) {
        logger.warn('reading cached message threw', {
          accountId,
          messageId: id,
          error: errorMessage(err),
        })
        return null
      }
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
      const row = {
        account_id: accountId,
        message_id: id,
        remote_jid: message.key.remoteJid ?? null,
        payload,
        payload_bytes: Buffer.byteLength(payload, 'utf8'),
        created_at: new Date(timestamp).toISOString(),
        expires_at: new Date(timestamp + ttlMs).toISOString(),
      }
      try {
        const { error } = await supabase
          .from(TABLE)
          .upsert(row, { onConflict: 'account_id,message_id' })
        if (error) {
          logger.warn('persisting cached message failed', {
            accountId,
            messageId: id,
            error: error.message,
          })
        }
      } catch (err) {
        logger.warn('persisting cached message threw', {
          accountId,
          messageId: id,
          error: errorMessage(err),
        })
      }
    },

    async clearAccount(accountId) {
      if (!accountId) return
      try {
        const { error } = await supabase
          .from(TABLE)
          .delete()
          .eq('account_id', accountId)
        if (error) {
          logger.warn('clearing cached messages failed', {
            accountId,
            error: error.message,
          })
        }
      } catch (err) {
        logger.warn('clearing cached messages threw', {
          accountId,
          error: errorMessage(err),
        })
      }
    },

    async cleanup() {
      try {
        const { data, error } = await supabase.rpc(
          'cleanup_whatsapp_message_cache',
          {
            p_max_rows: maxRows,
            p_max_bytes: maxBytes,
          }
        )
        if (error) {
          logger.warn('cleaning cached messages failed', { error: error.message })
          return 0
        }
        const deleted = typeof data === 'number' ? data : Number(data ?? 0)
        return Number.isFinite(deleted) ? deleted : 0
      } catch (err) {
        logger.warn('cleaning cached messages threw', { error: errorMessage(err) })
        return 0
      }
    },
  }
}
