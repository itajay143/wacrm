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
  WorkerErrorCode,
  WorkerSendRequest,
} from '../src/lib/whatsapp/worker-protocol'
import { isSessionCommandType } from '../src/lib/whatsapp/worker-protocol'
import type { SessionCommandConsumer } from './command-consumer'
import { toWorkerError, WorkerError, workerErrorBody } from './errors'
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
  message: string
): void {
  sendJson(res, httpStatus, { ok: false, error: { code, message } })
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
        sendJson(res, 200, {
          ok: true,
          workerId,
          authStore,
          embedded,
          sessions: manager.sessionCount(),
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
      sendError(res, info.httpStatus, info.code, info.message)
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

function parseSendRequest(
  accountId: string,
  body: Record<string, unknown>
): WorkerSendRequest {
  const kind = body.kind
  if (kind === 'text') {
    const to = typeof body.to === 'string' ? body.to.trim() : ''
    const text = typeof body.text === 'string' ? body.text : ''
    if (!to || !text) {
      throw new WorkerError('bad_request', 'to and text are required for text sends')
    }
    const request: WorkerSendRequest = { accountId, kind: 'text', to, text }
    if (typeof body.contextMessageId === 'string' && body.contextMessageId) {
      request.contextMessageId = body.contextMessageId
    }
    return request
  }
  if (kind === 'reaction') {
    const to = typeof body.to === 'string' ? body.to.trim() : ''
    const targetMessageId =
      typeof body.targetMessageId === 'string' ? body.targetMessageId.trim() : ''
    const emoji = typeof body.emoji === 'string' ? body.emoji : null
    if (!to || !targetMessageId || emoji === null) {
      throw new WorkerError(
        'bad_request',
        'to, targetMessageId and emoji are required for reactions'
      )
    }
    return { accountId, kind: 'reaction', to, targetMessageId, emoji }
  }
  if (kind === 'typing') {
    const messageId =
      typeof body.messageId === 'string' ? body.messageId.trim() : ''
    if (!messageId) {
      throw new WorkerError('bad_request', 'messageId is required for typing')
    }
    return { accountId, kind: 'typing', messageId }
  }
  throw new WorkerError('bad_request', 'Unsupported send kind')
}
