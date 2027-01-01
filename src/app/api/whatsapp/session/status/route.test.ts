import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ForbiddenError, UnauthorizedError } from '@/lib/auth/account'
import type { WorkerSessionSnapshot } from '@/lib/whatsapp/worker-protocol'

const requireRoleMock = vi.hoisted(() => vi.fn())
const configRow = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))
const sessionRow = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))
const adminDb = vi.hoisted(() => ({
  from(table: string) {
    const b = {
      select: () => b,
      eq: () => b,
      maybeSingle: async () => ({
        data: table === 'whatsapp_config' ? configRow.current : sessionRow.current,
        error: null,
      }),
    }
    return b
  },
}))
const workerClient = vi.hoisted(() => ({
  isWorkerConfigured: vi.fn(() => true),
  workerSessionStatus: vi.fn(),
}))

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/account')>()
  return { ...actual, requireRole: requireRoleMock }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => adminDb,
}))

vi.mock('@/lib/whatsapp/worker-client', () => workerClient)

import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { GET } from './route'

const WORKER_SNAPSHOT: WorkerSessionSnapshot = {
  accountId: 'acct-1',
  provider: 'baileys',
  status: 'pairing',
  qr: { value: '2@live-qr', expiresAt: '2027-01-01T00:01:00.000Z' },
  meJid: null,
  meLid: null,
  phoneE164: null,
  pushName: null,
  lastConnectedAt: null,
  lastDisconnectCode: null,
  lastError: null,
  reconnectAttempts: 0,
  workerId: 'worker-a',
  updatedAt: '2027-01-01T00:00:00.000Z',
}

beforeEach(() => {
  __resetRateLimitForTests()
  requireRoleMock.mockReset()
  requireRoleMock.mockResolvedValue({
    accountId: 'acct-1',
    userId: 'user-1',
    role: 'admin',
  })
  configRow.current = { provider: 'baileys', user_id: 'user-1' }
  sessionRow.current = null
  workerClient.isWorkerConfigured.mockReset()
  workerClient.isWorkerConfigured.mockReturnValue(true)
  workerClient.workerSessionStatus.mockReset()
})

describe('GET /api/whatsapp/session/status', () => {
  it('refuses non-admin roles', async () => {
    requireRoleMock.mockRejectedValue(new ForbiddenError('Admin role required'))
    const res = await GET()
    expect(res.status).toBe(403)
    expect(workerClient.workerSessionStatus).not.toHaveBeenCalled()
  })

  it('answers 401 without a session', async () => {
    requireRoleMock.mockRejectedValue(new UnauthorizedError('Not signed in'))
    const res = await GET()
    expect(res.status).toBe(401)
  })

  it('returns no session for cloud_api accounts without calling the worker', async () => {
    configRow.current = { provider: 'cloud_api', user_id: 'user-1' }
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      provider: 'cloud_api',
      session: null,
      worker: { configured: true, reachable: false, error: null },
      reason: 'cloud_api_removed',
    })
    expect(body.message).toMatch(/Cloud API/i)
    expect(workerClient.workerSessionStatus).not.toHaveBeenCalled()
  })

  it('defaults to baileys when no config exists', async () => {
    configRow.current = null
    workerClient.workerSessionStatus.mockResolvedValue(WORKER_SNAPSHOT)
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      provider: 'baileys',
      session: WORKER_SNAPSHOT,
    })
    expect(workerClient.workerSessionStatus).toHaveBeenCalledWith('acct-1')
  })

  it('returns the live worker snapshot while pairing', async () => {
    workerClient.workerSessionStatus.mockResolvedValue(WORKER_SNAPSHOT)
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      provider: 'baileys',
      session: WORKER_SNAPSHOT,
      worker: { configured: true, reachable: true, error: null },
    })
    expect(workerClient.workerSessionStatus).toHaveBeenCalledWith('acct-1')
    expect(JSON.stringify(body)).not.toContain('creds')
  })

  it('falls back to the safe session row when the worker is unreachable', async () => {
    workerClient.workerSessionStatus.mockRejectedValue(
      new Error('WhatsApp worker is not reachable (connect ECONNREFUSED)')
    )
    sessionRow.current = {
      account_id: 'acct-1',
      status: 'connected',
      me_jid: '15551230000:12@s.whatsapp.net',
      me_lid: '998877665544@lid',
      phone_e164: '+15551230000',
      push_name: 'Shop',
      last_connected_at: '2027-01-01T00:00:00.000Z',
      last_disconnect_code: null,
      last_error: null,
      reconnect_attempts: 0,
      lock_owner: 'worker-a',
      updated_at: '2027-01-01T00:01:00.000Z',
    }
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      provider: 'baileys',
      session: {
        accountId: 'acct-1',
        provider: 'baileys',
        status: 'connected',
        qr: null,
        meJid: '15551230000:12@s.whatsapp.net',
        meLid: '998877665544@lid',
        phoneE164: '+15551230000',
        pushName: 'Shop',
        lastConnectedAt: '2027-01-01T00:00:00.000Z',
        lastDisconnectCode: null,
        lastError: null,
        reconnectAttempts: 0,
        workerId: 'worker-a',
        updatedAt: '2027-01-01T00:01:00.000Z',
      },
      worker: {
        configured: true,
        reachable: false,
        error: 'WhatsApp worker is not reachable (connect ECONNREFUSED)',
      },
    })
  })

  it('returns an empty disconnected snapshot when neither worker nor row exist', async () => {
    workerClient.workerSessionStatus.mockRejectedValue(new Error('down'))
    sessionRow.current = null
    const res = await GET()
    const body = await res.json()
    expect(body.session).toMatchObject({
      accountId: 'acct-1',
      provider: 'baileys',
      status: 'disconnected',
      qr: null,
      meJid: null,
      phoneE164: null,
    })
    expect(body.worker).toEqual({
      configured: true,
      reachable: false,
      error: 'down',
    })
  })

  it('reports the worker as unconfigured without calling it', async () => {
    workerClient.isWorkerConfigured.mockReturnValue(false)
    sessionRow.current = { account_id: 'acct-1', status: 'logged_out' }
    const res = await GET()
    const body = await res.json()
    expect(workerClient.workerSessionStatus).not.toHaveBeenCalled()
    expect(body.session).toMatchObject({ status: 'logged_out', qr: null })
    expect(body.worker).toEqual({
      configured: false,
      reachable: false,
      error: 'WhatsApp worker is not configured',
    })
  })
})
