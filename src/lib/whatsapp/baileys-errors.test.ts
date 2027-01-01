import { describe, expect, it } from 'vitest'
import {
  baileysErrorMessage,
  baileysErrorStatus,
  baileysFailureFromError,
  baileysFailureFromStubParameters,
  explainBaileysError,
  explainBaileysErrorCode,
  explainDisconnectReason,
  isRetryableBaileysError,
} from './baileys-errors'

function boom(message: string, statusCode?: number, data?: unknown) {
  return {
    isBoom: true,
    message,
    output: statusCode !== undefined ? { statusCode } : undefined,
    ...(data !== undefined ? { data } : {}),
  }
}

describe('baileysErrorStatus / baileysErrorMessage', () => {
  it('reads Boom output.statusCode, statusCode, numeric code and data', () => {
    expect(baileysErrorStatus(boom('x', 401))).toBe(401)
    expect(baileysErrorStatus({ statusCode: 428 })).toBe(428)
    expect(baileysErrorStatus({ code: 429 })).toBe(429)
    expect(baileysErrorStatus({ data: 463 })).toBe(463)
    expect(baileysErrorStatus(440)).toBe(440)
    expect(baileysErrorStatus('503')).toBe(503)
    expect(baileysErrorStatus({ message: 'no status' })).toBeNull()
    expect(baileysErrorStatus(null)).toBeNull()
  })

  it('reads messages from Error, Boom-like objects and strings', () => {
    expect(baileysErrorMessage(new Error('boom'))).toBe('boom')
    expect(baileysErrorMessage(boom('Boom text', 400))).toBe('Boom text')
    expect(baileysErrorMessage('plain')).toBe('plain')
    expect(baileysErrorMessage(null)).toBe('')
  })
})

describe('disconnect codes', () => {
  it.each([
    [401, 'WhatsApp session logged out', 'relogin', false],
    [403, 'WhatsApp account restricted', 'stop', false],
    [411, 'Multi-device mismatch', 'relogin', false],
    [440, 'Session replaced by another device', 'stop', false],
    [515, 'Reconnect required after pairing', 'reconnect', true],
    [408, 'WhatsApp connection timed out', 'reconnect', true],
    [428, 'WhatsApp connection closed', 'reconnect', true],
    [500, 'WhatsApp server error', 'reconnect', true],
    [503, 'WhatsApp service unavailable', 'reconnect', true],
  ] as const)('classifies %i as %s', (code, title, action, retryable) => {
    const explained = explainDisconnectReason(code)
    expect(explained).toMatchObject({
      kind: 'disconnect',
      code,
      title,
      action,
      retryable,
    })
    expect(explained.details).toBeTruthy()
    expect(explained.summary).toContain(String(code))
  })

  it('falls back to a retryable reconnect for unknown / missing codes', () => {
    expect(explainDisconnectReason(999)).toMatchObject({
      kind: 'disconnect',
      code: 999,
      action: 'reconnect',
      retryable: true,
    })
    expect(explainDisconnectReason(null)).toMatchObject({
      code: 500,
      action: 'reconnect',
      retryable: true,
    })
  })
})

describe('explainBaileysError', () => {
  it('maps a logged-out Boom error thrown while sending', () => {
    const explained = explainBaileysError(boom('Connection Closed', 401))
    expect(explained).toMatchObject({
      code: 401,
      title: 'WhatsApp session logged out',
      action: 'relogin',
      retryable: false,
      kind: 'disconnect',
    })
    expect(explained.details).toContain('Connection Closed')
  })

  it('classifies rate limiting by status 429 or rate-overlimit text', () => {
    expect(explainBaileysError(boom('slow', 429))).toMatchObject({
      kind: 'rate_limit',
      code: 429,
      title: 'Rate limited by WhatsApp',
      action: 'retry',
      retryable: true,
    })
    expect(explainBaileysError(new Error('rate-overlimit'))).toMatchObject({
      kind: 'rate_limit',
      code: 429,
    })
  })

  it('classifies reachout timelock / account restriction as 463', () => {
    expect(explainBaileysError(boom('Server rejected the message', 463))).toMatchObject({
      code: 463,
      title: 'New chats restricted',
      action: 'stop',
      retryable: false,
      kind: 'rate_limit',
    })
    expect(
      explainBaileysError(new Error('Your account has been restricted'))
    ).toMatchObject({ code: 463, title: 'New chats restricted' })
  })

  it('maps send rejection codes 400, 404, 409, 413, 415 and 479', () => {
    expect(explainBaileysError(boom('bad', 400))).toMatchObject({
      code: 400,
      title: 'Invalid request',
      action: 'none',
      retryable: false,
      kind: 'send',
    })
    expect(explainBaileysError(boom('not on whatsapp', 404))).toMatchObject({
      code: 404,
      title: 'Recipient not found',
      retryable: false,
    })
    expect(explainBaileysError(boom('duplicate', 409))).toMatchObject({
      code: 409,
      title: 'Duplicate send',
      retryable: false,
    })
    expect(explainBaileysError(boom('too big', 413))).toMatchObject({
      code: 413,
      title: 'Message too large',
      kind: 'media',
    })
    expect(explainBaileysError(boom('bad mime', 415))).toMatchObject({
      code: 415,
      title: 'Unsupported media type',
      kind: 'media',
    })
    expect(explainBaileysError(boom('smax invalid', 479))).toMatchObject({
      code: 479,
      title: 'Message rejected by server',
      action: 'reconnect',
      retryable: true,
    })
  })

  it('maps unknown errors and non-errors to a retryable send failure', () => {
    expect(explainBaileysError(new Error('network wobble'))).toMatchObject({
      code: 500,
      title: 'WhatsApp send failed',
      details: 'network wobble',
      action: 'retry',
      retryable: true,
      kind: 'send',
    })
    expect(explainBaileysError('oops')).toMatchObject({
      code: 500,
      title: 'WhatsApp send failed',
      details: 'oops',
    })
  })

  it('uses Boom data strings as extra detail', () => {
    const explained = explainBaileysError(boom('Rejected', 400, 'recipient not on WhatsApp'))
    expect(explained.details).toContain('recipient not on WhatsApp')
  })

  it('honours an explicit kind override for disconnect errors', () => {
    expect(explainBaileysError(boom('Connection Closed', 428), { kind: 'send' }).kind).toBe(
      'send'
    )
  })
})

describe('failure helpers', () => {
  it('baileysFailureFromError returns the storable { code, title, details } shape', () => {
    expect(baileysFailureFromError(boom('Connection Closed', 440))).toEqual({
      code: 440,
      title: 'Session replaced by another device',
      details: expect.stringContaining('Connection Closed'),
    })
  })

  it('baileysFailureFromStubParameters reads the numeric code and hint', () => {
    expect(baileysFailureFromStubParameters(['463', 'Your account has been restricted'])).toMatchObject({
      code: 463,
      title: 'New chats restricted',
    })
    expect(baileysFailureFromStubParameters(['479'])).toMatchObject({
      code: 479,
      title: 'Message rejected by server',
    })
    expect(baileysFailureFromStubParameters([403])).toMatchObject({
      code: 403,
      title: 'WhatsApp account restricted',
    })
    expect(baileysFailureFromStubParameters(undefined)).toMatchObject({
      code: 500,
      title: 'WhatsApp send failed',
    })
  })

  it('explainBaileysErrorCode handles null codes and explicit kind', () => {
    expect(explainBaileysErrorCode(null)).toMatchObject({
      code: 500,
      title: 'WhatsApp send failed',
    })
    expect(explainBaileysErrorCode(413, { kind: 'media' }).kind).toBe('media')
  })

  it('isRetryableBaileysError mirrors the explanation', () => {
    expect(isRetryableBaileysError(boom('timeout', 408))).toBe(true)
    expect(isRetryableBaileysError(boom('logged out', 401))).toBe(false)
  })
})
