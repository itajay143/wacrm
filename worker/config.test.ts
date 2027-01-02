import { describe, expect, it } from 'vitest'
import { loadWorkerConfig, WorkerConfigError } from './config'

const BASE: Record<string, string> = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  WHATSAPP_WORKER_SECRET: '0123456789abcdef0123456789abcdef',
  WHATSAPP_APP_URL: 'http://app:3000',
  ENCRYPTION_KEY: '0'.repeat(64),
}

function without(...keys: string[]): Record<string, string> {
  const copy = { ...BASE }
  for (const key of keys) delete copy[key]
  return copy
}

describe('loadWorkerConfig', () => {
  it('loads defaults for a dedicated worker', () => {
    const config = loadWorkerConfig({ ...BASE })
    expect(config).toMatchObject({
      supabaseUrl: 'https://project.supabase.co',
      supabaseServiceRoleKey: 'service-role-key',
      supabaseDbUrl: null,
      workerSecret: BASE.WHATSAPP_WORKER_SECRET,
      port: 3100,
      host: '127.0.0.1',
      appUrl: 'http://app:3000',
      authSchema: 'whatsapp_auth',
      embedded: false,
      sendRatePerSec: 1,
      sendBurst: 3,
      leaseSeconds: 90,
      commandPollIntervalMs: 2000,
      queuePollIntervalMs: 1000,
      eventMaxAttempts: 5,
      logLevel: 'info',
    })
    expect(config.workerId).toContain(':')
  })

  it('parses the in-memory message-cache size with bounds', () => {
    expect(loadWorkerConfig({ ...BASE }).messageCacheMemoryMax).toBe(500)
    expect(
      loadWorkerConfig({ ...BASE, WHATSAPP_MESSAGE_CACHE_MEMORY_MAX: '1200' })
        .messageCacheMemoryMax
    ).toBe(1200)
    expect(() =>
      loadWorkerConfig({ ...BASE, WHATSAPP_MESSAGE_CACHE_MEMORY_MAX: '10' })
    ).toThrow(WorkerConfigError)
  })

  it('accepts SUPABASE_URL as an alias for the Supabase project URL', () => {
    const config = loadWorkerConfig({
      ...without('NEXT_PUBLIC_SUPABASE_URL'),
      SUPABASE_URL: 'https://alias.supabase.co',
    })
    expect(config.supabaseUrl).toBe('https://alias.supabase.co')
  })

  it('requires the Supabase URL, service role key and a strong worker secret', () => {
    expect(() => loadWorkerConfig({ ...BASE, NEXT_PUBLIC_SUPABASE_URL: '' })).toThrow(WorkerConfigError)
    expect(() => loadWorkerConfig({ ...BASE, SUPABASE_SERVICE_ROLE_KEY: '' })).toThrow(WorkerConfigError)
    expect(() => loadWorkerConfig({ ...BASE, WHATSAPP_WORKER_SECRET: '' })).toThrow(WorkerConfigError)
    expect(() => loadWorkerConfig({ ...BASE, WHATSAPP_WORKER_SECRET: 'short' })).toThrow(
      /at least 16/
    )
  })

  it('requires an auth store backend: SUPABASE_DB_URL or an encryption key', () => {
    const noKey = without('ENCRYPTION_KEY')
    expect(() => loadWorkerConfig({ ...noKey })).toThrow(/SUPABASE_DB_URL/)
    const config = loadWorkerConfig({
      ...noKey,
      SUPABASE_DB_URL: 'postgresql://postgres:pw@db.example.co:5432/postgres',
    })
    expect(config.supabaseDbUrl).toBe('postgresql://postgres:pw@db.example.co:5432/postgres')
    expect(() =>
      loadWorkerConfig({ ...BASE, SUPABASE_DB_URL: 'mysql://nope' })
    ).toThrow(/postgres/)
  })

  it('requires WHATSAPP_APP_URL in dedicated mode but not embedded', () => {
    const noAppUrl = without('WHATSAPP_APP_URL')
    expect(() => loadWorkerConfig({ ...noAppUrl })).toThrow(/WHATSAPP_APP_URL/)
    const embedded = loadWorkerConfig(
      { ...noAppUrl, ENABLE_EMBEDDED_WHATSAPP_WORKER: 'true' },
      { embedded: true }
    )
    expect(embedded.embedded).toBe(true)
    expect(embedded.appUrl).toBeNull()
  })

  it('validates numeric settings and the auth schema identifier', () => {
    expect(() => loadWorkerConfig({ ...BASE, WHATSAPP_WORKER_PORT: '0' })).toThrow(WorkerConfigError)
    expect(() => loadWorkerConfig({ ...BASE, WHATSAPP_WORKER_PORT: 'abc' })).toThrow(WorkerConfigError)
    expect(() => loadWorkerConfig({ ...BASE, WHATSAPP_SEND_RATE_PER_SEC: '0' })).toThrow(
      WorkerConfigError
    )
    expect(() => loadWorkerConfig({ ...BASE, WHATSAPP_SEND_BURST: '0' })).toThrow(WorkerConfigError)
    expect(() => loadWorkerConfig({ ...BASE, WHATSAPP_AUTH_SCHEMA: 'bad-schema!' })).toThrow(
      /WHATSAPP_AUTH_SCHEMA/
    )
    const config = loadWorkerConfig({
      ...BASE,
      WHATSAPP_WORKER_PORT: '4567',
      WHATSAPP_WORKER_HOST: '0.0.0.0',
      WHATSAPP_AUTH_SCHEMA: 'wa_auth',
      WHATSAPP_SEND_RATE_PER_SEC: '0.5',
      WHATSAPP_SEND_BURST: '2',
      WHATSAPP_SESSION_LEASE_SECONDS: '120',
      WHATSAPP_WORKER_LOG_LEVEL: 'debug',
      WHATSAPP_WORKER_ID: 'worker-1',
      WHATSAPP_APP_URL: 'http://app:3000/',
    })
    expect(config).toMatchObject({
      port: 4567,
      host: '0.0.0.0',
      authSchema: 'wa_auth',
      sendRatePerSec: 0.5,
      sendBurst: 2,
      leaseSeconds: 120,
      heartbeatIntervalMs: 40_000,
      logLevel: 'debug',
      workerId: 'worker-1',
      appUrl: 'http://app:3000',
    })
  })
})
