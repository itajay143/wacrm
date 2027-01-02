/**
 * Embedded worker fallback for single-process hosting.
 *
 * Started from `src/instrumentation.ts` when
 * ENABLE_EMBEDDED_WHATSAPP_WORKER=true. Runs the same SessionManager /
 * internal server / consumers inside the Next.js server process, with
 * inbound events delivered straight to the shared inbound pipeline
 * instead of over HTTP.
 *
 * SINGLE REPLICA ONLY: two app instances with embedded mode enabled
 * would race for the same session (the DB lease prevents duplicate
 * sockets, but the second instance keeps retrying). The dedicated
 * worker service is the primary deployment.
 */

import { supabaseAdmin } from '@/lib/flows/admin-client'
import { processInboundEvent } from '@/lib/whatsapp/inbound-pipeline'
import type { NormalizedInboundEvent } from '@/lib/whatsapp/events'

import { loadWorkerConfig } from './config'
import {
  createDirectDeliverer,
  createDurableEventSink,
} from './durable-event-sink'
import { createLocalEventSpool } from './event-spool'
import { createSupabaseInboundOutbox } from './inbound-outbox'
import { createLogger } from './logger'
import { createWorkerRuntime, type WorkerRuntime } from './runtime'

interface EmbeddedGlobal {
  __wacrmEmbeddedWorker?: WorkerRuntime
  __wacrmEmbeddedWorkerStarting?: Promise<WorkerRuntime>
}

const globalStore = globalThis as unknown as EmbeddedGlobal

export async function startEmbeddedWorker(): Promise<WorkerRuntime> {
  if (globalStore.__wacrmEmbeddedWorker) return globalStore.__wacrmEmbeddedWorker
  if (globalStore.__wacrmEmbeddedWorkerStarting) {
    return globalStore.__wacrmEmbeddedWorkerStarting
  }

  const starting = (async () => {
    const config = loadWorkerConfig(process.env, { embedded: true })
    const logger = createLogger('embedded-worker', { level: config.logLevel })
    logger.warn(
      'Embedded WhatsApp worker enabled — single replica only. Do not run multiple app instances with ENABLE_EMBEDDED_WHATSAPP_WORKER=true; use the dedicated worker service instead.'
    )

    const db = supabaseAdmin()
    const events = createDurableEventSink({
      outbox: createSupabaseInboundOutbox({
        supabase: db,
        workerId: config.workerId,
        maxAttempts: config.eventMaxAttempts,
        logger: logger.child('events.outbox'),
      }),
      logger: logger.child('events'),
      deliver: createDirectDeliverer({
        processEvent: (event: NormalizedInboundEvent) =>
          processInboundEvent(db, event),
        logger: logger.child('events'),
      }),
      spool: createLocalEventSpool({
        dir: config.eventSpoolDir,
        maxBytes: config.eventSpoolMaxBytes,
        maxEvents: config.eventSpoolMaxEvents,
        maxAgeMs: config.eventSpoolMaxAgeHours * 60 * 60 * 1000,
        logger: logger.child('events.spool'),
      }),
      spoolFullWaitMs: config.eventSpoolFullWaitMs,
      baseDelayMs: config.eventRetryBaseMs,
      maxDelayMs: config.eventRetryMaxMs,
      batchSize: config.eventBatchSize,
      leaseSeconds: config.eventLeaseSeconds,
      pollIntervalMs: config.eventPollIntervalMs,
      cleanupIntervalMs: config.eventCleanupIntervalMs,
      processedRetentionSeconds: config.eventProcessedRetentionHours * 3600,
      deadLetterRetentionSeconds: config.eventDeadLetterRetentionHours * 3600,
    })

    const runtime = createWorkerRuntime({
      config,
      logger,
      supabase: db,
      eventSink: events,
    })
    await runtime.start()
    globalStore.__wacrmEmbeddedWorker = runtime
    return runtime
  })()

  globalStore.__wacrmEmbeddedWorkerStarting = starting
  try {
    return await starting
  } finally {
    globalStore.__wacrmEmbeddedWorkerStarting = undefined
  }
}

/**
 * Gracefully stop the embedded runtime: close sockets, release session
 * leases and close the internal server / auth store. Safe to call when
 * the worker never started (e.g. config error) or twice.
 */
export async function stopEmbeddedWorker(): Promise<void> {
  if (!globalStore.__wacrmEmbeddedWorker && globalStore.__wacrmEmbeddedWorkerStarting) {
    try {
      await globalStore.__wacrmEmbeddedWorkerStarting
    } catch {
      // Startup failed — nothing was left running.
    }
  }
  const runtime = globalStore.__wacrmEmbeddedWorker
  if (!runtime) return
  globalStore.__wacrmEmbeddedWorker = undefined
  await runtime.stop()
}

/** Minimal process surface the shutdown hook needs (fakeable in tests). */
export interface ShutdownProcess {
  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  listenerCount(signal: 'SIGINT' | 'SIGTERM'): number
  exit(code?: number): void
}

const hookedProcesses = new WeakSet<object>()

/**
 * Register SIGINT/SIGTERM handlers that stop the embedded worker before
 * the process exits.
 *
 * Next.js' standalone `start-server.js` installs its own SIGINT/SIGTERM
 * handlers that close the HTTP server and then call `process.exit(130 |
 * 143)`. Both handlers fire for the same signal, and Next's cleanup is
 * async, so we let it run and defer its `process.exit` until the worker
 * has released its session leases and closed its sockets. When no other
 * handler exists we stop the worker and exit ourselves with the
 * conventional 128 + signal number.
 */
export function installEmbeddedWorkerShutdownHooks(
  proc: ShutdownProcess = process
): void {
  if (hookedProcesses.has(proc)) return
  hookedProcesses.add(proc)

  const originalExit = proc.exit.bind(proc)
  let shutdown: Promise<void> | null = null
  let exitPatched = false
  let exitRequested = false

  const runShutdown = (): Promise<void> => {
    if (!shutdown) shutdown = stopEmbeddedWorker()
    return shutdown
  }

  const deferExit = (code?: number): void => {
    if (exitRequested) return
    exitRequested = true
    void runShutdown()
      .catch(() => undefined)
      .finally(() => {
        originalExit(code)
      })
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const otherHandlers = proc.listenerCount(signal) > 0
    proc.once(signal, () => {
      const stopping = runShutdown()
      if (otherHandlers) {
        if (!exitPatched) {
          exitPatched = true
          proc.exit = (code?: number): void => {
            deferExit(code)
          }
        }
        void stopping.catch(() => undefined)
        return
      }
      void stopping
        .catch(() => undefined)
        .finally(() => {
          originalExit(128 + (signal === 'SIGINT' ? 2 : 15))
        })
    })
  }
}
