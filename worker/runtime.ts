/**
 * Worker runtime assembly: supabase client, auth store, event sink,
 * SessionManager, command consumer, outbound queue consumer, internal
 * HTTP server. Shared by the standalone worker (`worker/index.ts`) and
 * the embedded fallback (`worker/embedded.ts`).
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js'

import { sweepPendingReactions } from '../src/lib/whatsapp/reactions'
import type { WorkerPendingReactionStats } from '../src/lib/whatsapp/worker-protocol'
import type { WorkerAuthStore } from './auth-store'
import { createWorkerAuthStore } from './auth-store'
import { SessionCommandConsumer } from './command-consumer'
import type { WorkerConfig } from './config'
import {
  createDurableEventSink,
  createHttpDeliverer,
} from './durable-event-sink'
import { createLocalEventSpool } from './event-spool'
import type { EventSink } from './event-forwarder'
import { createSupabaseInboundOutbox } from './inbound-outbox'
import { createInternalServer, type InternalServer } from './internal-server'
import { createLogger, type WorkerLogger } from './logger'
import {
  createMessageCacheStore,
  type WorkerMessageCache,
} from './message-cache'
import { OutboundQueueConsumer } from './outbound-queue'
import { TokenBucketPacer } from './pacer'
import { SessionManager } from './session-manager'

export interface WorkerRuntimeDeps {
  config: WorkerConfig
  logger?: WorkerLogger
  supabase?: SupabaseClient
  authStore?: WorkerAuthStore
  eventSink?: EventSink
  makeSocket?: ConstructorParameters<typeof SessionManager>[0]['makeSocket']
  now?: () => number
}

export interface WorkerRuntime {
  readonly config: WorkerConfig
  readonly logger: WorkerLogger
  readonly supabase: SupabaseClient
  readonly authStore: WorkerAuthStore
  readonly manager: SessionManager
  readonly commands: SessionCommandConsumer
  readonly outboundQueue: OutboundQueueConsumer
  readonly events: EventSink
  readonly messageCache: WorkerMessageCache
  readonly server: InternalServer
  start(): Promise<{ host: string; port: number }>
  stop(): Promise<void>
}

export function createWorkerRuntime(deps: WorkerRuntimeDeps): WorkerRuntime {
  const { config } = deps
  const logger = deps.logger ?? createLogger('worker', { level: config.logLevel })

  const supabase =
    deps.supabase ??
    createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })

  const authStore =
    deps.authStore ??
    createWorkerAuthStore({
      supabaseDbUrl: config.supabaseDbUrl,
      authSchema: config.authSchema,
      supabase,
      logger: logger.child('auth'),
    })

  let events = deps.eventSink
  if (!events) {
    if (config.embedded) {
      throw new Error(
        'Embedded worker requires a direct event sink (see worker/embedded.ts)'
      )
    }
    if (!config.appUrl) {
      throw new Error('WHATSAPP_APP_URL is required for the dedicated worker')
    }
    events = createDurableEventSink({
      outbox: createSupabaseInboundOutbox({
        supabase,
        workerId: config.workerId,
        maxAttempts: config.eventMaxAttempts,
        now: deps.now,
        logger: logger.child('events.outbox'),
      }),
      logger: logger.child('events'),
      deliver: createHttpDeliverer({
        appUrl: config.appUrl,
        secret: config.workerSecret,
        logger: logger.child('events'),
      }),
      spool: createLocalEventSpool({
        dir: config.eventSpoolDir,
        maxBytes: config.eventSpoolMaxBytes,
        maxEvents: config.eventSpoolMaxEvents,
        maxAgeMs: config.eventSpoolMaxAgeHours * 60 * 60 * 1000,
        logger: logger.child('events.spool'),
        now: deps.now,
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
      now: deps.now,
    })
  }

  const messageCache = createMessageCacheStore({
    supabase,
    logger: logger.child('message-cache'),
    now: deps.now,
    ttlMs: config.messageCacheTtlMs,
    maxRowsPerAccount: config.messageCacheMaxRows,
    maxBytesPerAccount: config.messageCacheMaxBytes,
  })

  const manager = new SessionManager({
    config,
    supabase,
    authStore,
    logger: logger.child('manager'),
    publishEvents: (batch) => events.enqueue(batch),
    messageCache,
    makeSocket: deps.makeSocket,
    now: deps.now,
  })

  const commands = new SessionCommandConsumer({
    supabase,
    manager,
    logger: logger.child('commands'),
    pollIntervalMs: config.commandPollIntervalMs,
  })

  const pacer = new TokenBucketPacer({
    ratePerSec: config.sendRatePerSec,
    burst: config.sendBurst,
    now: deps.now,
  })

  const outboundQueue = new OutboundQueueConsumer({
    supabase,
    manager,
    logger: logger.child('queue'),
    workerId: config.workerId,
    pollIntervalMs: config.queuePollIntervalMs,
    pacer,
    now: deps.now,
  })

  const server = createInternalServer({
    manager,
    commandConsumer: commands,
    logger: logger.child('http'),
    secret: config.workerSecret,
    workerId: config.workerId,
    authStore: authStore.backend,
    embedded: config.embedded,
    host: config.host,
    port: config.port,
    now: deps.now,
    queueStats: () => outboundQueue.stats(),
    eventStats: () => (typeof events.stats === 'function' ? events.stats() : null),
    cacheStats: () => ({ ...messageCache.stats(), ...manager.memoryCacheStats() }),
    reactionStats: () => lastReactionSweep,
  })

  let stopped = false
  let cacheCleanupTimer: ReturnType<typeof setInterval> | null = null
  let reactionSweepTimer: ReturnType<typeof setInterval> | null = null
  let cacheCleanupInFlight = false
  let reactionSweepInFlight = false
  let lastReactionSweep: WorkerPendingReactionStats | null = null

  async function runCacheCleanup(): Promise<void> {
    // The cleanup RPC can take longer than the sweep interval on a large
    // cache; never stack a second pass on top of an in-flight one.
    if (cacheCleanupInFlight) return
    cacheCleanupInFlight = true
    try {
      await messageCache.cleanup()
    } finally {
      cacheCleanupInFlight = false
    }
  }

  async function runReactionSweep(): Promise<void> {
    if (reactionSweepInFlight) return
    reactionSweepInFlight = true
    try {
      const result = await sweepPendingReactions(supabase, { now: deps.now })
      lastReactionSweep = {
        ...result,
        sweptAt: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
      }
      if (result.reconciled > 0 || result.expired > 0) {
        logger.info('pending reaction sweep', {
          reconciled: result.reconciled,
          expired: result.expired,
          remaining: result.remaining,
        })
      }
    } catch (err) {
      logger.warn('pending reaction sweep failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      reactionSweepInFlight = false
    }
  }

  function unrefTimer(timer: ReturnType<typeof setInterval>): void {
    if (typeof timer === 'object' && timer && 'unref' in timer) {
      ;(timer as { unref(): void }).unref()
    }
  }

  return {
    config,
    logger,
    supabase,
    authStore,
    manager,
    commands,
    outboundQueue,
    events,
    messageCache,
    server,

    async start() {
      const address = await server.start()
      commands.start()
      outboundQueue.start()
      manager.startHeartbeat()
      cacheCleanupTimer = setInterval(() => {
        void runCacheCleanup()
      }, config.messageCacheCleanupIntervalMs)
      unrefTimer(cacheCleanupTimer)
      reactionSweepTimer = setInterval(() => {
        void runReactionSweep()
      }, config.pendingReactionSweepIntervalMs)
      unrefTimer(reactionSweepTimer)
      void runCacheCleanup()
      void runReactionSweep()
      logger.info('worker started', {
        workerId: config.workerId,
        host: address.host,
        port: address.port,
        authStore: authStore.backend,
        embedded: config.embedded,
      })
      void manager.resumeAll().catch((err) => {
        logger.error('resuming sessions failed', {
          error: err instanceof Error ? err.message : String(err),
        })
      })
      return address
    },

    async stop() {
      if (stopped) return
      stopped = true
      if (cacheCleanupTimer) {
        clearInterval(cacheCleanupTimer)
        cacheCleanupTimer = null
      }
      if (reactionSweepTimer) {
        clearInterval(reactionSweepTimer)
        reactionSweepTimer = null
      }
      commands.stop()
      outboundQueue.stop()
      await manager.stopAll().catch((err) => {
        logger.warn('stopping sessions failed', { error: err })
      })
      await server.stop().catch((err) => {
        logger.warn('stopping internal server failed', { error: err })
      })
      await Promise.resolve(events.stop()).catch((err) => {
        logger.warn('flushing event sink failed', { error: err })
      })
      await authStore.close().catch((err) => {
        logger.warn('closing auth store failed', { error: err })
      })
      logger.info('worker stopped', { workerId: config.workerId })
    },
  }
}
