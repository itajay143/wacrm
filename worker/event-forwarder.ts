/**
 * Worker inbound event sink contract.
 *
 * The runtime uses `worker/durable-event-sink.ts` (write-ahead local
 * spool + `whatsapp_inbound_events` outbox + authenticated HTTP delivery
 * to `/api/internal/whatsapp/events`, or the direct pipeline deliverer in
 * embedded mode). This module keeps the shared `EventSink` interface and
 * the failed-entry parser the durable sink uses for partial acks.
 */

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import type { WorkerEventSpoolStats } from '../src/lib/whatsapp/worker-protocol'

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

