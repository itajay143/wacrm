/**
 * Authenticated internal HTTP server for the worker.
 *
 * Never exposed publicly: it listens on the internal Docker network (or
 * 127.0.0.1 in embedded mode) and every request must carry the shared
 * WHATSAPP_WORKER_SECRET (constant-time compare over SHA-256 digests, so
 * length differences do not leak through timing).
 *
 * Endpoints:
 *   GET  /health
 *   GET  /internal/session/status?accountId=...
 *   POST /internal/send
 *   POST /internal/session/connect|disconnect|logout|restart
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'

import type {
  WorkerErrorBody,
  WorkerErrorCode,
  WorkerEventSpoolStats,
  WorkerMediaKind,
  WorkerMessageCacheStats,
  WorkerPendingReactionStats,
  WorkerQueueStats,
  WorkerSendRequest,
} from '../src/lib/whatsapp/worker-protocol'
import { isSessionCommandType } from '../src/lib/whatsapp/worker-protocol'
import type { ProviderMessageKey } from '../src/lib/whatsapp/events'
import type { InteractiveMessagePayload } from '../src/lib/whatsapp/interactive'
import { validateInteractivePayload } from '../src/lib/whatsapp/interactive'
import { normalizeProviderMessageKey } from '../src/lib/whatsapp/message-keys'
import { isMessageTemplate } from '../src/lib/whatsapp/template-row-guard'
import type { MessageTemplate } from '../src/types'
import type { SessionCommandConsumer } from './command-consumer'
import {
  toWorkerError,
  WorkerError,
  workerErrorBody,
} from './errors'
import type { WorkerLogger } from './logger'
import type { SessionManager } from './session-manager'

const MAX_BODY_BYTES = 256 * 1024

export function verifyWorkerSecret(
  provided: string | null | undefined,
  secret: string
): boolean {
  if (!provided || !secret) return false
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(secret).digest()
  return timingSafeEqual(a, b)
}

function readBearer(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw) return null
  const trimmed = raw.trim()
  if (/^Bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^Bearer\s+/i, '').trim()
  }
  return trimmed
}

async function readJsonBody(
  req: IncomingMessage
): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) {
      throw new Error('BODY_TOO_LARGE')
    }
    chunks.push(buffer)
  }
  if (total === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(payload)
}

function sendError(
  res: ServerResponse,
  httpStatus: number,
  code: WorkerErrorCode,
  message: string,
  extra: Omit<Partial<WorkerErrorBody>, 'code' | 'message'> = {}
): void {
  const error: WorkerErrorBody = { code, message }
  if (extra.failure) error.failure = extra.failure
  if (extra.action) error.action = extra.action
  if (typeof extra.retryable === 'boolean') error.retryable = extra.retryable
  if (extra.reason) error.reason = extra.reason
  if (extra.reasonValues) error.reasonValues = extra.reasonValues
  sendJson(res, httpStatus, { ok: false, error })
}

export interface InternalServerDeps {
  manager: SessionManager
  commandConsumer: SessionCommandConsumer
  logger: WorkerLogger
  secret: string
  workerId: string
  authStore: 'postgres' | 'supabase-encrypted'
  embedded: boolean
  host: string
  port: number
  startedAtMs?: number
  now?: () => number
  /** Outbound queue counts for /health (null when unavailable). */
  queueStats?: () => Promise<WorkerQueueStats | null>
  /** Inbound event spool depth for /health (null when unavailable). */
  eventStats?: () => WorkerEventSpoolStats | null
  /** Message-cache counters for /health (null when unavailable). */
  cacheStats?: () => WorkerMessageCacheStats | null
  /** Last pending-reaction sweep summary for /health (null until the first sweep). */
  reactionStats?: () => WorkerPendingReactionStats | null
}

export interface InternalServer {
  readonly server: Server
  start(): Promise<{ host: string; port: number }>
  stop(): Promise<void>
}

export function createInternalServer(deps: InternalServerDeps): InternalServer {
  const {
    manager,
    commandConsumer,
    logger,
    secret,
    workerId,
    authStore,
    embedded,
    host,
    port,
  } = deps
  const now = deps.now ?? (() => Date.now())
  const startedAtMs = deps.startedAtMs ?? now()

  function readStat<T>(label: string, read?: () => T | null): T | null {
    if (!read) return null
    try {
      return read()
    } catch (err) {
      logger.warn(`reading ${label} failed`, {
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  function isAuthorized(req: IncomingMessage): boolean {
    const bearer = readBearer(req.headers.authorization)
    if (verifyWorkerSecret(bearer, secret)) return true
    const header = req.headers['x-worker-secret']
    const direct = Array.isArray(header) ? header[0] : header
    return verifyWorkerSecret(direct, secret)
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAuthorized(req)) {
      sendError(res, 401, 'unauthorized', 'Unauthorized')
      return
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const method = req.method ?? 'GET'

    try {
      if (url.pathname === '/health') {
        if (method !== 'GET') {
          sendError(res, 405, 'bad_request', 'Method not allowed')
          return
        }
        let queue: WorkerQueueStats | null = null
        if (deps.queueStats) {
          try {
            queue = await deps.queueStats()
          } catch (err) {
            logger.warn('reading worker queue stats failed', {
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
        const sessionSummaries =
          typeof manager.sessionSummaries === 'function'
            ? manager.sessionSummaries()
            : []
        sendJson(res, 200, {
          ok: true,
          workerId,
          authStore,
          embedded,
          sessions: manager.sessionCount(),
          sessionSummaries,
          queue,
          eventSpool: readStat('worker event spool stats', deps.eventStats),
          messageCache: readStat('message cache stats', deps.cacheStats),
          pendingReactions: readStat('pending reaction stats', deps.reactionStats),
          uptimeSeconds: Math.max(0, Math.floor((now() - startedAtMs) / 1000)),
        })
        return
      }

      if (url.pathname === '/internal/session/status') {
        if (method !== 'GET') {
          sendError(res, 405, 'bad_request', 'Method not allowed')
          return
        }
        const accountId = url.searchParams.get('accountId')?.trim()
        if (!accountId) {
          sendError(res, 400, 'bad_request', 'accountId is required')
          return
        }
        const session = await manager.status(accountId)
        sendJson(res, 200, { ok: true, session })
        return
      }

      if (url.pathname === '/internal/send') {
        if (method !== 'POST') {
          sendError(res, 405, 'bad_request', 'Method not allowed')
          return
        }
        let body: Record<string, unknown> | null
        try {
          body = await readJsonBody(req)
        } catch (err) {
          if (err instanceof Error && err.message === 'BODY_TOO_LARGE') {
            sendError(res, 413, 'bad_request', 'Request body too large')
            return
          }
          throw err
        }
        if (!body) {
          sendError(res, 400, 'bad_request', 'Invalid JSON body')
          return
        }
        const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
        if (!accountId) {
          sendError(res, 400, 'bad_request', 'accountId is required')
          return
        }
        const request = parseSendRequest(accountId, body)
        const result = await manager.send(accountId, request)
        sendJson(res, 200, { ok: true, result })
        return
      }

      const commandMatch = /^\/internal\/session\/(connect|disconnect|logout|restart)$/.exec(
        url.pathname
      )
      if (commandMatch) {
        if (method !== 'POST') {
          sendError(res, 405, 'bad_request', 'Method not allowed')
          return
        }
        let body: Record<string, unknown> | null
        try {
          body = await readJsonBody(req)
        } catch (err) {
          if (err instanceof Error && err.message === 'BODY_TOO_LARGE') {
            sendError(res, 413, 'bad_request', 'Request body too large')
            return
          }
          throw err
        }
        if (!body) {
          sendError(res, 400, 'bad_request', 'Invalid JSON body')
          return
        }
        const type = commandMatch[1]
        if (!isSessionCommandType(type)) {
          sendError(res, 404, 'not_found', 'Unknown session command')
          return
        }
        const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
        if (!accountId) {
          sendError(res, 400, 'bad_request', 'accountId is required')
          return
        }
        const commandId =
          typeof body.commandId === 'string' && body.commandId.trim()
            ? body.commandId.trim()
            : null
        const session = await commandConsumer.runCommand(type, accountId, commandId)
        sendJson(res, 200, { ok: true, session })
        return
      }

      sendError(res, 404, 'not_found', 'Not found')
    } catch (err) {
      const info = workerErrorBody(err)
      if (info.code === 'internal') {
        logger.error('internal server request failed', {
          method,
          path: url.pathname,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      sendError(res, info.httpStatus, info.code, info.message, {
        failure: info.failure,
        action: info.action,
        retryable: info.retryable,
        reason: info.reason,
        reasonValues: info.reasonValues,
      })
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((err) => {
      logger.error('internal server unhandled error', { error: toWorkerError(err).message })
      if (!res.headersSent) {
        sendError(res, 500, 'internal', 'Worker internal error')
      } else {
        res.end()
      }
    })
  })

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          const address = server.address()
          const boundPort =
            address && typeof address === 'object' ? address.port : port
          resolve({ host, port: boundPort })
        })
      })
    },
    stop() {
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

const MEDIA_KINDS: readonly WorkerMediaKind[] = [
  'image',
  'video',
  'document',
  'audio',
]

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseContextKey(value: unknown): ProviderMessageKey | undefined {
  if (value === undefined || value === null) return undefined
  const normalized = normalizeProviderMessageKey(value)
  if (!normalized) {
    throw new WorkerError('bad_request', 'contextKey is malformed')
  }
  return normalized
}

function parseTargetKey(value: unknown) {
  if (value === undefined || value === null) return undefined
  const normalized = normalizeProviderMessageKey(value)
  if (!normalized) {
    throw new WorkerError('bad_request', 'targetKey is malformed')
  }
  return normalized
}

function parseSendRequest(
  accountId: string,
  body: Record<string, unknown>
): WorkerSendRequest {
  const kind = body.kind
  if (kind === 'text') {
    const to = trimmedString(body.to)
    const text = typeof body.text === 'string' ? body.text : ''
    if (!to || !text) {
      throw new WorkerError('bad_request', 'to and text are required for text sends')
    }
    const request: WorkerSendRequest = { accountId, kind: 'text', to, text }
    if (typeof body.contextMessageId === 'string' && body.contextMessageId) {
      request.contextMessageId = body.contextMessageId
    }
    const contextKey = parseContextKey(body.contextKey)
    if (contextKey) request.contextKey = contextKey
    return request
  }
  if (kind === 'reaction') {
    const to = trimmedString(body.to)
    const targetMessageId = trimmedString(body.targetMessageId)
    const emoji = typeof body.emoji === 'string' ? body.emoji : null
    if (!to || !targetMessageId || emoji === null) {
      throw new WorkerError(
        'bad_request',
        'to, targetMessageId and emoji are required for reactions'
      )
    }
    const request: WorkerSendRequest = {
      accountId,
      kind: 'reaction',
      to,
      targetMessageId,
      emoji,
    }
    const targetKey = parseTargetKey(body.targetKey)
    if (targetKey) request.targetKey = targetKey
    return request
  }
  if (kind === 'typing') {
    const messageId = trimmedString(body.messageId)
    if (!messageId) {
      throw new WorkerError('bad_request', 'messageId is required for typing')
    }
    return { accountId, kind: 'typing', messageId }
  }
  if (kind === 'media') {
    const to = trimmedString(body.to)
    const link = trimmedString(body.link)
    const mediaKind = trimmedString(body.mediaKind) as WorkerMediaKind
    if (!to || !link || !MEDIA_KINDS.includes(mediaKind)) {
      throw new WorkerError(
        'bad_request',
        'to, mediaKind and link are required for media sends'
      )
    }
    const request: WorkerSendRequest = {
      accountId,
      kind: 'media',
      to,
      mediaKind,
      link,
    }
    if (typeof body.caption === 'string' && body.caption) {
      request.caption = body.caption
    }
    if (typeof body.filename === 'string' && body.filename) {
      request.filename = body.filename
    }
    if (typeof body.contextMessageId === 'string' && body.contextMessageId) {
      request.contextMessageId = body.contextMessageId
    }
    const contextKey = parseContextKey(body.contextKey)
    if (contextKey) request.contextKey = contextKey
    return request
  }
  if (kind === 'template') {
    const to = trimmedString(body.to)
    const templateName = trimmedString(body.templateName)
    if (!to || !templateName) {
      throw new WorkerError(
        'bad_request',
        'to and templateName are required for template sends'
      )
    }
    let template: MessageTemplate | null = null
    if (body.template !== undefined && body.template !== null) {
      if (!isMessageTemplate(body.template)) {
        throw new WorkerError('bad_request', 'template snapshot is malformed')
      }
      template = body.template
    }
    const request: WorkerSendRequest = {
      accountId,
      kind: 'template',
      to,
      templateName,
      template,
    }
    if (typeof body.language === 'string' && body.language.trim()) {
      request.language = body.language.trim()
    }
    if (Array.isArray(body.params)) {
      request.params = body.params.filter(
        (value): value is string => typeof value === 'string'
      )
    }
    if (
      body.messageParams &&
      typeof body.messageParams === 'object' &&
      !Array.isArray(body.messageParams)
    ) {
      request.messageParams = body.messageParams as NonNullable<
        Extract<WorkerSendRequest, { kind: 'template' }>['messageParams']
      >
    }
    if (typeof body.contextMessageId === 'string' && body.contextMessageId) {
      request.contextMessageId = body.contextMessageId
    }
    const contextKey = parseContextKey(body.contextKey)
    if (contextKey) request.contextKey = contextKey
    return request
  }
  if (kind === 'interactive') {
    const to = trimmedString(body.to)
    if (!to) {
      throw new WorkerError('bad_request', 'to is required for interactive sends')
    }
    const validation = validateInteractivePayload(body.payload)
    if (!validation.ok) {
      throw new WorkerError('bad_request', validation.error)
    }
    const request: WorkerSendRequest = {
      accountId,
      kind: 'interactive',
      to,
      payload: body.payload as InteractiveMessagePayload,
    }
    if (typeof body.contextMessageId === 'string' && body.contextMessageId) {
      request.contextMessageId = body.contextMessageId
    }
    const contextKey = parseContextKey(body.contextKey)
    if (contextKey) request.contextKey = contextKey
    return request
  }
  throw new WorkerError('bad_request', 'Unsupported send kind')
}
