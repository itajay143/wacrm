/**
 * Map WhatsApp Web (Baileys) send, disconnect and rate-limit failures
 * onto the CRM's existing error shape.
 *
 * The Cloud API path stores Meta's `code` / `title` / `error_data.details`
 * in `messages.error_code` / `error_title` / `error_details` (migration
 * 042), and the failed-messages UI renders `title — details`. Baileys
 * throws Boom errors (`output.statusCode`), disconnect codes
 * (`DisconnectReason`) and WhatsApp server codes (463 reachout timelock,
 * 479 smax-invalid, `rate-overlimit`, …) — none of which say what a
 * person should do. This module classifies them into the same
 * `{ code, title, details }` failure shape plus an actionable
 * explanation and a recommended action (`retry`, `reconnect`,
 * `relogin`, `stop`, `none`) for the worker and the inbox.
 *
 * Pure — no I/O, no Baileys import. Structural, so it accepts Boom
 * errors, plain `Error`s, `{ output: { statusCode } }` mocks and raw
 * numeric codes alike.
 */

export type BaileysErrorKind = 'send' | 'disconnect' | 'rate_limit' | 'media' | 'unknown'

export type BaileysErrorAction =
  | 'retry'
  | 'reconnect'
  | 'relogin'
  | 'stop'
  | 'none'

/** Same shape the status pipeline stores in `messages.error_*` (migration 042). */
export interface BaileysFailure {
  code: number
  title: string
  details: string | null
}

export interface BaileysErrorExplanation extends BaileysFailure {
  kind: BaileysErrorKind
  /** Actionable, user-facing sentence for the failed-messages UI / logs. */
  summary: string
  action: BaileysErrorAction
  retryable: boolean
}

interface FailureSpec {
  title: string
  details: string
  summary: string
  action: BaileysErrorAction
  retryable: boolean
  kind: BaileysErrorKind
}

/**
 * DisconnectReason values from Baileys (`Types/index.d.ts`). The same
 * table backs both `connection.update` disconnect handling and send
 * errors that wrap a closed socket.
 */
const DISCONNECT_SPECS: Record<number, FailureSpec> = {
  401: {
    title: 'WhatsApp session logged out',
    details:
      'This device was unlinked from WhatsApp. Scan the QR code again to reconnect.',
    summary:
      'WhatsApp logged this session out (401 loggedOut). Open Settings → WhatsApp and pair the number again.',
    action: 'relogin',
    retryable: false,
    kind: 'disconnect',
  },
  403: {
    title: 'WhatsApp account restricted',
    details:
      'WhatsApp refused this account (banned or blocked). Reconnecting will not help; check the number in the WhatsApp app.',
    summary:
      'WhatsApp refused the account (403 forbidden). Stop sending and check the number in the WhatsApp app before trying again.',
    action: 'stop',
    retryable: false,
    kind: 'disconnect',
  },
  408: {
    title: 'WhatsApp connection timed out',
    details: 'The connection to WhatsApp timed out. Reconnecting with the same credentials.',
    summary: 'The WhatsApp Web connection timed out (408). The session will reconnect automatically.',
    action: 'reconnect',
    retryable: true,
    kind: 'disconnect',
  },
  411: {
    title: 'Multi-device mismatch',
    details:
      'WhatsApp rejected the session because of a multi-device protocol mismatch. Update the WhatsApp Web client (Baileys) and pair again.',
    summary:
      'WhatsApp refused the session (411 multideviceMismatch). Update the Baileys version and pair the number again.',
    action: 'relogin',
    retryable: false,
    kind: 'disconnect',
  },
  428: {
    title: 'WhatsApp connection closed',
    details: 'The WhatsApp Web socket closed. Reconnecting with the same credentials.',
    summary: 'The WhatsApp Web connection closed (428). The session will reconnect automatically.',
    action: 'reconnect',
    retryable: true,
    kind: 'disconnect',
  },
  440: {
    title: 'Session replaced by another device',
    details:
      'Another WhatsApp Web session connected with the same account. Only one worker can hold a session — stop the other instance, then reconnect.',
    summary:
      'Another client took over this WhatsApp session (440 connectionReplaced). Stop the duplicate worker/session, then reconnect.',
    action: 'stop',
    retryable: false,
    kind: 'disconnect',
  },
  500: {
    title: 'WhatsApp server error',
    details: 'WhatsApp reported an internal error. The session will reconnect with backoff.',
    summary: 'WhatsApp returned an internal error (500 badSession). The session will reconnect with backoff.',
    action: 'reconnect',
    retryable: true,
    kind: 'disconnect',
  },
  503: {
    title: 'WhatsApp service unavailable',
    details: 'WhatsApp is temporarily unavailable. Try again shortly.',
    summary: 'WhatsApp is temporarily unavailable (503). The session will reconnect shortly.',
    action: 'reconnect',
    retryable: true,
    kind: 'disconnect',
  },
  515: {
    title: 'Reconnect required after pairing',
    details: 'WhatsApp asked for a new connection. Reconnect with the same credentials.',
    summary: 'WhatsApp asked the client to reconnect (515 restartRequired). This is normal right after pairing.',
    action: 'reconnect',
    retryable: true,
    kind: 'disconnect',
  },
}

const DISCONNECT_CODES = new Set(Object.keys(DISCONNECT_SPECS).map(Number))

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

/** Best-effort numeric status out of a Boom error, plain error or number. */
export function baileysErrorStatus(err: unknown): number | null {
  if (typeof err === 'number' && Number.isFinite(err)) return err
  if (typeof err === 'string') {
    const parsed = Number.parseInt(err, 10)
    return Number.isFinite(parsed) && String(parsed) === err.trim() ? parsed : null
  }
  const record = asRecord(err)
  if (!record) return null
  const output = asRecord(record.output)
  const candidates = [
    output?.statusCode,
    record.statusCode,
    typeof record.code === 'number' ? record.code : null,
    typeof record.data === 'number' ? record.data : null,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return null
}

/** Human message from an Error, Boom error or plain value. */
export function baileysErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  const record = asRecord(err)
  if (record && typeof record.message === 'string') return record.message
  return ''
}

function extraDetail(err: unknown): string | null {
  const record = asRecord(err)
  if (!record) return null
  if (typeof record.data === 'string' && record.data.trim()) return record.data.trim()
  return null
}

function appendDetail(details: string, extra: string | null, fallbackMessage: string): string {
  if (extra && !details.includes(extra)) return `${details} (${extra})`
  const trimmed = fallbackMessage.trim()
  if (trimmed && !details.toLowerCase().includes(trimmed.toLowerCase())) {
    return `${details} (${trimmed})`
  }
  return details
}

function specToExplanation(
  code: number,
  spec: FailureSpec,
  extra?: { message?: string; detail?: string | null }
): BaileysErrorExplanation {
  const raw = extra?.detail ?? extra?.message ?? ''
  return {
    code,
    title: spec.title,
    details: appendDetail(spec.details, raw.trim() || null, ''),
    summary: spec.summary,
    action: spec.action,
    retryable: spec.retryable,
    kind: spec.kind,
  }
}

function isRateLimitSignal(code: number | null, message: string): boolean {
  if (code === 429) return true
  return /rate[- ]?overlimit|rate[- ]?limit|too many requests|slow down|throttl/i.test(message)
}

function isAccountRestrictedSignal(code: number | null, message: string): boolean {
  if (code === 463) return true
  return /account has been restricted|reachout.*timelock|new chats.*restrict/i.test(message)
}

/**
 * Explain a numeric WhatsApp error code (e.g. a `messages.update` ERROR
 * stub parameter or a rejected-message ACK) without an Error object.
 */
export function explainBaileysErrorCode(
  code: number | null | undefined,
  options: { message?: string | null; detail?: string | null; kind?: BaileysErrorKind } = {}
): BaileysErrorExplanation {
  const message = options.message ?? ''
  const detail = options.detail ?? null

  if (isRateLimitSignal(code ?? null, `${message} ${detail ?? ''}`)) {
    const rateSpec: FailureSpec = {
      title: 'Rate limited by WhatsApp',
      details: 'WhatsApp is throttling this number. Slow down sending and try again later.',
      summary:
        'WhatsApp rate-limited this number (429). Wait before sending again; the paced queue will back off.',
      action: 'retry',
      retryable: true,
      kind: 'rate_limit',
    }
    return specToExplanation(429, rateSpec, { detail })
  }

  if (isAccountRestrictedSignal(code ?? null, `${message} ${detail ?? ''}`)) {
    const restrictedSpec: FailureSpec = {
      title: 'New chats restricted',
      details:
        'WhatsApp restricted this account from starting new chats (reachout timelock). Existing conversations still work; avoid messaging new contacts for now.',
      summary:
        'WhatsApp blocked starting new chats for this number (463). Keep to existing conversations until the restriction lifts.',
      action: 'stop',
      retryable: false,
      kind: 'rate_limit',
    }
    return specToExplanation(463, restrictedSpec, { detail })
  }

  if (code !== null && code !== undefined && DISCONNECT_SPECS[code]) {
    const spec = DISCONNECT_SPECS[code]
    if (options.kind) return specToExplanation(code, { ...spec, kind: options.kind }, { detail, message })
    return specToExplanation(code, spec, { detail, message })
  }

  if (code === 400) {
    return {
      code: 400,
      title: 'Invalid request',
      details: detail || message || 'WhatsApp rejected the message parameters.',
      summary: 'WhatsApp rejected the message as invalid (400). Check the recipient and content.',
      action: 'none',
      retryable: false,
      kind: options.kind ?? 'send',
    }
  }
  if (code === 404) {
    return {
      code: 404,
      title: 'Recipient not found',
      details: 'The contact is not on WhatsApp or the number is invalid.',
      summary: 'WhatsApp could not find this recipient (404). Check the number is on WhatsApp.',
      action: 'none',
      retryable: false,
      kind: options.kind ?? 'send',
    }
  }
  if (code === 409) {
    return {
      code: 409,
      title: 'Duplicate send',
      details:
        'A message with this ID is already awaiting acknowledgement. Retry with a fresh message id.',
      summary: 'WhatsApp already has a message with this ID awaiting acknowledgement (409).',
      action: 'none',
      retryable: false,
      kind: options.kind ?? 'send',
    }
  }
  if (code === 413) {
    return {
      code: 413,
      title: 'Message too large',
      details: detail || message || 'The attachment exceeds the size WhatsApp accepts.',
      summary: 'The attachment is too large to send (413).',
      action: 'none',
      retryable: false,
      kind: options.kind ?? 'media',
    }
  }
  if (code === 415) {
    return {
      code: 415,
      title: 'Unsupported media type',
      details: detail || message || 'The attachment type is not supported by WhatsApp.',
      summary: 'WhatsApp does not accept this file type (415).',
      action: 'none',
      retryable: false,
      kind: options.kind ?? 'media',
    }
  }
  if (code === 479) {
    return {
      code: 479,
      title: 'Message rejected by server',
      details:
        'WhatsApp rejected the message (stale device session or malformed addressing). Restart the session and try again.',
      summary:
        'WhatsApp rejected the message as invalid for this device session (479). Restart the WhatsApp session and retry.',
      action: 'reconnect',
      retryable: true,
      kind: options.kind ?? 'send',
    }
  }

  const resolvedCode = code ?? 500
  return {
    code: resolvedCode,
    title: 'WhatsApp send failed',
    details: detail || message || 'WhatsApp rejected the message.',
    summary: `WhatsApp could not send the message (code ${resolvedCode})${
      detail || message ? `: ${detail || message}` : ''
    }.`,
    action: 'retry',
    retryable: true,
    kind: options.kind ?? 'send',
  }
}

/** Explain a `connection.update` disconnect code (`lastDisconnect.error`). */
export function explainDisconnectReason(
  code: number | null | undefined,
  message?: string | null
): BaileysErrorExplanation {
  const resolved = code ?? 500
  const spec = DISCONNECT_SPECS[resolved]
  if (spec) return specToExplanation(resolved, spec, { message: message ?? undefined })
  return {
    code: resolved,
    title: 'WhatsApp connection lost',
    details: 'The WhatsApp Web connection closed unexpectedly. The worker will reconnect automatically.',
    summary: `The WhatsApp Web connection closed (code ${resolved}). The worker will reconnect automatically.`,
    action: 'reconnect',
    retryable: true,
    kind: 'disconnect',
  }
}

/**
 * Classify an error thrown while sending via Baileys (Boom, plain
 * Error, numeric status) into the stored failure shape plus a
 * user-facing explanation and recommended action.
 */
export function explainBaileysError(
  err: unknown,
  options: { kind?: BaileysErrorKind } = {}
): BaileysErrorExplanation {
  const status = baileysErrorStatus(err)
  const message = baileysErrorMessage(err)
  const detail = extraDetail(err)
  const combined = `${message} ${detail ?? ''}`

  if (isRateLimitSignal(status, combined)) {
    return explainBaileysErrorCode(429, { detail: detail || message, kind: 'rate_limit' })
  }
  if (isAccountRestrictedSignal(status, combined)) {
    return explainBaileysErrorCode(463, { detail: detail || message, kind: 'rate_limit' })
  }
  if (status !== null && DISCONNECT_CODES.has(status)) {
    return explainBaileysErrorCode(status, {
      message,
      detail,
      kind: options.kind ?? 'disconnect',
    })
  }
  if (status !== null) {
    return explainBaileysErrorCode(status, {
      message,
      detail,
      kind: options.kind ?? (status === 413 || status === 415 ? 'media' : 'send'),
    })
  }
  // No status code at all: a plain Error from the socket / fetch layer.
  return explainBaileysErrorCode(undefined, {
    message: message || undefined,
    detail,
    kind: options.kind ?? 'send',
  })
}

/** The `{ code, title, details }` shape stored on failed messages/recipients. */
export function baileysFailureFromError(
  err: unknown,
  options: { kind?: BaileysErrorKind } = {}
): BaileysFailure {
  const { code, title, details } = explainBaileysError(err, options)
  return { code, title, details }
}

/** Whether retrying the same operation could succeed. */
export function isRetryableBaileysError(err: unknown): boolean {
  return explainBaileysError(err).retryable
}

/**
 * Failure for a `messages.update` status=ERROR entry, whose
 * `messageStubParameters[0]` carries WhatsApp's numeric error code
 * (e.g. `'463'`) and an optional second human hint.
 */
export function baileysFailureFromStubParameters(
  stubParameters: unknown
): BaileysFailure {
  const params = Array.isArray(stubParameters) ? stubParameters : []
  const first = params[0]
  const code =
    typeof first === 'number'
      ? first
      : typeof first === 'string' && /^\d+$/.test(first.trim())
        ? Number.parseInt(first.trim(), 10)
        : null
  const hint = params
    .slice(1)
    .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    .join(' — ')
  const explained = explainBaileysErrorCode(code, {
    message: hint || undefined,
    kind: 'send',
  })
  return {
    code: explained.code,
    title: explained.title,
    details: explained.details,
  }
}
