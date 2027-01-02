/**
 * Local durable spool for normalized inbound events (Phase 22.1).
 *
 * The durable event sink writes every event batch here (append + fsync)
 * BEFORE attempting to persist it into `whatsapp_inbound_events`. That
 * closes the crash window where a database outage kept a failed batch
 * only in memory:
 *
 *   - normal path: append to spool -> persist to Postgres -> ack (remove)
 *     from the spool. The spool is empty when everything is healthy.
 *   - database outage: events stay in the spool on disk (bounded by
 *     `maxEvents` / `maxBytes`) and are retried by the sink's timer.
 *   - crash / restart: `load()` returns the remaining records in append
 *     order and the sink persists them before accepting new events.
 *   - duplicate prevention: the database `dedupe_key` unique constraint
 *     (upsert ignoreDuplicates) and the app-side processed receipts make
 *     replaying a record that was already persisted harmless.
 *
 * Storage format: one JSON object per line in `<dir>/inbound-events.ndjson`
 * (`{"v":1,"id","t","enc"|"ev"}`). Payloads are encrypted with the
 * existing ENCRYPTION_KEY keyring when configured; without a key they are
 * stored as plaintext JSON with 0600 file permissions in a 0700 directory
 * (a warning is logged once). The directory is created on first use.
 *
 * Limits and backpressure: `append` throws `EventSpoolFullError` when the
 * spool is at capacity; the sink waits for space (`waitForCapacity`) and
 * rejects the batch only after the configured wait elapses.
 *
 * Unavoidable limits (documented, not hidden):
 *   - the spool is local disk: losing the host/volume loses spooled events
 *     (mount a persistent volume in containers to survive re-creation);
 *   - a crash between the WhatsApp socket receiving a frame and the
 *     session calling the sink is upstream of the spool;
 *   - records older than `maxAgeMs` are dropped on load so a replay days
 *     later cannot re-run side effects whose receipts were pruned.
 */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { decrypt, encrypt } from '../src/lib/whatsapp/encryption'
import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import type { WorkerLogger } from './logger'

export class EventSpoolFullError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EventSpoolFullError'
  }
}

export interface SpooledEvent {
  id: string
  event: NormalizedInboundEvent
  recordedAt: number
}

export interface EventSpoolStats {
  events: number
  bytes: number
  maxEvents: number
  maxBytes: number
}

export interface LocalEventSpool {
  /** Append events durably (fsync) and return their spool record ids in order. */
  append(events: NormalizedInboundEvent[]): Promise<string[]>
  /** Remove records that were persisted to the database (durable rewrite). */
  ack(ids: string[]): Promise<void>
  /** Records left from a previous run, in append order. */
  load(): Promise<SpooledEvent[]>
  stats(): EventSpoolStats
  /** Wait until `count` more events fit, or the timeout passes. */
  waitForCapacity(count: number, timeoutMs: number): Promise<boolean>
  close(): Promise<void>
}

export interface LocalEventSpoolOptions {
  /** Directory holding the spool file (default: os.tmpdir()/wacrm-inbound-spool). */
  dir?: string
  logger: WorkerLogger
  /** Hard cap on spooled event count (default 10000). */
  maxEvents?: number
  /** Hard cap on spooled bytes (default 64 MiB). */
  maxBytes?: number
  /** Drop records older than this on load (default 7 days; 0 disables). */
  maxAgeMs?: number
  now?: () => number
  /** Store plaintext JSON lines (0600) even when an encryption key is configured. */
  disableEncryption?: boolean
}

export const DEFAULT_EVENT_SPOOL_MAX_EVENTS = 10_000
export const DEFAULT_EVENT_SPOOL_MAX_BYTES = 64 * 1024 * 1024
export const DEFAULT_EVENT_SPOOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const FILE_NAME = 'inbound-events.ndjson'

interface SpoolRecord {
  event: NormalizedInboundEvent
  line: string
  bytes: number
  recordedAt: number
}

interface DiskRecord {
  v?: unknown
  id?: unknown
  t?: unknown
  enc?: unknown
  ev?: unknown
}

export function defaultEventSpoolDir(): string {
  return path.join(os.tmpdir(), 'wacrm-inbound-spool')
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isNormalizedEvent(value: unknown): value is NormalizedInboundEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const kind = (value as { kind?: unknown }).kind
  return kind === 'message' || kind === 'reaction' || kind === 'status'
}

export function createLocalEventSpool(
  options: LocalEventSpoolOptions
): LocalEventSpool {
  const dir = options.dir?.trim() || defaultEventSpoolDir()
  const file = path.join(dir, FILE_NAME)
  const logger = options.logger
  const now = options.now ?? (() => Date.now())
  const maxEvents = Math.max(1, Math.floor(options.maxEvents ?? DEFAULT_EVENT_SPOOL_MAX_EVENTS))
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? DEFAULT_EVENT_SPOOL_MAX_BYTES))
  const maxAgeMs = Math.max(0, Math.floor(options.maxAgeMs ?? DEFAULT_EVENT_SPOOL_MAX_AGE_MS))

  const records = new Map<string, SpoolRecord>()
  let bytes = 0
  let loaded = false
  let handle: fs.FileHandle | null = null
  let chain: Promise<void> = Promise.resolve()
  let encryptionWarned = false
  let signalWaiters = new Set<() => void>()

  function notifyWaiters(): void {
    const waiters = [...signalWaiters]
    signalWaiters = new Set()
    for (const wake of waiters) wake()
  }

  function waitForSignal(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        signalWaiters.delete(finish)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(1, ms))
      if (typeof timer === 'object' && timer && 'unref' in timer) {
        ;(timer as { unref(): void }).unref()
      }
      signalWaiters.add(finish)
    })
  }

  function enqueueFs<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn)
    chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  async function syncDir(): Promise<void> {
    try {
      const dirHandle = await fs.open(dir, 'r')
      try {
        await dirHandle.sync()
      } finally {
        await dirHandle.close()
      }
    } catch {
      // Directory fsync is unsupported on some filesystems; rename is still atomic.
    }
  }

  function serialize(event: NormalizedInboundEvent, id: string, timestamp: number): string {
    const json = JSON.stringify(event)
    let record: Record<string, unknown>
    if (!options.disableEncryption) {
      try {
        record = { v: 1, id, t: timestamp, enc: encrypt(json) }
      } catch (err) {
        if (!encryptionWarned) {
          encryptionWarned = true
          logger.warn(
            'event spool encryption unavailable; storing spooled events as plaintext (0600)',
            { error: errorMessage(err) }
          )
        }
        record = { v: 1, id, t: timestamp, ev: event }
      }
    } else {
      record = { v: 1, id, t: timestamp, ev: event }
    }
    return `${JSON.stringify(record)}\n`
  }

  async function ensureHandle(): Promise<fs.FileHandle> {
    if (handle) return handle
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const opened = await fs.open(file, 'a', 0o600)
    try {
      await opened.chmod(0o600)
    } catch {
      // chmod is best effort (e.g. restricted filesystems)
    }
    handle = opened
    return opened
  }

  async function closeHandle(): Promise<void> {
    if (!handle) return
    const current = handle
    handle = null
    await current.close().catch(() => undefined)
  }

  async function rewrite(): Promise<void> {
    await closeHandle()
    if (records.size === 0) {
      const truncated = await fs.open(file, 'w', 0o600)
      try {
        await truncated.sync()
      } finally {
        await truncated.close()
      }
      return
    }
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    const parts: string[] = []
    for (const record of records.values()) parts.push(record.line)
    const tmpHandle = await fs.open(tmp, 'w', 0o600)
    try {
      await tmpHandle.write(parts.join(''))
      await tmpHandle.sync()
    } finally {
      await tmpHandle.close()
    }
    await fs.rename(tmp, file)
    await syncDir()
  }

  async function loadLocked(): Promise<void> {
    if (loaded) return
    loaded = true
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        logger.warn('reading inbound event spool failed; starting with an empty spool', {
          error: errorMessage(err),
        })
      }
      return
    }
    let corrupt = 0
    let undecryptable = 0
    let expired = 0
    let dropped = 0
    const current = now()
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed: DiskRecord
      try {
        parsed = JSON.parse(trimmed) as DiskRecord
      } catch {
        corrupt += 1
        dropped += 1
        continue
      }
      const id = typeof parsed.id === 'string' ? parsed.id : ''
      if (parsed.v !== 1 || !id) {
        corrupt += 1
        dropped += 1
        continue
      }
      let event: unknown = null
      if (typeof parsed.enc === 'string') {
        try {
          event = JSON.parse(decrypt(parsed.enc))
        } catch {
          undecryptable += 1
          dropped += 1
          continue
        }
      } else if (parsed.ev !== undefined) {
        event = parsed.ev
      }
      if (!isNormalizedEvent(event)) {
        corrupt += 1
        dropped += 1
        continue
      }
      const recordedAt = typeof parsed.t === 'number' && Number.isFinite(parsed.t) ? parsed.t : 0
      if (maxAgeMs > 0 && recordedAt > 0 && current - recordedAt > maxAgeMs) {
        expired += 1
        dropped += 1
        continue
      }
      if (records.has(id)) continue
      const recordLine = `${trimmed}\n`
      const size = Buffer.byteLength(recordLine, 'utf8')
      records.set(id, { event, line: recordLine, bytes: size, recordedAt })
      bytes += size
    }
    if (dropped > 0) {
      logger.warn('dropped unusable records while loading the inbound event spool', {
        corrupt,
        undecryptable,
        expired,
        remaining: records.size,
      })
      await rewrite()
    }
  }

  function fits(count: number, extraBytes: number): boolean {
    if (records.size === 0) return count <= maxEvents || extraBytes <= maxBytes
    return records.size + count <= maxEvents && bytes + extraBytes <= maxBytes
  }

  return {
    append(events) {
      return enqueueFs(async () => {
        await loadLocked()
        if (events.length === 0) return []
        const timestamp = now()
        const prepared: Array<{ id: string; line: string; bytes: number; event: NormalizedInboundEvent }> = []
        let addedBytes = 0
        for (const event of events) {
          const id = randomUUID()
          const line = serialize(event, id, timestamp)
          const size = Buffer.byteLength(line, 'utf8')
          prepared.push({ id, line, bytes: size, event })
          addedBytes += size
        }
        const overCap =
          records.size + prepared.length > maxEvents || bytes + addedBytes > maxBytes
        // An empty spool always accepts one batch so an oversized single batch
        // cannot wedge the worker permanently; it is logged as a warning.
        if (overCap && records.size > 0) {
          throw new EventSpoolFullError(
            `inbound event spool is full (${records.size} events, ${bytes} bytes; limits ${maxEvents} events / ${maxBytes} bytes)`
          )
        }
        if (overCap) {
          logger.warn('inbound event batch exceeds spool capacity; accepting it into the empty spool', {
            count: prepared.length,
            bytes: addedBytes,
            maxEvents,
            maxBytes,
          })
        }
        const text = prepared.map((entry) => entry.line).join('')
        const opened = await ensureHandle()
        try {
          await opened.write(text)
          await opened.sync()
        } catch (err) {
          // A partial write could leave a broken trailing line; rebuild the file
          // from the records we know are complete and report the failure.
          await rewrite().catch(() => undefined)
          throw err
        }
        for (const entry of prepared) {
          records.set(entry.id, {
            event: entry.event,
            line: entry.line,
            bytes: entry.bytes,
            recordedAt: timestamp,
          })
        }
        bytes += addedBytes
        notifyWaiters()
        return prepared.map((entry) => entry.id)
      })
    },

    ack(ids) {
      return enqueueFs(async () => {
        await loadLocked()
        let removed = 0
        for (const id of ids) {
          const record = records.get(id)
          if (!record) continue
          records.delete(id)
          bytes -= record.bytes
          removed += 1
        }
        if (removed === 0) return
        await rewrite()
        notifyWaiters()
      })
    },

    load() {
      return enqueueFs(async () => {
        await loadLocked()
        const list: SpooledEvent[] = []
        for (const [id, record] of records) {
          list.push({ id, event: record.event, recordedAt: record.recordedAt })
        }
        return list
      })
    },

    stats() {
      return { events: records.size, bytes, maxEvents, maxBytes }
    },

    async waitForCapacity(count, timeoutMs) {
      // Wall-clock deadline (the injected `now` only timestamps records).
      const deadline = Date.now() + Math.max(0, timeoutMs)
      for (;;) {
        if (fits(count, 0)) return true
        const remaining = deadline - Date.now()
        if (remaining <= 0) return false
        await waitForSignal(Math.min(remaining, 250))
      }
    },

    close() {
      return enqueueFs(async () => {
        await closeHandle()
      })
    },
  }
}
