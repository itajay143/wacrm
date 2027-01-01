import type {
  WorkerErrorCode,
  WorkerFailure,
} from '../src/lib/whatsapp/worker-protocol'
import {
  baileysErrorMessage,
  explainBaileysError,
  type BaileysErrorAction,
  type BaileysErrorKind,
} from '../src/lib/whatsapp/baileys-errors'

const DEFAULT_STATUS: Record<WorkerErrorCode, number> = {
  unauthorized: 401,
  bad_request: 400,
  not_found: 404,
  not_connected: 409,
  locked: 409,
  unsupported: 501,
  send_failed: 502,
  internal: 500,
  worker_unavailable: 503,
  not_configured: 400,
}

export interface WorkerErrorOptions {
  failure?: WorkerFailure | null
  action?: BaileysErrorAction | null
  retryable?: boolean | null
  /** Structured `Validation.templates` message key the app localizes. */
  reason?: string | null
  reasonValues?: Record<string, string | number> | null
}

export class WorkerError extends Error {
  readonly code: WorkerErrorCode
  readonly httpStatus: number
  readonly failure: WorkerFailure | null
  readonly action: BaileysErrorAction | null
  readonly retryable: boolean | null
  readonly reason: string | null
  readonly reasonValues: Record<string, string | number> | null

  constructor(
    code: WorkerErrorCode,
    message: string,
    httpStatus?: number,
    options: WorkerErrorOptions = {}
  ) {
    super(message)
    this.name = 'WorkerError'
    this.code = code
    this.httpStatus = httpStatus ?? DEFAULT_STATUS[code]
    this.failure = options.failure ?? null
    this.action = options.action ?? null
    this.retryable = options.retryable ?? null
    this.reason = options.reason ?? null
    this.reasonValues = options.reasonValues ?? null
  }
}

/**
 * Classify a Baileys send/media failure into the stored
 * `{ code, title, details }` shape (`baileys-errors.ts`) and wrap it in
 * a `WorkerError` that carries the original message plus the failure
 * metadata over the internal HTTP protocol.
 */
export function sendFailureError(
  err: unknown,
  fallbackMessage: string,
  kind: BaileysErrorKind = 'send'
): WorkerError {
  const explanation = explainBaileysError(err, { kind })
  const original = baileysErrorMessage(err).trim() || fallbackMessage
  return new WorkerError('send_failed', original, 502, {
    failure: {
      code: explanation.code,
      title: explanation.title,
      details: explanation.details,
    },
    action: explanation.action,
    retryable: explanation.retryable,
  })
}

export function toWorkerError(err: unknown): WorkerError {
  if (err instanceof WorkerError) return err
  const message = err instanceof Error ? err.message : 'Worker operation failed'
  return new WorkerError('internal', message)
}

export function workerErrorBody(err: unknown): {
  code: WorkerErrorCode
  message: string
  httpStatus: number
  failure: WorkerFailure | null
  action: BaileysErrorAction | null
  retryable: boolean | null
  reason: string | null
  reasonValues: Record<string, string | number> | null
} {
  const workerError = toWorkerError(err)
  return {
    code: workerError.code,
    message: workerError.message,
    httpStatus: workerError.httpStatus,
    failure: workerError.failure,
    action: workerError.action,
    retryable: workerError.retryable,
    reason: workerError.reason,
    reasonValues: workerError.reasonValues,
  }
}

