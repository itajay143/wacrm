/**
 * Worker → app inbound event delivery.
 *
 * Dedicated worker: POSTs normalized events to
 * `${WHATSAPP_APP_URL}/api/internal/whatsapp/events` with the shared
 * worker secret. Delivery is per-event: the app acknowledges each event
 * independently and returns the indexes it could not process, so a
 * poison event never drops later valid events and transient failures
 * retry only the failed events (with backoff) before dead-lettering them.
 *
 * Embedded worker: calls the shared inbound pipeline directly (no HTTP
 * hop, no secret needed).
 */

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import type { WorkerEventSpoolStats } from '../src/lib/whatsapp/worker-protocol'
import type { WorkerLogger } from './logger'

export interface EventSink {
  /**
   * Queue events for delivery. Durable sinks return a promise that
   * resolves after the events are durably stored (local spool append +
   * persist attempt); callers may await it before continuing so a crash
   * after a successful enqueue cannot lose the event. A failed persist
   * keeps the batch in the local spool (Phase 22.1) and memory for the
   * sink's retry timer.
   */
  enqueue(events: NormalizedInboundEvent[]): void | Promise<void>
  flush(): Promise<void>
  /** Flush queued events (bounded by the sink's stop deadline), then stop. */
  stop(): Promise<void> | void
  /** Optional inbound-event durability stats for worker /health. */
  stats?(): WorkerEventSpoolStats
}

export interface HttpEventSinkOptions {
  appUrl: string
  secret: string
  logger: WorkerLogger
  maxAttempts?: number
  baseDelayMs?: number
  batchSize?: number
  /** Soft threshold above which an overflow warning is logged (events are kept, never dropped). */
  maxQueueLength?: number
  /** Maximum time stop() waits for queued events to drain. */
  flushOnStopMs?: number
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

interface PendingEvent {
  event: NormalizedInboundEvent
  attempts: number
}

interface BatchOutcome {
  ok: boolean
  status: number | null
  failedIndexes: number[]
}

export interface FailedEventEntry {
  index: number
  error: string
}

export function parseFailedEntries(
  body: unknown,
  count: number
): FailedEventEntry[] {
  if (!body || typeof body !== 'object') return []
  const failed = (body as { failed?: unknown }).failed
  if (!Array.isArray(failed)) return []
  const entries = new Map<number, string>()
  for (const item of failed) {
    const index =
      typeof item === 'number'
        ? item
        : item && typeof item === 'object' && typeof (item as { index?: unknown }).index === 'number'
          ? ((item as { index: number }).index)
          : null
    if (index === null || index < 0 || index >= count) continue
    const error =
      item &&
      typeof item === 'object' &&
      typeof (item as { error?: unknown }).error === 'string'
        ? (item as { error: string }).error
        : 'Event processing failed'
    entries.set(index, error)
  }
  return [...entries.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, error]) => ({ index, error }))
}

function parseFailedIndexes(body: unknown, count: number): number[] {
  return parseFailedEntries(body, count).map((entry) => entry.index)
}

export function createHttpEventSink(options: HttpEventSinkOptions): EventSink {
  const {
    appUrl,
    secret,
    logger,
    maxAttempts = 5,
    baseDelayMs = 1000,
    batchSize = 50,
    maxQueueLength = 1000,
    flushOnStopMs = 10_000,
    fetchImpl = fetch,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options

  const queue: PendingEvent[] = []
  let draining: Promise<void> | null = null
  let accepting = true
  let forceStop = false
  let resolveForceStop: (() => void) | null = null
  const forceStopPromise = new Promise<void>((resolve) => {
    resolveForceStop = resolve
  })
  let singleOnly = false
  let overflowWarned = false

  function removeEntry(entry: PendingEvent): void {
    const idx = queue.indexOf(entry)
    if (idx >= 0) queue.splice(idx, 1)
  }

  function deadLetter(entries: PendingEvent[], reason: string): void {
    for (const entry of entries) removeEntry(entry)
    logger.error('dropping undelivered events after retries (dead-lettered)', {
      count: entries.length,
      maxAttempts,
      reason,
      kinds: entries.map((entry) => entry.event.kind),
    })
  }

  async function sendBatch(batch: PendingEvent[]): Promise<BatchOutcome> {
    try {
      const response = await fetchImpl(`${appUrl}/api/internal/whatsapp/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({ events: batch.map((entry) => entry.event) }),
        signal: AbortSignal.timeout(15_000),
      })
      let body: unknown = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (response.ok) {
        return {
          ok: true,
          status: response.status,
          failedIndexes: parseFailedIndexes(body, batch.length),
        }
      }
      return {
        ok: false,
        status: response.status,
        failedIndexes: parseFailedIndexes(body, batch.length),
      }
    } catch (err) {
      logger.warn('event delivery failed', {
        count: batch.length,
        error: err instanceof Error ? err.message : String(err),
      })
      return { ok: false, status: null, failedIndexes: [] }
    }
  }

  async function waitBackoff(attempt: number): Promise<void> {
    if (forceStop) return
    const delay = Math.min(30_000, baseDelayMs * 2 ** Math.max(0, attempt - 1))
    await Promise.race([sleep(delay), forceStopPromise])
  }

  async function drain(): Promise<void> {
    while (queue.length > 0 && !forceStop) {
      const limit = singleOnly ? 1 : batchSize
      const batch = queue.slice(0, limit)
      const outcome = await sendBatch(batch)
      if (forceStop) break

      if (outcome.ok) {
        singleOnly = false
        const failedSet = new Set(outcome.failedIndexes)
        const retrying: PendingEvent[] = []
        for (let i = 0; i < batch.length; i++) {
          const entry = batch[i]
          if (!failedSet.has(i)) {
            removeEntry(entry)
            continue
          }
          entry.attempts += 1
          if (entry.attempts >= maxAttempts) {
            deadLetter([entry], 'processing_failed')
          } else {
            retrying.push(entry)
          }
        }
        if (retrying.length > 0) {
          const minAttempts = Math.min(...retrying.map((entry) => entry.attempts))
          await waitBackoff(minAttempts)
        }
        continue
      }

      if (outcome.status === 400) {
        // Request validation rejected the batch. Bisect/isolate: retry one
        // event at a time so a single poison event is dead-lettered without
        // blocking the valid events that shared its batch.
        if (batch.length > 1) {
          singleOnly = true
          continue
        }
        singleOnly = false
        batch[0].attempts += 1
        deadLetter([batch[0]], 'rejected_invalid')
        continue
      }

      singleOnly = false
      const failedIndexes = new Set(outcome.failedIndexes)
      const retrying: PendingEvent[] = []
      for (let i = 0; i < batch.length; i++) {
        const entry = batch[i]
        if (outcome.failedIndexes.length > 0 && !failedIndexes.has(i)) {
          removeEntry(entry)
          continue
        }
        entry.attempts += 1
        if (entry.attempts >= maxAttempts) {
          deadLetter([entry], 'delivery_failed')
        } else {
          retrying.push(entry)
        }
      }
      logger.warn('event delivery rejected', {
        status: outcome.status,
        count: batch.length,
        failed: retrying.length,
      })
      if (retrying.length > 0) {
        const minAttempts = Math.min(...retrying.map((entry) => entry.attempts))
        await waitBackoff(minAttempts)
      }
    }
  }

  function ensureDrain(): Promise<void> {
    if (!draining) {
      draining = drain().finally(() => {
        draining = null
        if (accepting && !forceStop && queue.length > 0) {
          void ensureDrain()
        }
      })
    }
    return draining
  }

  async function flush(): Promise<void> {
    while (queue.length > 0) {
      await ensureDrain()
    }
  }

  return {
    enqueue(events) {
      if (!accepting || events.length === 0) return
      for (const event of events) queue.push({ event, attempts: 0 })
      if (queue.length > maxQueueLength) {
        if (!overflowWarned) {
          overflowWarned = true
          logger.warn('event queue above soft limit; retaining events in memory', {
            queued: queue.length,
            softLimit: maxQueueLength,
          })
        }
      } else if (queue.length <= Math.floor(maxQueueLength / 2)) {
        overflowWarned = false
      }
      void ensureDrain()
    },

    flush,

    async stop() {
      accepting = false
      if (queue.length === 0) return
      let timer: ReturnType<typeof setTimeout> | null = null
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, flushOnStopMs)
        if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref()
      })
      try {
        await Promise.race([flush(), deadline])
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (queue.length > 0) {
        forceStop = true
        resolveForceStop?.()
        const remaining = queue.splice(0, queue.length)
        logger.error('event sink stop deadline reached; dropping undelivered events', {
          count: remaining.length,
          kinds: remaining.map((entry) => entry.event.kind),
        })
      }
    },
  }
}

export interface DirectEventSinkOptions {
  processEvent: (event: NormalizedInboundEvent) => Promise<void>
  logger: WorkerLogger
  /** Maximum time stop() waits for in-flight events. */
  flushOnStopMs?: number
}

export function createDirectEventSink(options: DirectEventSinkOptions): EventSink {
  const { processEvent, logger, flushOnStopMs = 10_000 } = options
  let chain: Promise<void> = Promise.resolve()
  let stopped = false

  return {
    enqueue(events) {
      if (stopped) return
      for (const event of events) {
        chain = chain
          .then(() => processEvent(event))
          .catch((err) => {
            logger.error('inbound event processing failed', {
              kind: event.kind,
              accountId: event.accountId ?? null,
              error: err instanceof Error ? err.message : String(err),
            })
          })
      }
    },
    async flush() {
      await chain
    },
    async stop() {
      stopped = true
      let timer: ReturnType<typeof setTimeout> | null = null
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, flushOnStopMs)
        if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref()
      })
      try {
        await Promise.race([chain, deadline])
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}
