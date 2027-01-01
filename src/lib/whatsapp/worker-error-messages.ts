/**
 * Localized user-facing text for WhatsApp Web worker errors and statuses.
 *
 * The worker speaks English (logs, stored audit rows and the internal
 * protocol stay English) and attaches structured fields: the worker error
 * `code`, the provider `failure.code` (`baileys-errors.ts`), the
 * recommended `action`/`retryable` flags and an optional `reason` key
 * for template-render validation failures. The app maps those codes onto
 * the active locale's `messages/*.json` catalogue here, so API responses
 * and UI surfaces are localized without changing the wire contract.
 */

import { getT, type Translate } from '@/lib/i18n/translate'
import {
  WORKER_ERROR_CODES,
  type WorkerErrorCode,
  type WorkerFailure,
} from './worker-protocol'

/**
 * Baileys failure codes covered by `LibErrors.worker.failures.<code>`
 * in every locale catalogue. Keep in sync with `baileys-errors.ts` and
 * `messages/en.json` (a test asserts the English titles match).
 */
export const LOCALIZED_FAILURE_CODES = [
  400, 401, 403, 404, 408, 409, 411, 413, 415, 428, 429, 440, 463, 479, 500,
  503, 515,
] as const

const LOCALIZED_FAILURE_CODE_SET = new Set<number>(LOCALIZED_FAILURE_CODES)
const WORKER_ERROR_CODE_SET = new Set<string>(WORKER_ERROR_CODES)

export interface WorkerErrorLike {
  code?: WorkerErrorCode | 'baileys_unsupported' | string | null
  message?: string | null
  failure?: WorkerFailure | null
  reason?: string | null
  reasonValues?: Record<string, string | number> | null
}

export interface WorkerMessageTranslators {
  worker: Translate
  templates: Translate
}

function resolveTranslators(
  translators: Partial<WorkerMessageTranslators> = {},
): WorkerMessageTranslators {
  return {
    worker: translators.worker ?? getT('LibErrors.worker'),
    templates: translators.templates ?? getT('Validation.templates'),
  }
}

function normalizeErrorCode(code: string | null | undefined): string | null {
  if (!code) return null
  if (code === 'baileys_unsupported') return 'unsupported'
  return code
}

/**
 * Map a stored provider failure `{ code, title, details }` to the active
 * locale when the numeric code is one we know; unknown codes (for
 * example Meta Cloud API errors) pass through untouched.
 */
export function localizeWorkerFailure(
  failure: WorkerFailure | null | undefined,
  translators: Partial<WorkerMessageTranslators> = {},
): WorkerFailure | null {
  if (!failure) return null
  if (!LOCALIZED_FAILURE_CODE_SET.has(failure.code)) return failure
  const { worker } = resolveTranslators(translators)
  return {
    code: failure.code,
    title: worker(`failures.${failure.code}.title`),
    details: worker(`failures.${failure.code}.details`),
  }
}

function formatFailure(failure: WorkerFailure): string {
  return failure.details
    ? `${failure.title} — ${failure.details}`
    : failure.title
}

/**
 * User-facing localized message for a worker error. Order of preference:
 * structured template `reason` (localized from `Validation.templates`),
 * provider `failure.code` (localized from `LibErrors.worker.failures`),
 * worker error `code` (localized from `LibErrors.worker.errors`), then
 * the raw worker message as a last resort.
 */
export function localizeWorkerError(
  error: WorkerErrorLike,
  translators: Partial<WorkerMessageTranslators> = {},
): string {
  const { worker, templates } = resolveTranslators(translators)

  if (error.reason) {
    try {
      const rendered = templates(
        error.reason,
        error.reasonValues ?? undefined,
      )
      if (rendered && rendered !== error.reason) return rendered
    } catch {
      // Fall through to the code/failure mapping below.
    }
  }

  if (error.failure) {
    const localized = localizeWorkerFailure(error.failure, { worker })
    if (localized) return formatFailure(localized)
  }

  const code = normalizeErrorCode(error.code)
  if (code && WORKER_ERROR_CODE_SET.has(code)) {
    const message = (error.message ?? '').trim()
    if (code === 'bad_request' && message) {
      return `${worker('errors.bad_request')} (${message})`
    }
    return worker(`errors.${code}`)
  }

  const message = (error.message ?? '').trim()
  if (message) return message
  return worker('errors.internal')
}

/**
 * Localize the `[code] title: details` error strings the worker queue
 * stores on `whatsapp_outbound_queue.error` / broadcast recipients.
 * Strings that do not start with a known numeric failure code (for
 * example partial-template messages) are returned unchanged.
 */
export function localizeWorkerQueueError(
  message: string | null | undefined,
  translators: Partial<WorkerMessageTranslators> = {},
): string {
  if (!message) return ''
  const match = /^\[(\d+)\]\s*([\s\S]*)$/.exec(message.trim())
  if (!match) return message
  const code = Number(match[1])
  if (!LOCALIZED_FAILURE_CODE_SET.has(code)) return message
  const { worker } = resolveTranslators(translators)
  return formatFailure({
    code,
    title: worker(`failures.${code}.title`),
    details: worker(`failures.${code}.details`),
  })
}

/**
 * Localize a session snapshot's `lastError` when its
 * `lastDisconnectCode` maps to a known Baileys failure; otherwise keep
 * the stored message.
 */
export function localizeSessionLastError(
  lastDisconnectCode: number | null | undefined,
  lastError: string | null | undefined,
  translators: Partial<WorkerMessageTranslators> = {},
): string | null {
  if (lastDisconnectCode && LOCALIZED_FAILURE_CODE_SET.has(lastDisconnectCode)) {
    const { worker } = resolveTranslators(translators)
    return formatFailure({
      code: lastDisconnectCode,
      title: worker(`failures.${lastDisconnectCode}.title`),
      details: worker(`failures.${lastDisconnectCode}.details`),
    })
  }
  return lastError ?? null
}
