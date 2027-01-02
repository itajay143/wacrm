import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WAMessage } from 'baileys'

import {
  createMessageCacheStore,
  DEFAULT_MESSAGE_CACHE_TTL_MS,
} from './message-cache'
import { createFakeSupabase, testLogger } from './test-helpers'

const ACCOUNT = 'acc-1'
const KEY_HEX = '11'.repeat(32)
const originalKey = process.env.ENCRYPTION_KEY
const originalKeys = process.env.ENCRYPTION_KEYS

beforeEach(() => {
  process.env.ENCRYPTION_KEY = KEY_HEX
  delete process.env.ENCRYPTION_KEYS
})

afterEach(() => {
  if (originalKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = originalKey
  if (originalKeys === undefined) delete process.env.ENCRYPTION_KEYS
  else process.env.ENCRYPTION_KEYS = originalKeys
})

function message(
  id: string,
  content: Record<string, unknown> = { conversation: 'hello' },
  key: Partial<{ remoteJid: string; fromMe: boolean; participant: string }> = {}
): WAMessage {
  return {
    key: {
      id,
      remoteJid: '15551230000@s.whatsapp.net',
      fromMe: false,
      ...key,
    },
    message: content,
  } as unknown as WAMessage
}

function setup(overrides: Partial<Parameters<typeof createMessageCacheStore>[0]> = {}) {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const rpcResult: { value: { data: unknown; error: { message: string } | null } } = {
    value: { data: 4, error: null },
  }
  const putResult: { value: { data: unknown; error: { message: string } | null } } = {
    value: { data: 0, error: null },
  }
  const db = createFakeSupabase({
    tables: { whatsapp_message_cache: [] },
    rpc: (name, args) => {
      rpcCalls.push({ name, args })
      if (name === 'put_whatsapp_message_cache') {
        if (putResult.value.error) return putResult.value
        const rows = db.tables.whatsapp_message_cache
        const existing = rows.find(
          (row) =>
            row.account_id === args.p_account_id &&
            row.message_id === args.p_message_id
        )
        const stored = {
          account_id: args.p_account_id,
          message_id: args.p_message_id,
          remote_jid: args.p_remote_jid,
          from_me: args.p_from_me,
          participant: args.p_participant,
          payload: args.p_payload,
          payload_bytes: args.p_payload_bytes,
          created_at: args.p_created_at,
          expires_at: args.p_expires_at,
        }
        if (existing) Object.assign(existing, stored)
        else rows.push(stored)
        return putResult.value
      }
      return rpcResult.value
    },
  })
  let nowMs = 1_700_000_000_000
  const { logger, lines } = testLogger('message-cache-test')
  const store = createMessageCacheStore({
    supabase: db.client,
    logger,
    now: () => nowMs,
    ttlMs: 60_000,
    maxRowsPerAccount: 500,
    maxBytesPerAccount: 1024 * 1024,
    ...overrides,
  })
  return {
    db,
    store,
    lines,
    rpcCalls,
    rpcResult,
    putResult,
    advance: (ms: number) => {
      nowMs += ms
    },
    now: () => nowMs,
  }
}

describe('message cache store', () => {
  it('encrypts protocol data at rest and round-trips it with Buffer fields and key metadata', async () => {
    const ctx = setup()
    const payload = {
      imageMessage: {
        mimetype: 'image/jpeg',
        jpegThumbnail: Buffer.from([1, 2, 3, 255]),
        caption: 'secret caption',
      },
    }
    await ctx.store.put(
      ACCOUNT,
      message('MSG-1', payload, { fromMe: true, participant: '200@lid' })
    )

    expect(ctx.db.tables.whatsapp_message_cache).toHaveLength(1)
    const row = ctx.db.tables.whatsapp_message_cache[0]
    expect(row).toMatchObject({
      account_id: ACCOUNT,
      message_id: 'MSG-1',
      remote_jid: '15551230000@s.whatsapp.net',
      from_me: true,
      participant: '200@lid',
    })
    expect(String(row.payload)).not.toContain('secret caption')
    expect(String(row.payload)).not.toContain('jpegThumbnail')
    expect(Number(row.payload_bytes)).toBe(Buffer.byteLength(String(row.payload), 'utf8'))
    expect(Date.parse(String(row.expires_at))).toBe(ctx.now() + 60_000)
    expect(ctx.rpcCalls[0]).toEqual({
      name: 'put_whatsapp_message_cache',
      args: expect.objectContaining({
        p_account_id: ACCOUNT,
        p_message_id: 'MSG-1',
        p_remote_jid: '15551230000@s.whatsapp.net',
        p_from_me: true,
        p_participant: '200@lid',
        p_max_rows: 500,
        p_max_bytes: 1024 * 1024,
      }),
    })

    const loaded = await ctx.store.get(ACCOUNT, 'MSG-1')
    expect(loaded).not.toBeNull()
    expect(loaded).toMatchObject({
      remoteJid: '15551230000@s.whatsapp.net',
      fromMe: true,
      participant: '200@lid',
    })
    const proto = loaded!.message as {
      imageMessage: { mimetype: string; caption: string; jpegThumbnail: Buffer }
    }
    expect(proto.imageMessage.mimetype).toBe('image/jpeg')
    expect(proto.imageMessage.caption).toBe('secret caption')
    expect(Buffer.isBuffer(proto.imageMessage.jpegThumbnail)).toBe(true)
    expect([...proto.imageMessage.jpegThumbnail]).toEqual([1, 2, 3, 255])
  })

  it('returns null for missing and expired rows', async () => {
    const ctx = setup()
    expect(await ctx.store.get(ACCOUNT, 'MISSING')).toBeNull()
    await ctx.store.put(ACCOUNT, message('MSG-1'))
    expect(await ctx.store.get(ACCOUNT, 'MSG-1')).not.toBeNull()
    ctx.advance(60_001)
    expect(await ctx.store.get(ACCOUNT, 'MSG-1')).toBeNull()
  })

  it('slides the TTL when a row is read in the second half of its lifetime', async () => {
    const ctx = setup()
    await ctx.store.put(ACCOUNT, message('MSG-1'))
    const row = ctx.db.tables.whatsapp_message_cache[0]

    // More than half the TTL remains: no write.
    ctx.advance(10_000)
    expect(await ctx.store.get(ACCOUNT, 'MSG-1')).not.toBeNull()
    expect(ctx.db.updates).toHaveLength(0)

    // Less than half remains: expires_at is pushed a full TTL from now.
    ctx.advance(40_000)
    expect(await ctx.store.get(ACCOUNT, 'MSG-1')).not.toBeNull()
    await Promise.resolve()
    expect(ctx.db.updates).toHaveLength(1)
    expect(ctx.db.updates[0]).toMatchObject({
      table: 'whatsapp_message_cache',
      patch: { expires_at: new Date(ctx.now() + 60_000).toISOString() },
    })
    expect(Date.parse(String(row.expires_at))).toBe(ctx.now() + 60_000)

    // Still readable well past the original expiry because of the slide.
    ctx.advance(50_000)
    expect(await ctx.store.get(ACCOUNT, 'MSG-1')).not.toBeNull()
  })

  it('does not slide an expired row', async () => {
    const ctx = setup()
    await ctx.store.put(ACCOUNT, message('MSG-1'))
    ctx.advance(60_001)
    expect(await ctx.store.get(ACCOUNT, 'MSG-1')).toBeNull()
    await Promise.resolve()
    expect(ctx.db.updates).toHaveLength(0)
  })

  it('returns null and warns when the payload cannot be decrypted', async () => {
    const ctx = setup()
    ctx.db.tables.whatsapp_message_cache.push({
      account_id: ACCOUNT,
      message_id: 'BAD',
      payload: 'not-an-encrypted-value',
      expires_at: new Date(ctx.now() + 60_000).toISOString(),
    })
    expect(await ctx.store.get(ACCOUNT, 'BAD')).toBeNull()
    expect(ctx.lines.join('\n')).toContain('decrypting cached message failed')
  })

  it('replaces an existing message row on re-put', async () => {
    const ctx = setup()
    await ctx.store.put(ACCOUNT, message('MSG-1', { conversation: 'first' }))
    await ctx.store.put(ACCOUNT, message('MSG-1', { conversation: 'second' }))
    expect(ctx.db.tables.whatsapp_message_cache).toHaveLength(1)
    const loaded = await ctx.store.get(ACCOUNT, 'MSG-1')
    expect((loaded!.message as { conversation: string }).conversation).toBe('second')
  })

  it('scopes rows by account and clears only one account', async () => {
    const ctx = setup()
    await ctx.store.put('acc-1', message('MSG-1'))
    await ctx.store.put('acc-2', message('MSG-1'))
    expect(await ctx.store.get('acc-1', 'MSG-1')).not.toBeNull()
    expect(await ctx.store.get('acc-2', 'MSG-1')).not.toBeNull()
    await ctx.store.clearAccount('acc-1')
    expect(await ctx.store.get('acc-1', 'MSG-1')).toBeNull()
    expect(await ctx.store.get('acc-2', 'MSG-1')).not.toBeNull()
  })

  it('skips persistence when encryption is not configured and warns once', async () => {
    delete process.env.ENCRYPTION_KEY
    delete process.env.ENCRYPTION_KEYS
    const ctx = setup()
    await ctx.store.put(ACCOUNT, message('MSG-1'))
    await ctx.store.put(ACCOUNT, message('MSG-2'))
    expect(ctx.db.tables.whatsapp_message_cache).toHaveLength(0)
    expect(ctx.rpcCalls).toHaveLength(0)
    const warnings = ctx.lines.filter((line) =>
      line.includes('message cache encryption unavailable')
    )
    expect(warnings).toHaveLength(1)
  })

  it('ignores messages without an id or content', async () => {
    const ctx = setup()
    await ctx.store.put(ACCOUNT, { key: { id: '', remoteJid: null, fromMe: false } } as unknown as WAMessage)
    await ctx.store.put(ACCOUNT, { key: { id: 'EMPTY', remoteJid: null, fromMe: false } } as unknown as WAMessage)
    expect(ctx.db.tables.whatsapp_message_cache).toHaveLength(0)
    expect(ctx.rpcCalls).toHaveLength(0)
  })

  it('counts rows pruned on write and exposes cache stats', async () => {
    const ctx = setup()
    ctx.putResult.value = { data: 2, error: null }
    await ctx.store.put(ACCOUNT, message('MSG-1'))
    expect(ctx.lines.join('\n')).toContain('pruned cached messages on write')

    ctx.putResult.value = { data: 0, error: null }
    await ctx.store.put(ACCOUNT, message('MSG-2'))
    expect(await ctx.store.cleanup()).toBe(4)
    expect(await ctx.store.get(ACCOUNT, 'MISSING')).toBeNull()
    expect(await ctx.store.get(ACCOUNT, 'MSG-2')).not.toBeNull()

    expect(ctx.store.stats()).toEqual({
      persistedHits: 1,
      persistedMisses: 1,
      prunedOnWrite: 2,
      cleanupDeleted: 4,
    })
  })

  it('calls the cleanup RPC with the configured caps and handles failures', async () => {
    const ctx = setup()
    expect(await ctx.store.cleanup()).toBe(4)
    expect(ctx.rpcCalls).toEqual([
      {
        name: 'cleanup_whatsapp_message_cache',
        args: { p_max_rows: 500, p_max_bytes: 1024 * 1024 },
      },
    ])

    ctx.rpcResult.value = { data: null, error: { message: 'rpc down' } }
    expect(await ctx.store.cleanup()).toBe(0)
    expect(ctx.lines.join('\n')).toContain('cleaning cached messages failed')
  })

  it('uses the default TTL of seven days', async () => {
    const ctx = setup({ ttlMs: undefined })
    await ctx.store.put(ACCOUNT, message('MSG-1'))
    const row = ctx.db.tables.whatsapp_message_cache[0]
    expect(Date.parse(String(row.expires_at))).toBe(
      ctx.now() + DEFAULT_MESSAGE_CACHE_TTL_MS
    )
  })

  it('returns null and warns when the database read fails', async () => {
    const logger = testLogger('message-cache-test').logger
    const store = createMessageCacheStore({
      supabase: {
        from: () => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: null,
                  error: { message: 'db down' },
                }),
              }),
            }),
          }),
        }),
      } as never,
      logger,
    })
    expect(await store.get(ACCOUNT, 'MSG-1')).toBeNull()
  })

  it('swallows persistence errors without throwing', async () => {
    const { logger, lines } = testLogger('message-cache-test')
    const store = createMessageCacheStore({
      supabase: {
        rpc: async () => ({ error: { message: 'write failed' } }),
      } as never,
      logger,
    })
    await expect(store.put(ACCOUNT, message('MSG-1'))).resolves.toBeUndefined()
    expect(lines.join('\n')).toContain('persisting cached message failed')
  })

  it('supports the vi.spy cleanup path for delete errors', async () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { logger, lines } = testLogger('message-cache-test')
      const store = createMessageCacheStore({
        supabase: {
          from: () => ({
            delete: () => ({
              eq: async () => ({ error: { message: 'delete failed' } }),
            }),
          }),
        } as never,
        logger,
      })
      await store.clearAccount(ACCOUNT)
      expect(lines.join('\n')).toContain('clearing cached messages failed')
    } finally {
      spy.mockRestore()
    }
  })
})
