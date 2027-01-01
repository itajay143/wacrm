/**
 * Structured worker logger with redaction.
 *
 * Baileys auth state, the shared worker secret and the pairing QR are
 * session-hijack material. This logger never emits a QR value, an
 * Authorization header, a token or credential-like key: anything whose
 * key matches SENSITIVE_KEY_PATTERN is replaced with `[redacted]` and
 * `Bearer ...` tokens inside strings are scrubbed.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface WorkerLogger {
  /** Threshold level for this logger; adapters mirror it (optional for test doubles). */
  readonly level?: LogLevel
  debug(message: string, meta?: Record<string, unknown>): void
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
  child(scope: string): WorkerLogger
}

export type LogSink = (line: string) => void

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

const SENSITIVE_KEY_PATTERN =
  /qr|secret|token|cred|auth|password|passwd|cookie|key|session_data|creds/i

/**
 * Non-secret keys whose name happens to match the sensitive pattern.
 * `authStore` is the backend label (`postgres` | `supabase-encrypted`)
 * reported by /health and the "worker started" line, not credentials.
 */
const SAFE_KEYS = new Set(['authStore'])

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/-]+=*/g

function scrubString(value: string): string {
  return value.replace(BEARER_PATTERN, 'Bearer [redacted]')
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return scrubString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message),
    }
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (!SAFE_KEYS.has(key) && SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[redacted]'
      } else {
        out[key] = redactValue(entry, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

export interface LoggerOptions {
  level?: LogLevel
  sink?: LogSink
  now?: () => Date
}

function resolveLevel(value: string | undefined): LogLevel {
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') {
    return value
  }
  return 'info'
}

export function createLogger(
  scope: string,
  options: LoggerOptions = {}
): WorkerLogger {
  const level = options.level ?? resolveLevel(process.env.WHATSAPP_WORKER_LOG_LEVEL)
  const sink: LogSink =
    options.sink ?? ((line) => process.stdout.write(`${line}\n`))
  const now = options.now ?? (() => new Date())

  function emit(
    entryLevel: LogLevel,
    entryScope: string,
    message: string,
    meta?: Record<string, unknown>
  ) {
    if (LEVEL_WEIGHT[entryLevel] < LEVEL_WEIGHT[level]) return
    const record: Record<string, unknown> = {
      ts: now().toISOString(),
      level: entryLevel,
      scope: entryScope,
      msg: scrubString(message),
    }
    if (meta) {
      const redacted = redactValue(meta)
      if (redacted && typeof redacted === 'object' && !Array.isArray(redacted)) {
        Object.assign(record, redacted)
      } else if (redacted !== undefined) {
        record.detail = redacted
      }
    }
    sink(JSON.stringify(record))
  }

  return {
    level,
    debug: (message, meta) => emit('debug', scope, message, meta),
    info: (message, meta) => emit('info', scope, message, meta),
    warn: (message, meta) => emit('warn', scope, message, meta),
    error: (message, meta) => emit('error', scope, message, meta),
    child: (childScope: string) =>
      createLogger(childScope, { level, sink, now }),
  }
}

/**
 * Adapter for Baileys' `ILogger` option. Baileys' own pino default can
 * emit trace-level stanza dumps (private message content and keys), so
 * we route it through our redacting logger and keep it at warn+ unless
 * the worker is explicitly running at debug level.
 */
export function createBaileysLogger(logger: WorkerLogger): {
  level: string
  child(obj: Record<string, unknown>): unknown
  trace(obj: unknown, msg?: string): void
  debug(obj: unknown, msg?: string): void
  info(obj: unknown, msg?: string): void
  warn(obj: unknown, msg?: string): void
  error(obj: unknown, msg?: string): void
} {
  function format(obj: unknown, msg?: string): Record<string, unknown> {
    const meta: Record<string, unknown> = {}
    if (typeof obj === 'string') {
      meta.detail = obj
    } else if (obj && typeof obj === 'object') {
      Object.assign(meta, obj as Record<string, unknown>)
    }
    if (msg) meta.message = msg
    return meta
  }
  const adapter = {
    level: logger.level ?? 'warn',
    child(obj: Record<string, unknown>) {
      return createBaileysLogger(logger.child(String(obj?.class ?? obj?.name ?? 'baileys')))
    },
    trace(obj: unknown, msg?: string) {
      logger.debug(msg ?? 'baileys trace', format(obj))
    },
    debug(obj: unknown, msg?: string) {
      logger.debug(msg ?? 'baileys debug', format(obj))
    },
    info(obj: unknown, msg?: string) {
      logger.info(msg ?? 'baileys info', format(obj))
    },
    warn(obj: unknown, msg?: string) {
      logger.warn(msg ?? 'baileys warn', format(obj))
    },
    error(obj: unknown, msg?: string) {
      logger.error(msg ?? 'baileys error', format(obj))
    },
  }
  return adapter
}
