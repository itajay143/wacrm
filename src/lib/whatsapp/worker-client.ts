/**
 * App-side client for the authenticated internal worker HTTP server.
 *
 * Every call carries WHATSAPP_WORKER_SECRET as a Bearer token and talks
 * only to WHATSAPP_WORKER_URL (internal Docker network) — or, in the
 * embedded single-process fallback, to 127.0.0.1:WHATSAPP_WORKER_PORT.
 */

import type {
  SessionCommandType,
  WorkerApiResponse,
  WorkerErrorCode,
  WorkerFailure,
  WorkerSendRequest,
  WorkerSendResult,
  WorkerSessionSnapshot,
  WorkerSessionStatusResponse,
} from './worker-protocol'

export interface WorkerClientErrorOptions {
  failure?: WorkerFailure | null
  action?: string | null
  retryable?: boolean | null
  reason?: string | null
  reasonValues?: Record<string, string | number> | null
}

export class WorkerClientError extends Error {
  readonly code: WorkerErrorCode
  readonly httpStatus: number
  /** Provider failure classification `{ code, title, details }`, when supplied. */
  readonly failure: WorkerFailure | null
  readonly action: string | null
  readonly retryable: boolean | null
  /** Structured message key for localized reasons (e.g. template render validation). */
  readonly reason: string | null
  readonly reasonValues: Record<string, string | number> | null

  constructor(
    code: WorkerErrorCode,
    message: string,
    httpStatus: number,
    options: WorkerClientErrorOptions = {}
  ) {
    super(message)
    this.name = 'WorkerClientError'
    this.code = code
    this.httpStatus = httpStatus
    this.failure = options.failure ?? null
    this.action = options.action ?? null
    this.retryable = options.retryable ?? null
    this.reason = options.reason ?? null
    this.reasonValues = options.reasonValues ?? null
  }
}

export class WorkerUnavailableError extends WorkerClientError {
  constructor(
    message = 'WhatsApp worker is not reachable. Check that the worker service is running.'
  ) {
    super('worker_unavailable', message, 503)
    this.name = 'WorkerUnavailableError'
  }
}

type Env = Record<string, string | undefined>

export function getWorkerBaseUrl(env: Env = process.env): string | null {
  const url = env.WHATSAPP_WORKER_URL?.trim()
  if (url) return url.replace(/\/+$/, '')
  if (env.ENABLE_EMBEDDED_WHATSAPP_WORKER === 'true') {
    const port = env.WHATSAPP_WORKER_PORT?.trim() || '3100'
    return `http://127.0.0.1:${port}`
  }
  return null
}

export function isWorkerConfigured(env: Env = process.env): boolean {
  return Boolean(getWorkerBaseUrl(env) && env.WHATSAPP_WORKER_SECRET?.trim())
}

export interface WorkerRequestOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  timeoutMs?: number
  env?: Env
  fetchImpl?: typeof fetch
}

export async function workerRequest<T>(
  path: string,
  options: WorkerRequestOptions = {}
): Promise<T> {
  const env = options.env ?? process.env
  const baseUrl = getWorkerBaseUrl(env)
  const secret = env.WHATSAPP_WORKER_SECRET?.trim()
  if (!baseUrl || !secret) {
    throw new WorkerUnavailableError(
      'WhatsApp worker is not configured (set WHATSAPP_WORKER_URL and WHATSAPP_WORKER_SECRET)'
    )
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const method = options.method ?? 'GET'
  let response: Response
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${secret}`,
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      cache: 'no-store',
    })
  } catch (err) {
    throw new WorkerUnavailableError(
      `WhatsApp worker is not reachable (${err instanceof Error ? err.message : 'network error'})`
    )
  }

  let payload: WorkerApiResponse<T> | null = null
  try {
    payload = (await response.json()) as WorkerApiResponse<T>
  } catch {
    payload = null
  }

  if (!response.ok || !payload || payload.ok !== true) {
    const error =
      payload && payload.ok === false
        ? payload.error
        : { code: 'internal' as WorkerErrorCode, message: `Worker returned HTTP ${response.status}` }
    throw new WorkerClientError(error.code, error.message, response.status, {
      failure: error.failure ?? null,
      action: error.action ?? null,
      retryable: error.retryable ?? null,
      reason: error.reason ?? null,
      reasonValues: error.reasonValues ?? null,
    })
  }
  return payload as T
}

export async function workerSend(
  request: WorkerSendRequest
): Promise<WorkerSendResult> {
  const response = await workerRequest<{ result: WorkerSendResult }>('/internal/send', {
    method: 'POST',
    body: request,
  })
  return response.result
}

export async function workerSessionStatus(
  accountId: string
): Promise<WorkerSessionSnapshot> {
  const response = await workerRequest<WorkerSessionStatusResponse>(
    `/internal/session/status?accountId=${encodeURIComponent(accountId)}`
  )
  return response.session
}

export async function workerSessionCommand(
  type: SessionCommandType,
  accountId: string,
  commandId?: string
): Promise<WorkerSessionSnapshot> {
  const response = await workerRequest<{ session: WorkerSessionSnapshot }>(
    `/internal/session/${type}`,
    {
      method: 'POST',
      body: { accountId, ...(commandId ? { commandId } : {}) },
    }
  )
  return response.session
}
