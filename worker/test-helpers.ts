import { tmpdir } from 'node:os'
import path from 'node:path'

import { vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import type { SessionStatus, WorkerSessionSnapshot } from '../src/lib/whatsapp/worker-protocol'
import type { WorkerConfig } from './config'
import { createLogger, type WorkerLogger } from './logger'

export type Row = Record<string, unknown>

export interface RpcResult {
  data?: unknown
  error?: { message: string } | null
}

export type RpcHandler = (
  name: string,
  args: Record<string, unknown>
) => RpcResult | Promise<RpcResult>

export interface FakeSupabaseOptions {
  tables?: Record<string, Row[]>
  rpc?: RpcHandler
}

function jsonContains(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false
    return expected.every((item) =>
      actual.some((candidate) => jsonContains(candidate, item))
    )
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false
    return Object.entries(expected as Record<string, unknown>).every(([key, value]) =>
      jsonContains((actual as Record<string, unknown>)[key], value)
    )
  }
  return actual === expected
}

/**
 * In-memory stand-in for the service-role Supabase client: query builder
 * with select/eq/in/limit/maybeSingle/update/delete/upsert plus RPCs.
 */
export function createFakeSupabase(options: FakeSupabaseOptions = {}) {
  const tables: Record<string, Row[]> = { ...options.tables }
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const updates: Array<{
    table: string
    patch: Row
    filters: Array<[string, unknown]>
  }> = []
  const upserts: Array<{ table: string; payload: Row; onConflict: string }> = []

  function builder(table: string) {
    const rows = (tables[table] ??= [])
    const filters: Array<(r: Row) => boolean> = []
    const filterPairs: Array<[string, unknown]> = []
    let mode: 'select' | 'update' | 'delete' = 'select'
    let patch: Row | null = null
    let limitCount: number | null = null
    let countMode = false
    let headMode = false
    let orderSpec: { column: string; ascending: boolean } | null = null

    const runSelect = () => {
      let matched = rows
        .filter((r) => filters.every((f) => f(r)))
        .map((r) => ({ ...r }))
      if (orderSpec) {
        const { column, ascending } = orderSpec
        matched = matched.sort((a, b) => {
          const av = a[column]
          const bv = b[column]
          if (av === bv) return 0
          const cmp = (av ?? '') > (bv ?? '') ? 1 : -1
          return ascending ? cmp : -cmp
        })
      }
      if (limitCount !== null) matched = matched.slice(0, limitCount)
      return matched
    }

    const b = {
      select: (_columns?: unknown, opts?: { count?: string; head?: boolean }) => {
        mode = 'select'
        countMode = opts?.count === 'exact'
        headMode = Boolean(opts?.head)
        return b
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val)
        filterPairs.push([col, val])
        return b
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]))
        filterPairs.push([col, vals])
        return b
      },
      contains: (col: string, val: unknown) => {
        filters.push((r) => jsonContains(r[col], val))
        filterPairs.push([col, val])
        return b
      },
      limit: (n: number) => {
        limitCount = n
        return b
      },
      order: (column: string, opts?: { ascending?: boolean }) => {
        orderSpec = { column, ascending: opts?.ascending !== false }
        return b
      },
      not: (col: string, op: string, val: unknown) => {
        if (op === 'is' && val === null) {
          filters.push((r) => r[col] !== null && r[col] !== undefined)
        }
        return b
      },
      gte: (col: string, val: unknown) => {
        filters.push((r) => {
          const value = r[col]
          return value !== null && value !== undefined && String(value) >= String(val)
        })
        return b
      },
      lte: (col: string, val: unknown) => {
        filters.push((r) => {
          const value = r[col]
          return value !== null && value !== undefined && String(value) <= String(val)
        })
        return b
      },
      lt: (col: string, val: unknown) => {
        filters.push((r) => {
          const value = r[col]
          return value !== null && value !== undefined && String(value) < String(val)
        })
        return b
      },
      gt: (col: string, val: unknown) => {
        filters.push((r) => {
          const value = r[col]
          return value !== null && value !== undefined && String(value) > String(val)
        })
        return b
      },
      maybeSingle: async () => {
        const found = runSelect()
        return { data: found[0] ?? null, error: null }
      },
      update: (p: Row) => {
        mode = 'update'
        patch = p
        return b
      },
      delete: () => {
        mode = 'delete'
        return b
      },
      upsert: async (
        payload: Row | Row[],
        opts?: { onConflict?: string; ignoreDuplicates?: boolean }
      ) => {
        const list = Array.isArray(payload) ? payload : [payload]
        const onConflict = opts?.onConflict ?? 'id'
        const keys = onConflict.split(',').map((k) => k.trim())
        for (const item of list) {
          upserts.push({ table, payload: { ...item }, onConflict })
          const idx = rows.findIndex((r) => keys.every((k) => r[k] === item[k]))
          if (idx >= 0) {
            if (!opts?.ignoreDuplicates) rows[idx] = { ...rows[idx], ...item }
          } else {
            rows.push({ ...item })
          }
        }
        return { error: null }
      },
      then: (resolve: (value: unknown) => unknown) => {
        if (mode === 'update') {
          updates.push({ table, patch: patch ?? {}, filters: filterPairs })
          for (const row of rows) {
            if (filters.every((f) => f(row))) Object.assign(row, patch)
          }
          return resolve({ data: null, error: null })
        }
        if (mode === 'delete') {
          const kept = rows.filter((r) => !filters.every((f) => f(r)))
          rows.length = 0
          rows.push(...kept)
          return resolve({ data: null, error: null })
        }
        const matched = runSelect()
        if (countMode) {
          return resolve({
            data: headMode ? null : matched,
            count: matched.length,
            error: null,
          })
        }
        return resolve({ data: matched, error: null })
      },
    }
    return b
  }

  const rpc = vi.fn(
    async (name: string, args: Record<string, unknown> = {}) => {
      rpcCalls.push({ name, args })
      if (!options.rpc) return { data: null, error: null }
      const result = await options.rpc(name, args)
      return { data: result.data ?? null, error: result.error ?? null }
    }
  )

  return {
    tables,
    rpcCalls,
    updates,
    upserts,
    rpc,
    client: { from: builder, rpc } as unknown as SupabaseClient,
  }
}

export function testLogger(name = 'test') {
  const lines: string[] = []
  const logger: WorkerLogger = createLogger(name, {
    sink: (line) => lines.push(line),
    level: 'debug',
  })
  return { logger, lines }
}

export function makeTestConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    workerId: 'worker-test',
    supabaseUrl: 'https://project.supabase.co',
    supabaseServiceRoleKey: 'service-role-key',
    supabaseDbUrl: null,
    workerSecret: 'test-worker-secret-0123456789',
    port: 3100,
    host: '127.0.0.1',
    appUrl: 'http://app:3000',
    authSchema: 'whatsapp_auth',
    encryptionConfigured: true,
    embedded: false,
    sendRatePerSec: 10,
    sendBurst: 10,
    leaseSeconds: 90,
    heartbeatIntervalMs: 30_000,
    commandPollIntervalMs: 2000,
    queuePollIntervalMs: 1000,
    eventMaxAttempts: 3,
    messageCacheTtlMs: 7 * 24 * 60 * 60 * 1000,
    messageCacheMaxRows: 2000,
    messageCacheMaxBytes: 25 * 1024 * 1024,
    messageCacheMemoryMax: 500,
    messageCacheCleanupIntervalMs: 300_000,
    mediaConcurrency: 3,
    pendingReactionSweepIntervalMs: 60_000,
    eventSpoolDir: path.join(tmpdir(), 'wacrm-inbound-spool-test'),
    eventSpoolMaxBytes: 64 * 1024 * 1024,
    eventSpoolMaxEvents: 10_000,
    eventSpoolMaxAgeHours: 168,
    eventSpoolFullWaitMs: 30_000,
    eventPollIntervalMs: 2000,
    eventLeaseSeconds: 60,
    eventRetryBaseMs: 1000,
    eventRetryMaxMs: 30_000,
    eventBatchSize: 20,
    eventCleanupIntervalMs: 300_000,
    eventProcessedRetentionHours: 168,
    eventDeadLetterRetentionHours: 720,
    logLevel: 'debug',
    ...overrides,
  }
}

export function makeSnapshot(
  accountId: string,
  status: SessionStatus,
  overrides: Partial<WorkerSessionSnapshot> = {}
): WorkerSessionSnapshot {
  return {
    accountId,
    status,
    qr: null,
    meJid: null,
    meLid: null,
    phoneE164: null,
    pushName: null,
    lastConnectedAt: null,
    lastDisconnectCode: null,
    lastError: null,
    reconnectAttempts: 0,
    workerId: 'worker-test',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  }
}

export function createFakeSession(
  accountId: string,
  initialStatus: SessionStatus = 'disconnected'
) {
  const session = {
    status: initialStatus,
    getStatus: vi.fn(() => session.status),
    snapshot: vi.fn(() =>
      makeSnapshot(accountId, session.status, { workerId: 'worker-test' })
    ),
    start: vi.fn(async () => {
      session.status = 'pairing'
      return session.snapshot()
    }),
    stop: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {
      session.status = 'disconnected'
      return session.snapshot()
    }),
    logout: vi.fn(async () => {
      session.status = 'logged_out'
      return session.snapshot()
    }),
    restart: vi.fn(async () => {
      session.status = 'connecting'
      return session.snapshot()
    }),
    isConnected: vi.fn(() => session.status === 'connected'),
    sendText: vi.fn(async () => ({
      providerMessageId: 'OUT-1',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-1', fromMe: true },
      timestamp: 1_700_000_200,
    })),
    sendReaction: vi.fn(async () => ({
      providerMessageId: 'OUT-2',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-2', fromMe: true },
      timestamp: 1_700_000_201,
    })),
    sendTyping: vi.fn(async () => {}),
    sendMedia: vi.fn(async () => ({
      providerMessageId: 'OUT-3',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-3', fromMe: true },
      timestamp: 1_700_000_202,
    })),
    sendTemplate: vi.fn(async () => ({
      providerMessageId: 'OUT-4',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-4', fromMe: true },
      timestamp: 1_700_000_203,
    })),
    sendInteractive: vi.fn(async () => ({
      providerMessageId: 'OUT-5',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-5', fromMe: true },
      timestamp: 1_700_000_204,
    })),
    cacheStats: vi.fn(() => ({ memoryHits: 0, memoryMisses: 0 })),
  }
  return session
}
