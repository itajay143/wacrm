import type { WorkerErrorCode } from '../src/lib/whatsapp/worker-protocol'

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

export class WorkerError extends Error {
  readonly code: WorkerErrorCode
  readonly httpStatus: number

  constructor(code: WorkerErrorCode, message: string, httpStatus?: number) {
    super(message)
    this.name = 'WorkerError'
    this.code = code
    this.httpStatus = httpStatus ?? DEFAULT_STATUS[code]
  }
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
} {
  const workerError = toWorkerError(err)
  return {
    code: workerError.code,
    message: workerError.message,
    httpStatus: workerError.httpStatus,
  }
}
