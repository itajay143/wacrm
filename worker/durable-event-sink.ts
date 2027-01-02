/**
 * Durable inbound event sink (migration 088 + Phase 22.1 local spool).
 *
 * Write-ahead path for normalized inbound events:
 *
 *   1. `enqueue` first appends the batch to the local durable event spool
 *      (append + fsync, see `event-spool.ts`), then persists rows into
 *      `whatsapp_inbound_events` (unique dedupe key, per-account/chat
 *      ordering key) and removes the batch from the spool once the
 *      database write succeeds. On a database error the batch stays in
 *      the spool on disk (bounded, with backpressure) and in memory, and
 *      is retried on the timer; `enqueue` resolves only after the batch
 *      is durably on disk, so a crash before the retry cannot lose it —
 *      the next start replays the spool before accepting new events.
 *   2. A dispatcher claims pending rows with a lease, delivers them in
 *      one batch (HTTP POST to `/api/internal/whatsapp/events` for the
 *      dedicated worker, or direct `processInboundEvent` for the
 *      embedded worker), then records each row's state: processed,
 *      pending with backoff, or dead_letter after max attempts.
 *   3. Poison batches rejected with 400/413 are bisected by releasing
 *      the batch without consuming attempts and retrying one event at a
 *      time; a poison event is dead-lettered without blocking others.
 *   4. Pending/processing rows survive restarts (leases expire or are
 *      released on graceful stop), duplicates are suppressed by the
 *      dedupe key, ordering is preserved per account/chat by the claim
 *      RPC, and old processed/dead-letter rows are pruned periodically.
 */

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import type { WorkerEventSpoolStats } from '../src/lib/whatsapp/worker-protocol'
import {
  EventSpoolFullError,
  type LocalEventSpool,
} from './event-spool'
import {
  parseFailedEntries,
  type EventSink,
} from './event-forwarder'
import type { InboundEventRow, InboundOutboxStore } from './inbound-outbox'
import type { WorkerLogger } from './logger'

export interface DeliveryOutcome {
  /** True when the request itself succeeded (2xx or direct processing completed). */
  ok: boolean
  status: number | null
  /** Per-event failures reported by the app (partial ack). */
  failed: Array<{ index: number; error: string }>
  /** Error detail for a rejected/failed request. */
  error?: string
}

export type DurableEventDeliverer = (
  rows: InboundEventRow[],
  context: { logger: WorkerLogger }
) => Promise<DeliveryOutcome>

export type DurableTimer = ReturnType<typeof setTimeout>

export interface DurableEventSinkOptions {
  outbox: InboundOutboxStore
  logger: WorkerLogger
  deliver: DurableEventDeliverer
  baseDelayMs?: number
  maxDelayMs?: number
  batchSize?: number
  leaseSeconds?: number
  pollIntervalMs?: number
  cleanupIntervalMs?: number
  processedRetentionSeconds?: number
  deadLetterRetentionSeconds?: number
  flushOnStopMs?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => DurableTimer
  clearTimer?: (timer: DurableTimer) => void
  /** Drain recovered rows immediately on creation (default true). */
  autoStart?: boolean
  /**
   * Local durable spool written before every database persist attempt
   * (Phase 22.1). When omitted the sink keeps failed batches in memory
   * only (legacy behaviour, used by unit tests).
   */
  spool?: LocalEventSpool | null
  /** How long `enqueue` waits for spool space before rejecting (default 30 s). */
  spoolFullWaitMs?: number
}

export interface HttpDelivererOptions {
  appUrl: string
  secret: string
  logger?: WorkerLogger
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createHttpDeliverer(
  options: HttpDelivererOptions
): DurableEventDeliverer {
  const {
    appUrl,
    secret,
    logger,
    fetchImpl = fetch,
    timeoutMs = 15_000,
  } = options

  return async (rows) => {
    const events = rows.map((row) => row.payload)
    try {
      const response = await fetchImpl(
        `${appUrl}/api/internal/whatsapp/events`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify({ events }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      let body: unknown = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      const failed = parseFailedEntries(body, rows.length)
      if (response.ok) {
        return { ok: true, status: response.status, failed }
      }
      const bodyError =
        body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : null
      const detail = bodyError
        ? `HTTP ${response.status}: ${bodyError}`
        : `HTTP ${response.status}`
      return {
        ok: false,
        status: response.status,
        failed,
        error: detail.slice(0, 300),
      }
    } catch (err) {
      const message = errorMessage(err)
      logger?.warn('inbound event delivery failed', {
        count: rows.length,
        error: message,
      })
      return {
        ok: false,
        status: null,
        failed: [],
        error: message.slice(0, 300),
      }
    }
  }
}

export function createDirectDeliverer(options: {
  processEvent: (event: NormalizedInboundEvent) => Promise<void>
  logger: WorkerLogger
}): DurableEventDeliverer {
  const { processEvent, logger } = options
  return async (rows) => {
    const failed: Array<{ index: number; error: string }> = []
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      try {
        await processEvent(row.payload)
      } catch (err) {
        const message = errorMessage(err)
        logger.error('inbound event processing failed', {
          kind: row.payload?.kind,
          accountId: row.account_id,
          error: message,
        })
        failed.push({ index: i, error: message.slice(0, 300) })
      }
    }
    return { ok: true, status: 200, failed }
  }
}

export function createDurableEventSink(
  options: DurableEventSinkOptions
): EventSink {
  const {
    outbox,
    logger,
    deliver,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    batchSize = 20,
    leaseSeconds = 60,
    pollIntervalMs = 2000,
    cleanupIntervalMs = 300_000,
    processedRetentionSeconds = 604800,
    deadLetterRetentionSeconds = 2592000,
    flushOnStopMs = 10_000,
    now = () => Date.now(),
    autoStart = true,
    spool = null,
    spoolFullWaitMs = 30_000,
  } = options

  const setTimer =
    options.setTimer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      if (typeof timer === 'object' && timer && 'unref' in timer) {
        ;(timer as { unref(): void }).unref()
      }
      return timer
    })
  const clearTimerFn =
    options.clearTimer ?? ((timer: DurableTimer) => clearTimeout(timer))

  let stopping = false
  let stopDraining = false
  let running: Promise<void> | null = null
  let rerun = false
  let singleOnly = false
  let timer: DurableTimer | null = null
  let inFlight: InboundEventRow[] = []
  interface UnpersistedEntry {
    event: NormalizedInboundEvent
    spoolId: string | null
  }
  const unpersisted: UnpersistedEntry[] = []
  let persistTail: Promise<void> = Promise.resolve()
  let persistFailed = false
  let nextRetryAt = 0
  let lastCleanupAt = 0
  let cleaningUp = false

  function clearScheduled(): void {
    if (timer !== null) {
      clearTimerFn(timer)
      timer = null
    }
  }

  function scheduleNext(delayMs: number): void {
    if (stopping && !stopDraining) return
    clearScheduled()
    timer = setTimer(
      () => {
        timer = null
        onTimer()
      },
      Math.max(0, Math.floor(delayMs))
    )
  }

  function onTimer(): void {
    if (stopping && !stopDraining) return
    if (unpersisted.length > 0) {
      void queuePersist().then(() => kick())
    } else {
      void kick()
    }
  }

  function queuePersist(): Promise<void> {
    const task = persistTail.then(async () => {
      if (unpersisted.length === 0) return
      const batch = unpersisted.splice(0, unpersisted.length)
      try {
        await outbox.persist(batch.map((entry) => entry.event))
        persistFailed = false
        const spoolIds = batch
          .map((entry) => entry.spoolId)
          .filter((id): id is string => typeof id === 'string')
        if (spool && spoolIds.length > 0) {
          try {
            await spool.ack(spoolIds)
          } catch (err) {
            logger.warn('acknowledging spooled inbound events failed', {
              count: spoolIds.length,
              error: errorMessage(err),
            })
          }
        }
      } catch (err) {
        unpersisted.unshift(...batch)
        persistFailed = true
        logger.error('persisting inbound events failed', {
          count: batch.length,
          error: errorMessage(err),
        })
      }
    })
    persistTail = task.catch(() => undefined)
    return task
  }

  /**
   * Write the batch to the local durable spool before the database attempt.
   * A full spool applies backpressure (waits for space, then rejects so the
   * session logs the dropped batch instead of growing memory without bound).
   * Any other spool error degrades to the in-memory path.
   */
  async function appendToSpool(
    events: NormalizedInboundEvent[]
  ): Promise<string[]> {
    if (!spool) return []
    try {
      return await spool.append(events)
    } catch (err) {
      if (err instanceof EventSpoolFullError) {
        logger.warn('inbound event spool is full; waiting for space', {
          count: events.length,
          waitMs: spoolFullWaitMs,
        })
        const ok = await spool.waitForCapacity(events.length, spoolFullWaitMs)
        if (ok) {
          try {
            return await spool.append(events)
          } catch (retryErr) {
            if (!(retryErr instanceof EventSpoolFullError)) {
              logger.error(
                'local inbound event spool failed; continuing in memory',
                { count: events.length, error: errorMessage(retryErr) }
              )
              return []
            }
          }
        }
        logger.error('inbound event spool still full; rejecting event batch', {
          count: events.length,
          kinds: events.map((event) => event.kind),
        })
        throw new EventSpoolFullError(
          'inbound event spool is full after backpressure wait'
        )
      }
      logger.error('local inbound event spool failed; continuing in memory', {
        count: events.length,
        error: errorMessage(err),
      })
      return []
    }
  }

  function retryDelayFor(attempt: number): number {
    return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1))
  }

  function noteRetryDelay(delayMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs < 0) return
    const at = now() + delayMs
    nextRetryAt = nextRetryAt === 0 ? at : Math.min(nextRetryAt, at)
  }

  async function finalize(
    row: InboundEventRow,
    status: 'processed' | 'pending' | 'dead_letter',
    error?: string | null,
    retrySeconds?: number | null
  ): Promise<void> {
    try {
      const finalized = await outbox.complete(row.id, status, {
        error: error ?? null,
        retrySeconds: retrySeconds ?? null,
      })
      if (!finalized) {
        logger.debug('inbound event already finalized', {
          id: row.id,
          status,
        })
      }
    } catch (err) {
      logger.warn('completing inbound event failed', {
        id: row.id,
        status,
        error: errorMessage(err),
      })
    }
  }

  async function applyOutcome(
    rows: InboundEventRow[],
    outcome: DeliveryOutcome
  ): Promise<void> {
    if (outcome.ok) {
      singleOnly = false
      const failedMap = new Map(
        outcome.failed.map((entry) => [entry.index, entry.error])
      )
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (!failedMap.has(i)) {
          await finalize(row, 'processed')
          continue
        }
        const attempt = Math.max(1, row.attempts)
        const error = failedMap.get(i) ?? 'processing_failed'
        if (attempt >= row.max_attempts) {
          await finalize(row, 'dead_letter', error)
          continue
        }
        const delayMs = retryDelayFor(attempt)
        await finalize(row, 'pending', error, Math.ceil(delayMs / 1000))
        noteRetryDelay(delayMs)
      }
      return
    }

    if (outcome.status === 400 || outcome.status === 413) {
      if (rows.length > 1) {
        // Request validation rejected the batch. Release the whole batch
        // without consuming attempts and retry one event at a time so a
        // single poison event is isolated from the valid ones.
        singleOnly = true
        for (const row of rows) {
          try {
            await outbox.release(
              row.id,
              `batch rejected (${outcome.status})`
            )
          } catch (err) {
            logger.warn('releasing rejected inbound event batch failed', {
              id: row.id,
              error: errorMessage(err),
            })
          }
        }
        nextRetryAt = now()
        return
      }
      singleOnly = false
      await finalize(
        rows[0],
        'dead_letter',
        outcome.error ?? `rejected_invalid (${outcome.status})`
      )
      return
    }

    singleOnly = false
    for (const row of rows) {
      const attempt = Math.max(1, row.attempts)
      const error =
        outcome.error ?? `delivery_failed (${outcome.status ?? 'network'})`
      if (attempt >= row.max_attempts) {
        await finalize(row, 'dead_letter', error)
        continue
      }
      const delayMs = retryDelayFor(attempt)
      await finalize(row, 'pending', error, Math.ceil(delayMs / 1000))
      noteRetryDelay(delayMs)
    }
    logger.warn('inbound event delivery rejected', {
      status: outcome.status,
      count: rows.length,
      error: outcome.error ?? null,
    })
  }

  async function drain(): Promise<void> {
    while (!stopping || stopDraining) {
      const limit = singleOnly ? 1 : batchSize
      let rows: InboundEventRow[]
      try {
        rows = await outbox.claim(limit, leaseSeconds)
      } catch (err) {
        logger.warn('claiming inbound events failed', {
          error: errorMessage(err),
        })
        nextRetryAt = now() + Math.min(pollIntervalMs, baseDelayMs)
        return
      }
      if (rows.length === 0) {
        if (singleOnly) singleOnly = false
        return
      }
      if (stopping && !stopDraining) {
        for (const row of rows) {
          try {
            await outbox.release(row.id, 'worker stopping')
          } catch (err) {
            logger.warn('releasing claimed inbound event on stop failed', {
              id: row.id,
              error: errorMessage(err),
            })
          }
        }
        return
      }
      inFlight = rows
      let outcome: DeliveryOutcome
      try {
        outcome = await deliver(rows, { logger })
      } catch (err) {
        outcome = {
          ok: false,
          status: null,
          failed: [],
          error: errorMessage(err),
        }
      } finally {
        inFlight = []
      }
      await applyOutcome(rows, outcome)
      if (stopping && !stopDraining) return
    }
  }

  async function runCleanupIfDue(): Promise<void> {
    if (cleaningUp) return
    const current = now()
    if (lastCleanupAt !== 0 && current - lastCleanupAt < cleanupIntervalMs) {
      return
    }
    lastCleanupAt = current
    cleaningUp = true
    try {
      const deleted = await outbox.cleanup({
        processedRetentionSeconds,
        deadLetterRetentionSeconds,
        limit: 1000,
      })
      if (deleted > 0) {
        logger.info('pruned old inbound event rows', { deleted })
      }
    } catch (err) {
      logger.warn('cleaning inbound events failed', {
        error: errorMessage(err),
      })
    } finally {
      cleaningUp = false
    }
  }

  function kick(): Promise<void> {
    if (stopping && !stopDraining) return running ?? Promise.resolve()
    if (running) {
      rerun = true
      return running
    }
    clearScheduled()
    running = (async () => {
      do {
        rerun = false
        if (unpersisted.length > 0) await queuePersist()
        if (unpersisted.length === 0) await drain()
        if (!stopping || stopDraining) await runCleanupIfDue()
      } while (rerun && (!stopping || stopDraining))
    })().finally(() => {
      running = null
      if (!stopping || stopDraining) {
        const current = now()
        let delay = pollIntervalMs
        if (persistFailed && unpersisted.length > 0) {
          delay = Math.min(delay, baseDelayMs)
        }
        if (nextRetryAt > current) {
          delay = Math.min(delay, nextRetryAt - current)
        } else if (nextRetryAt > 0) {
          nextRetryAt = 0
        }
        scheduleNext(delay)
      }
    })
    return running
  }

  async function flush(): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await persistTail
      if (unpersisted.length > 0) await queuePersist()
      if (unpersisted.length > 0) return
      await kick()
      await persistTail
      if (unpersisted.length === 0 && !running) return
    }
  }

  // Startup replay: records left in the local spool are loaded into
  // `unpersisted` and persisted before any new events (enqueue awaits
  // spoolReady, queuePersist chains on persistTail, and the load completion
  // kicks the loop so recovered events are persisted immediately).
  const spoolReady: Promise<void> = spool
    ? spool
        .load()
        .then((records) => {
          if (records.length === 0) return
          for (const record of records) {
            unpersisted.push({ event: record.event, spoolId: record.id })
          }
          logger.info('loaded spooled inbound events for replay', {
            count: records.length,
          })
        })
        .catch((err) => {
          logger.error('loading the inbound event spool failed', {
            error: errorMessage(err),
          })
        })
    : Promise.resolve()
  if (spool) {
    persistTail = spoolReady.then(() => undefined)
    void spoolReady.then(() => {
      if (!stopping) void kick()
    })
  }

  const sink: EventSink = {
    async enqueue(events) {
      if (stopping || events.length === 0) return
      // Wait for the startup spool replay to populate `unpersisted` first so
      // recovered events keep their original order ahead of new ones.
      await spoolReady
      if (stopping) return
      const spoolIds = await appendToSpool(events)
      for (let i = 0; i < events.length; i++) {
        unpersisted.push({ event: events[i], spoolId: spoolIds[i] ?? null })
      }
      const persisted = queuePersist()
      void persisted.then(() => kick())
      return persisted
    },

    flush,

    stats(): WorkerEventSpoolStats {
      const spoolStats = spool?.stats()
      return {
        unpersisted: unpersisted.length,
        spoolEvents: spoolStats?.events ?? 0,
        spoolBytes: spoolStats?.bytes ?? 0,
        spoolMaxEvents: spoolStats?.maxEvents ?? 0,
        spoolMaxBytes: spoolStats?.maxBytes ?? 0,
      }
    },

    async stop() {
      if (stopping) return
      stopping = true
      stopDraining = true
      clearScheduled()
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null
      const deadline = new Promise<void>((resolve) => {
        deadlineTimer = setTimeout(resolve, flushOnStopMs)
        if (
          typeof deadlineTimer === 'object' &&
          deadlineTimer &&
          'unref' in deadlineTimer
        ) {
          ;(deadlineTimer as { unref(): void }).unref()
        }
      })
      try {
        await Promise.race([flush(), deadline])
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer)
      }
      clearScheduled()
      stopDraining = false
      const claimed = inFlight.splice(0, inFlight.length)
      for (const row of claimed) {
        try {
          await outbox.release(row.id, 'worker stopping')
        } catch (err) {
          logger.warn('releasing inbound event on stop failed', {
            id: row.id,
            error: errorMessage(err),
          })
        }
      }
      const stillPending = unpersisted.length
      const spooledPending = unpersisted.filter((entry) => entry.spoolId).length
      if (stillPending > 0) {
        if (spooledPending === stillPending) {
          logger.info('inbound events left in the local spool for replay', {
            count: stillPending,
          })
        } else {
          logger.error('inbound events were not persisted or spooled before stop', {
            count: stillPending - spooledPending,
          })
        }
      }
      await spool?.close().catch((err) => {
        logger.warn('closing the inbound event spool failed', {
          error: errorMessage(err),
        })
      })
      logger.info('durable event sink stopped', {
        released: claimed.length,
        unpersisted: stillPending,
        spooled: spooledPending,
      })
    },
  }

  if (autoStart) {
    void kick()
  }

  return sink
}
