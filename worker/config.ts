/**
 * Worker configuration loaded from the environment.
 *
 * Validation happens once at boot so a misconfigured deployment fails
 * loudly instead of silently dropping messages or exposing an
 * unauthenticated internal server. Secret values are never logged.
 */

import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'

import type { LogLevel } from './logger'

export class WorkerConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkerConfigError'
  }
}

export interface WorkerConfig {
  workerId: string
  supabaseUrl: string
  supabaseServiceRoleKey: string
  supabaseDbUrl: string | null
  workerSecret: string
  port: number
  host: string
  appUrl: string | null
  authSchema: string
  encryptionConfigured: boolean
  embedded: boolean
  sendRatePerSec: number
  sendBurst: number
  leaseSeconds: number
  heartbeatIntervalMs: number
  commandPollIntervalMs: number
  queuePollIntervalMs: number
  eventMaxAttempts: number
  messageCacheTtlMs: number
  messageCacheMaxRows: number
  messageCacheMaxBytes: number
  messageCacheCleanupIntervalMs: number
  mediaConcurrency: number
  pendingReactionSweepIntervalMs: number
  logLevel: LogLevel
}

type Env = Record<string, string | undefined>

function parseInteger(
  raw: string | undefined,
  label: string,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new WorkerConfigError(
      `${label} must be an integer between ${min} and ${max}`
    )
  }
  return value
}

function parseNumber(
  raw: string | undefined,
  label: string,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new WorkerConfigError(
      `${label} must be a number between ${min} and ${max}`
    )
  }
  return value
}

const SCHEMA_PATTERN = /^[a-z_][a-z0-9_]*$/

export function loadWorkerConfig(
  env: Env = process.env,
  options: { embedded?: boolean } = {}
): WorkerConfig {
  const embedded = options.embedded ?? env.ENABLE_EMBEDDED_WHATSAPP_WORKER === 'true'

  const supabaseUrl =
    env.NEXT_PUBLIC_SUPABASE_URL?.trim() || env.SUPABASE_URL?.trim() || ''
  if (!supabaseUrl) {
    throw new WorkerConfigError(
      'NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) is required'
    )
  }

  const supabaseServiceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || ''
  if (!supabaseServiceRoleKey) {
    throw new WorkerConfigError('SUPABASE_SERVICE_ROLE_KEY is required')
  }

  const workerSecret = env.WHATSAPP_WORKER_SECRET?.trim() || ''
  if (workerSecret.length < 16) {
    throw new WorkerConfigError(
      'WHATSAPP_WORKER_SECRET is required and must be at least 16 characters'
    )
  }

  const supabaseDbUrl = env.SUPABASE_DB_URL?.trim() || null
  if (
    supabaseDbUrl &&
    !/^postgres(ql)?:\/\//.test(supabaseDbUrl)
  ) {
    throw new WorkerConfigError(
      'SUPABASE_DB_URL must be a postgres:// or postgresql:// connection string'
    )
  }

  const encryptionConfigured = Boolean(
    env.ENCRYPTION_KEYS?.trim() || env.ENCRYPTION_KEY?.trim()
  )
  if (!supabaseDbUrl && !encryptionConfigured) {
    throw new WorkerConfigError(
      'Set SUPABASE_DB_URL (official Postgres auth store) or ENCRYPTION_KEY/ENCRYPTION_KEYS (encrypted Supabase auth store)'
    )
  }

  const authSchema = env.WHATSAPP_AUTH_SCHEMA?.trim() || 'whatsapp_auth'
  if (!SCHEMA_PATTERN.test(authSchema)) {
    throw new WorkerConfigError(
      'WHATSAPP_AUTH_SCHEMA must be a plain lowercase schema identifier'
    )
  }

  const port = parseInteger(env.WHATSAPP_WORKER_PORT, 'WHATSAPP_WORKER_PORT', 3100, 1, 65535)
  const host = env.WHATSAPP_WORKER_HOST?.trim() || '127.0.0.1'
  const appUrl = env.WHATSAPP_APP_URL?.trim().replace(/\/+$/, '') || null

  if (!embedded && !appUrl) {
    throw new WorkerConfigError(
      'WHATSAPP_APP_URL is required in dedicated worker mode (for example http://app:3000)'
    )
  }

  const workerId =
    env.WHATSAPP_WORKER_ID?.trim() ||
    `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`

  const leaseSeconds = parseInteger(
    env.WHATSAPP_SESSION_LEASE_SECONDS,
    'WHATSAPP_SESSION_LEASE_SECONDS',
    90,
    30,
    3600
  )

  const rawLogLevel = env.WHATSAPP_WORKER_LOG_LEVEL?.trim()
  const logLevel: LogLevel =
    rawLogLevel === 'debug' || rawLogLevel === 'warn' || rawLogLevel === 'error'
      ? rawLogLevel
      : 'info'

  return {
    workerId,
    supabaseUrl,
    supabaseServiceRoleKey,
    supabaseDbUrl,
    workerSecret,
    port,
    host,
    appUrl,
    authSchema,
    encryptionConfigured,
    embedded,
    sendRatePerSec: parseNumber(
      env.WHATSAPP_SEND_RATE_PER_SEC,
      'WHATSAPP_SEND_RATE_PER_SEC',
      1,
      0.1,
      100
    ),
    sendBurst: parseInteger(env.WHATSAPP_SEND_BURST, 'WHATSAPP_SEND_BURST', 3, 1, 100),
    leaseSeconds,
    heartbeatIntervalMs: Math.floor((leaseSeconds * 1000) / 3),
    commandPollIntervalMs: parseInteger(
      env.WHATSAPP_COMMAND_POLL_MS,
      'WHATSAPP_COMMAND_POLL_MS',
      2000,
      250,
      60_000
    ),
    queuePollIntervalMs: parseInteger(
      env.WHATSAPP_QUEUE_POLL_MS,
      'WHATSAPP_QUEUE_POLL_MS',
      1000,
      250,
      60_000
    ),
    eventMaxAttempts: parseInteger(
      env.WHATSAPP_EVENT_MAX_ATTEMPTS,
      'WHATSAPP_EVENT_MAX_ATTEMPTS',
      5,
      1,
      20
    ),
    messageCacheTtlMs:
      parseInteger(
        env.WHATSAPP_MESSAGE_CACHE_TTL_HOURS,
        'WHATSAPP_MESSAGE_CACHE_TTL_HOURS',
        168,
        1,
        8760
      ) *
      60 *
      60 *
      1000,
    messageCacheMaxRows: parseInteger(
      env.WHATSAPP_MESSAGE_CACHE_MAX_ROWS,
      'WHATSAPP_MESSAGE_CACHE_MAX_ROWS',
      2000,
      10,
      100_000
    ),
    messageCacheMaxBytes: parseInteger(
      env.WHATSAPP_MESSAGE_CACHE_MAX_BYTES,
      'WHATSAPP_MESSAGE_CACHE_MAX_BYTES',
      25 * 1024 * 1024,
      1024,
      1024 * 1024 * 1024
    ),
    messageCacheCleanupIntervalMs: parseInteger(
      env.WHATSAPP_MESSAGE_CACHE_CLEANUP_MS,
      'WHATSAPP_MESSAGE_CACHE_CLEANUP_MS',
      300_000,
      10_000,
      86_400_000
    ),
    mediaConcurrency: parseInteger(
      env.WHATSAPP_MEDIA_CONCURRENCY,
      'WHATSAPP_MEDIA_CONCURRENCY',
      3,
      1,
      4
    ),
    pendingReactionSweepIntervalMs: parseInteger(
      env.WHATSAPP_PENDING_REACTION_SWEEP_MS,
      'WHATSAPP_PENDING_REACTION_SWEEP_MS',
      60_000,
      5000,
      3_600_000
    ),
    logLevel,
  }
}
