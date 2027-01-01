import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'

import en from '../../../messages/en.json'
import es from '../../../messages/es.json'
import ko from '../../../messages/ko.json'
import pt from '../../../messages/pt.json'
import { explainBaileysErrorCode } from './baileys-errors'
import {
  LOCALIZED_FAILURE_CODES,
  localizeSessionLastError,
  localizeWorkerError,
  localizeWorkerFailure,
  localizeWorkerQueueError,
  type WorkerMessageTranslators,
} from './worker-error-messages'
import { WORKER_ERROR_CODES } from './worker-protocol'

const catalogues: Record<string, Record<string, unknown>> = { en, es, pt, ko }

function translatorsFor(locale: string): WorkerMessageTranslators {
  const messages = catalogues[locale]
  return {
    worker: createTranslator({
      locale,
      messages,
      namespace: 'LibErrors.worker',
    }) as unknown as WorkerMessageTranslators['worker'],
    templates: createTranslator({
      locale,
      messages,
      namespace: 'Validation.templates',
    }) as unknown as WorkerMessageTranslators['templates'],
  }
}

function valueAt(path: string, locale: string): string {
  const segments = path.split('.')
  let node: unknown = catalogues[locale]
  for (const segment of segments) {
    node = (node as Record<string, unknown>)[segment]
  }
  return String(node)
}

describe('worker error message catalogue', () => {
  it('has a localized message for every WorkerErrorCode in every locale', () => {
    for (const locale of Object.keys(catalogues)) {
      for (const code of WORKER_ERROR_CODES) {
        const message = valueAt(`LibErrors.worker.errors.${code}`, locale)
        expect(message.length, `${locale} ${code}`).toBeGreaterThan(0)
      }
    }
  })

  it('keeps the English failure titles in sync with baileys-errors.ts', () => {
    for (const code of LOCALIZED_FAILURE_CODES) {
      const explained = explainBaileysErrorCode(code)
      expect(
        valueAt(`LibErrors.worker.failures.${code}.title`, 'en'),
        String(code),
      ).toBe(explained.title)
      expect(
        valueAt(`LibErrors.worker.failures.${code}.details`, 'en'),
        String(code),
      ).toBeTruthy()
    }
  })

  it('has failure title + details in all four locales', () => {
    for (const locale of ['en', 'es', 'pt', 'ko']) {
      for (const code of LOCALIZED_FAILURE_CODES) {
        expect(valueAt(`LibErrors.worker.failures.${code}.title`, locale)).toBeTruthy()
        expect(valueAt(`LibErrors.worker.failures.${code}.details`, locale)).toBeTruthy()
      }
    }
  })
})

describe('localizeWorkerError', () => {
  it('maps a worker error code to the localized catalogue', () => {
    expect(
      localizeWorkerError({ code: 'not_connected', message: 'worker english' }, translatorsFor('en')),
    ).toBe(valueAt('LibErrors.worker.errors.not_connected', 'en'))
    expect(
      localizeWorkerError({ code: 'not_connected' }, translatorsFor('es')),
    ).toBe(valueAt('LibErrors.worker.errors.not_connected', 'es'))
    expect(
      localizeWorkerError({ code: 'worker_unavailable' }, translatorsFor('pt')),
    ).toBe(valueAt('LibErrors.worker.errors.worker_unavailable', 'pt'))
    expect(
      localizeWorkerError({ code: 'unsupported' }, translatorsFor('ko')),
    ).toBe(valueAt('LibErrors.worker.errors.unsupported', 'ko'))
  })

  it('maps baileys_unsupported to the unsupported message', () => {
    expect(
      localizeWorkerError({ code: 'baileys_unsupported', message: 'nope' }, translatorsFor('en')),
    ).toBe(valueAt('LibErrors.worker.errors.unsupported', 'en'))
  })

  it('keeps the worker detail on bad_request', () => {
    const message = localizeWorkerError(
      { code: 'bad_request', message: 'Recipient phone number is invalid' },
      translatorsFor('en'),
    )
    expect(message).toContain(valueAt('LibErrors.worker.errors.bad_request', 'en'))
    expect(message).toContain('Recipient phone number is invalid')
  })

  it('localizes a provider failure by its numeric code', () => {
    const message = localizeWorkerError(
      {
        code: 'send_failed',
        message: 'rate-overlimit',
        failure: {
          code: 429,
          title: 'Rate limited by WhatsApp',
          details: 'WhatsApp is throttling this number.',
        },
      },
      translatorsFor('es'),
    )
    expect(message).toBe(
      `${valueAt('LibErrors.worker.failures.429.title', 'es')} — ${valueAt('LibErrors.worker.failures.429.details', 'es')}`,
    )
  })

  it('localizes a structured template render reason via Validation.templates', () => {
    const message = localizeWorkerError(
      {
        code: 'bad_request',
        message: 'Header text variable {{1}} requires a value — pass headerText.',
        reason: 'headerTextValueRequired',
        reasonValues: { var: '{{1}}' },
      },
      translatorsFor('es'),
    )
    expect(message).toBe('La variable {{1}} del encabezado de texto requiere un valor; envía headerText.')
  })

  it('falls back to the worker message for unknown errors', () => {
    expect(
      localizeWorkerError({ code: 'weird', message: 'raw failure' }, translatorsFor('en')),
    ).toBe('raw failure')
  })
})

describe('localizeWorkerFailure', () => {
  it('localizes known codes and passes unknown provider codes through', () => {
    const metaFailure = { code: 131049, title: 'Blocked', details: 'ecosystem' }
    expect(localizeWorkerFailure(metaFailure, translatorsFor('es'))).toEqual(metaFailure)
    expect(
      localizeWorkerFailure(
        { code: 401, title: 'WhatsApp session logged out', details: 'old' },
        translatorsFor('pt'),
      ),
    ).toEqual({
      code: 401,
      title: valueAt('LibErrors.worker.failures.401.title', 'pt'),
      details: valueAt('LibErrors.worker.failures.401.details', 'pt'),
    })
    expect(localizeWorkerFailure(null)).toBeNull()
  })
})

describe('localizeWorkerQueueError', () => {
  it('localizes [code] queue error strings', () => {
    expect(
      localizeWorkerQueueError(
        '[463] New chats restricted: WhatsApp blocked starting new chats',
        translatorsFor('ko'),
      ),
    ).toBe(
      `${valueAt('LibErrors.worker.failures.463.title', 'ko')} — ${valueAt('LibErrors.worker.failures.463.details', 'ko')}`,
    )
  })

  it('keeps non-failure and unknown-code queue errors unchanged', () => {
    expect(localizeWorkerQueueError('Template "x" partially sent: boom')).toBe(
      'Template "x" partially sent: boom',
    )
    expect(localizeWorkerQueueError('[999] Custom failure')).toBe('[999] Custom failure')
    expect(localizeWorkerQueueError(null)).toBe('')
  })
})

describe('localizeSessionLastError', () => {
  it('localizes by lastDisconnectCode and falls back to the stored message', () => {
    expect(localizeSessionLastError(401, 'Logged out', translatorsFor('es'))).toBe(
      `${valueAt('LibErrors.worker.failures.401.title', 'es')} — ${valueAt('LibErrors.worker.failures.401.details', 'es')}`,
    )
    expect(localizeSessionLastError(999, 'Custom error')).toBe('Custom error')
    expect(localizeSessionLastError(null, null)).toBeNull()
  })
})
