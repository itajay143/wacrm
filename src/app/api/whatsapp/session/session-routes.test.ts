import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ForbiddenError, UnauthorizedError } from '@/lib/auth/account'
import type { WorkerSessionSnapshot } from '@/lib/whatsapp/worker-protocol'

const requireRoleMock = vi.hoisted(() => vi.fn())
const loadAccountProviderMock = vi.hoisted(() => vi.fn())
const enqueueMock = vi.hoisted(() => vi.fn())
const upsertMock = vi.hoisted(() => vi.fn())
const adminDb = vi.hoisted(() => ({
  marker: 'admin-db',
  from: vi.fn(() => ({ upsert: upsertMock })),
}))

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/account')>()
  return { ...actual, requireRole: requireRoleMock }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => adminDb,
}))

vi.mock('@/lib/whatsapp/session-commands', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/whatsapp/session-commands')>()
  return {
    ...actual,
    loadAccountProvider: loadAccountProviderMock,
    enqueueAndDispatchSessionCommand: enqueueMock,
  }
})

import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { POST as connect } from './connect/route'
import { POST as disconnect } from './disconnect/route'
import { POST as logout } from './logout/route'
import { POST as restart } from './restart/route'

const SNAPSHOT: WorkerSessionSnapshot = {
  accountId: 'acct-1',
  provider: 'baileys',
  status: 'pairing',
  qr: { value: '2@qr', expiresAt: '2027-01-01T00:01:00.000Z' },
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
  loadAccountProviderMock.mockReset()
  loadAccountProviderMock.mockResolvedValue({
    provider: 'baileys',
    ownerUserId: 'user-1',
  })
  upsertMock.mockReset()
  upsertMock.mockResolvedValue({ error: null })
  enqueueMock.mockReset()
  enqueueMock.mockResolvedValue({
    kind: 'executed',
    commandId: 'cmd-1',
    session: SNAPSHOT,
  })
})

describe('WhatsApp session action routes', () => {
  it.each([
    ['connect', connect],
    ['disconnect', disconnect],
    ['logout', logout],
    ['restart', restart],
  ] as const)('%s dispatches its command type and returns the session', async (type, route) => {
    const res = await route()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      success: true,
      command_id: 'cmd-1',
      session: SNAPSHOT,
    })
    expect(enqueueMock).toHaveBeenCalledWith(adminDb, {
      accountId: 'acct-1',
      type,
      requestedBy: 'user-1',
    })
    expect(loadAccountProviderMock).toHaveBeenCalledWith(adminDb, 'acct-1')
  })

  it('refuses non-admin roles before touching the account config', async () => {
    requireRoleMock.mockRejectedValue(new ForbiddenError('Admin role required'))
    const res = await connect()
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Admin role required' })
    expect(loadAccountProviderMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('answers 401 without a session', async () => {
    requireRoleMock.mockRejectedValue(new UnauthorizedError('Not signed in'))
    const res = await connect()
    expect(res.status).toBe(401)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('rejects accounts that are not on the baileys provider', async () => {
    loadAccountProviderMock.mockResolvedValue({
      provider: 'cloud_api',
      ownerUserId: 'user-1',
    })
    const res = await connect()
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBeTruthy()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns 500 when the config lookup fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    loadAccountProviderMock.mockResolvedValue(null)
    const res = await disconnect()
    expect(res.status).toBe(500)
    expect(enqueueMock).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('provisions a config row for a fresh account before enqueueing the command', async () => {
    loadAccountProviderMock.mockResolvedValue({
      provider: 'baileys',
      ownerUserId: '',
    })
    const res = await connect()
    expect(res.status).toBe(200)
    expect(upsertMock).toHaveBeenCalledWith(
      {
        account_id: 'acct-1',
        user_id: 'user-1',
        provider: 'baileys',
        status: 'disconnected',
      },
      { onConflict: 'account_id', ignoreDuplicates: true },
    )
    expect(enqueueMock).toHaveBeenCalledWith(adminDb, {
      accountId: 'acct-1',
      type: 'connect',
      requestedBy: 'user-1',
    })
  })

  it('returns 500 when provisioning the config row fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    loadAccountProviderMock.mockResolvedValue({
      provider: 'baileys',
      ownerUserId: '',
    })
    upsertMock.mockResolvedValue({ error: { message: 'db down' } })
    const res = await connect()
    expect(res.status).toBe(500)
    expect(enqueueMock).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('returns 202 queued when the worker is unreachable', async () => {
    enqueueMock.mockResolvedValue({ kind: 'queued', commandId: 'cmd-2' })
    const res = await logout()
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({
      success: true,
      queued: true,
      command_id: 'cmd-2',
    })
  })

  it('passes through a worker rejection with its status and localized code', async () => {
    enqueueMock.mockResolvedValue({
      kind: 'rejected',
      commandId: 'cmd-3',
      code: 'locked',
      message: 'Another worker instance holds this session lease',
      httpStatus: 409,
    })
    const res = await restart()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'The WhatsApp session is busy. Try again in a moment.',
      code: 'locked',
    })
  })

  it('keeps the worker message for a rejection code outside the catalogue', async () => {
    enqueueMock.mockResolvedValue({
      kind: 'rejected',
      commandId: 'cmd-4',
      code: 'custom_failure',
      message: 'Worker said no',
      httpStatus: 418,
    })
    const res = await restart()
    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({
      error: 'Worker said no',
      code: 'custom_failure',
    })
  })

  it('answers 500 on unexpected errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    enqueueMock.mockRejectedValue(new Error('database offline'))
    const res = await connect()
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBeTruthy()
    spy.mockRestore()
  })

  it('rate limits repeated session actions', async () => {
    enqueueMock.mockResolvedValue({ kind: 'queued', commandId: 'cmd-q' })
    for (let i = 0; i < 30; i++) {
      const res = await connect()
      expect(res.status).toBe(202)
    }
    const limited = await connect()
    expect(limited.status).toBe(429)
    expect(enqueueMock).toHaveBeenCalledTimes(30)
  })
})
