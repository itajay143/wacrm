import { describe, expect, it } from 'vitest'
import { createBaileysLogger, createLogger, redactValue } from './logger'

function collect() {
  const lines: string[] = []
  const sink = (line: string) => lines.push(line)
  return { lines, sink }
}

describe('worker logger redaction', () => {
  it('never emits a QR value, secret, token, key or creds field', () => {
    const { lines, sink } = collect()
    const logger = createLogger('test', { sink, level: 'debug' })
    logger.info('pairing', {
      qr: '2@SUPER_SECRET_QR_VALUE,abc',
      qrValue: 'ANOTHER_QR',
      workerSecret: 'worker-secret-value',
      authorization: 'Bearer abc.def.ghi',
      access_token: 'token-123',
      creds: { noiseKey: 'private' },
      authState: { keys: ['k'] },
      nested: { password: 'hunter2', safe: 'visible' },
    })
    const output = lines.join('\n')
    expect(output).not.toContain('SUPER_SECRET_QR_VALUE')
    expect(output).not.toContain('ANOTHER_QR')
    expect(output).not.toContain('worker-secret-value')
    expect(output).not.toContain('abc.def.ghi')
    expect(output).not.toContain('token-123')
    expect(output).not.toContain('hunter2')
    expect(output).not.toContain('noiseKey')
    expect(output).toContain('[redacted]')
    expect(output).toContain('visible')
  })

  it('keeps the non-secret authStore backend label visible', () => {
    const { lines, sink } = collect()
    const logger = createLogger('test', { sink, level: 'info' })
    logger.info('worker started', {
      authStore: 'postgres',
      authState: { keys: ['secret'] },
    })
    const record = JSON.parse(lines[0])
    expect(record.authStore).toBe('postgres')
    expect(record.authState).toBe('[redacted]')
  })

  it('scrubs Bearer tokens embedded in strings', () => {
    const { lines, sink } = collect()
    const logger = createLogger('test', { sink, level: 'info' })
    logger.warn('upstream said Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig failed')
    expect(lines[0]).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(lines[0]).toContain('Bearer [redacted]')
  })

  it('respects the configured level', () => {
    const { lines, sink } = collect()
    const logger = createLogger('test', { sink, level: 'warn' })
    logger.debug('d')
    logger.info('i')
    logger.warn('w')
    logger.error('e')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0])).toMatchObject({ level: 'warn', scope: 'test', msg: 'w' })
    expect(JSON.parse(lines[1])).toMatchObject({ level: 'error', msg: 'e' })
  })

  it('child loggers keep scope and sink', () => {
    const { lines, sink } = collect()
    const root = createLogger('worker', { sink, level: 'info' })
    root.child('session').info('connected')
    expect(JSON.parse(lines[0])).toMatchObject({ scope: 'session', msg: 'connected' })
  })

  it('redactValue handles errors and arrays', () => {
    const redacted = redactValue({
      error: new Error('boom Bearer secret-token'),
      list: ['ok', { token: 'nope' }],
    }) as Record<string, unknown>
    expect(JSON.stringify(redacted)).not.toContain('secret-token')
    expect(JSON.stringify(redacted)).not.toContain('nope')
  })

  it('baileys adapter routes through the redacting logger and mirrors the worker level', () => {
    const { lines, sink } = collect()
    const debugLogger = createLogger('worker', { sink, level: 'debug' })
    expect(createBaileysLogger(debugLogger).level).toBe('debug')
    const warnLogger = createLogger('worker', { sink, level: 'warn' })
    const baileys = createBaileysLogger(warnLogger)
    expect(baileys.level).toBe('warn')
    baileys.warn({ qr: 'QR_SECRET', class: 'socket' }, 'warning')
    expect(lines.join('\n')).not.toContain('QR_SECRET')
    expect(lines.join('\n')).toContain('[redacted]')
  })
})
