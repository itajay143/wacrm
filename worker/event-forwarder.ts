/**
 * Worker → app inbound event delivery.
 *
 * Dedicated worker: POSTs normalized events to
 * `${WHATSAPP_APP_URL}/api/internal/whatsapp/events` with the shared
 * worker secret, retrying with exponential backoff on network errors or
 * non-2xx responses. Idempotent inserts on (conversation_id, message_id)
 * in the inbound pipeline protect against duplicate delivery.
 *
 * Embedded worker: calls the shared inbound pipeline directly (no HTTP
 * hop, no secret needed).
 */

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import type { WorkerLogger } from './logger'

export interface EventSink {
  enqueue(events: NormalizedInboundEvent[]): void
  flush(): Promise<void>
  stop(): void
}

export interface HttpEventSinkOptions {
  appUrl: string
  secret: string
  logger: WorkerLogger
  maxAttempts?: number
  baseDelayMs?: number
  batchSize?: number
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

const MAX_QUEUE_LENGTH = 1000

export function createHttpEventSink(options: HttpEventSinkOptions): EventSink {
  const {
    appUrl,
    secret,
    logger,
    maxAttempts = 5,
    baseDelayMs = 1000,
    batchSize = 50,
    fetchImpl = fetch,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options

  const queue: NormalizedInboundEvent[] = []
  let draining: Promise<void> | null = null
  let stopped = false

  async function drain(): Promise<void> {
    while (!stopped && queue.length > 0) {
      const batch = queue.slice(0, batchSize)
      let delivered = false
      for (let attempt = 1; attempt <= maxAttempts && !stopped; attempt++) {
        try {
          const response = await fetchImpl(`${appUrl}/api/internal/whatsapp/events`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${secret}`,
            },
            body: JSON.stringify({ events: batch }),
            signal: AbortSignal.timeout(15_000),
          })
          if (response.ok) {
            delivered = true
            break
          }
          logger.warn('event delivery rejected', {
            status: response.status,
            attempt,
            count: batch.length,
          })
        } catch (err) {
          logger.warn('event delivery failed', {
            attempt,
            count: batch.length,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        if (attempt < maxAttempts) {
          await sleep(Math.min(30_000, baseDelayMs * 2 ** (attempt - 1)))
        }
      }
      queue.splice(0, batch.length)
      if (!delivered) {
        logger.error('dropping undelivered events after retries', {
          count: batch.length,
          maxAttempts,
        })
      }
    }
  }

  function ensureDrain(): Promise<void> {
    if (!draining) {
      draining = drain().finally(() => {
        draining = null
        if (!stopped && queue.length > 0) {
          void ensureDrain()
        }
      })
    }
    return draining
  }

  return {
    enqueue(events) {
      if (stopped || events.length === 0) return
      queue.push(...events)
      if (queue.length > MAX_QUEUE_LENGTH) {
        const overflow = queue.length - MAX_QUEUE_LENGTH
        queue.splice(0, overflow)
        logger.error('event queue overflow; dropped oldest events', {
          dropped: overflow,
        })
      }
      void ensureDrain()
    },

    async flush() {
      while (queue.length > 0) {
        await ensureDrain()
      }
    },

    stop() {
      stopped = true
    },
  }
}

export interface DirectEventSinkOptions {
  processEvent: (event: NormalizedInboundEvent) => Promise<void>
  logger: WorkerLogger
}

export function createDirectEventSink(options: DirectEventSinkOptions): EventSink {
  const { processEvent, logger } = options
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
    stop() {
      stopped = true
    },
  }
}
