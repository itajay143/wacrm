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
import { createDirectEventSink } from './event-forwarder'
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
    const events = createDirectEventSink({
      logger: logger.child('events'),
      processEvent: (event: NormalizedInboundEvent) => processInboundEvent(db, event),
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

export function getEmbeddedWorker(): WorkerRuntime | null {
  return globalStore.__wacrmEmbeddedWorker ?? null
}
