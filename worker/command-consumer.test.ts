import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkerError } from './errors'
import { SessionCommandConsumer, type SessionCommandRow } from './command-consumer'
import type { SessionManager } from './session-manager'
import {
  createFakeSupabase,
  makeSnapshot,
  testLogger,
  type Row,
  type RpcHandler,
} from './test-helpers'

function setup(
  opts: {
    rpc?: RpcHandler
    tables?: Record<string, Row[]>
    pollIntervalMs?: number
  } = {}
) {
  const db = createFakeSupabase({ tables: opts.tables, rpc: opts.rpc })
  const manager = {
    connect: vi.fn(async (accountId: string) =>
      makeSnapshot(accountId, 'pairing')
    ),
    disconnect: vi.fn(async (accountId: string) =>
      makeSnapshot(accountId, 'disconnected')
    ),
    logout: vi.fn(async (accountId: string) =>
      makeSnapshot(accountId, 'logged_out')
    ),
    restart: vi.fn(async (accountId: string) =>
      makeSnapshot(accountId, 'connecting')
    ),
    status: vi.fn(async (accountId: string) =>
      makeSnapshot(accountId, 'connected')
    ),
  }
  const { logger, lines } = testLogger('commands-test')
  const consumer = new SessionCommandConsumer({
    supabase: db.client,
    manager: manager as unknown as SessionManager,
    logger,
    pollIntervalMs: opts.pollIntervalMs ?? 2000,
  })
  return { consumer, db, manager, lines }
}

describe('SessionCommandConsumer.runCommand', () => {
  it('claims the command row, executes it and completes it', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_command') return { data: true }
        return { data: null }
      },
    })
    const snapshot = await ctx.consumer.runCommand('connect', 'acc-1', 'cmd-1')
    expect(snapshot.status).toBe('pairing')
    expect(ctx.manager.connect).toHaveBeenCalledWith('acc-1')
    expect(ctx.db.rpcCalls).toEqual([
      { name: 'claim_whatsapp_session_command', args: { p_id: 'cmd-1' } },
      {
        name: 'complete_whatsapp_session_command',
        args: { p_id: 'cmd-1', p_status: 'done', p_error: null },
      },
    ])
  })

  it('returns the current state without re-executing an already handled command', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_command') return { data: false }
        return { data: null }
      },
    })
    const snapshot = await ctx.consumer.runCommand('logout', 'acc-1', 'cmd-1')
    expect(snapshot.status).toBe('connected')
    expect(ctx.manager.logout).not.toHaveBeenCalled()
    expect(ctx.manager.status).toHaveBeenCalledWith('acc-1')
    expect(ctx.db.rpcCalls.map((c) => c.name)).toEqual([
      'claim_whatsapp_session_command',
    ])
  })

  it('marks the command failed and rethrows when execution fails', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_command') return { data: true }
        return { data: null }
      },
    })
    ctx.manager.connect.mockRejectedValueOnce(new Error('lease held elsewhere'))
    await expect(
      ctx.consumer.runCommand('connect', 'acc-1', 'cmd-1')
    ).rejects.toThrow('lease held elsewhere')
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'complete_whatsapp_session_command',
      args: { p_id: 'cmd-1', p_status: 'failed', p_error: 'lease held elsewhere' },
    })
  })

  it('leaves a command processing when execution fails with worker_unavailable during shutdown', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_command') return { data: true }
        return { data: null }
      },
    })
    ctx.manager.connect.mockRejectedValueOnce(
      new WorkerError('worker_unavailable', 'Worker is shutting down')
    )
    await expect(
      ctx.consumer.runCommand('connect', 'acc-1', 'cmd-1')
    ).rejects.toMatchObject({ code: 'worker_unavailable' })
    expect(ctx.db.rpcCalls.map((c) => c.name)).toEqual([
      'claim_whatsapp_session_command',
    ])
    expect(ctx.lines.join('\n')).toContain('left for lease reclaim')
  })

  it('executes without claiming when no command id is supplied', async () => {
    const ctx = setup()
    const snapshot = await ctx.consumer.runCommand('restart', 'acc-1', null)
    expect(snapshot.status).toBe('connecting')
    expect(ctx.manager.restart).toHaveBeenCalledWith('acc-1')
    expect(ctx.db.rpcCalls).toHaveLength(0)
  })

  it('throws when the claim RPC errors', async () => {
    const ctx = setup({
      rpc: () => ({ error: { message: 'db down' } }),
    })
    await expect(
      ctx.consumer.runCommand('connect', 'acc-1', 'cmd-1')
    ).rejects.toMatchObject({ code: 'internal' })
    expect(ctx.manager.connect).not.toHaveBeenCalled()
  })
})

describe('SessionCommandConsumer.pollOnce', () => {
  it('leaves commands claimed right before shutdown for lease reclaim', async () => {
    const rows: SessionCommandRow[] = [
      { id: 'cmd-1', account_id: 'acc-1', type: 'connect', status: 'claimed' },
      { id: 'cmd-2', account_id: 'acc-2', type: 'disconnect', status: 'claimed' },
    ]
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_commands') return { data: rows }
        return { data: null }
      },
    })
    ctx.manager.connect.mockRejectedValueOnce(
      new WorkerError('worker_unavailable', 'Worker is shutting down')
    )
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(1)
    expect(
      ctx.db.rpcCalls
        .filter((c) => c.name === 'complete_whatsapp_session_command')
        .map((c) => c.args)
    ).toEqual([{ p_id: 'cmd-2', p_status: 'done', p_error: null }])
  })

  it('executes claimed commands, marks failures and unknown types', async () => {
    const rows: SessionCommandRow[] = [
      { id: 'cmd-1', account_id: 'acc-1', type: 'connect', status: 'claimed' },
      { id: 'cmd-2', account_id: 'acc-2', type: 'bogus', status: 'claimed' },
      { id: 'cmd-3', account_id: 'acc-3', type: 'disconnect', status: 'claimed' },
      { id: 'cmd-4', account_id: 'acc-4', type: 'logout', status: 'claimed' },
    ]
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_commands') return { data: rows }
        return { data: null }
      },
    })
    ctx.manager.disconnect.mockRejectedValueOnce(new Error('not configured'))
    const processed = await ctx.consumer.pollOnce()
    expect(processed).toBe(2)
    expect(ctx.db.rpcCalls).toContainEqual({
      name: 'claim_whatsapp_session_commands',
      args: { p_limit: 10 },
    })
    expect(ctx.manager.connect).toHaveBeenCalledWith('acc-1')
    expect(ctx.manager.disconnect).toHaveBeenCalledWith('acc-3')
    expect(ctx.manager.logout).toHaveBeenCalledWith('acc-4')
    const completions = ctx.db.rpcCalls
      .filter((c) => c.name === 'complete_whatsapp_session_command')
      .map((c) => c.args)
      .sort((a, b) => String(a.p_id).localeCompare(String(b.p_id)))
    expect(completions).toEqual([
      { p_id: 'cmd-1', p_status: 'done', p_error: null },
      { p_id: 'cmd-2', p_status: 'failed', p_error: 'Unknown command type: bogus' },
      { p_id: 'cmd-3', p_status: 'failed', p_error: 'not configured' },
      { p_id: 'cmd-4', p_status: 'done', p_error: null },
    ])
  })

  it('returns 0 and warns when the claim RPC errors', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_commands') {
          return { error: { message: 'rpc unavailable' } }
        }
        return { data: null }
      },
    })
    expect(await ctx.consumer.pollOnce()).toBe(0)
    expect(ctx.lines.join('\n')).toContain('claiming session commands failed')
  })

  it('returns 0 when there are no pending commands', async () => {
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_commands') return { data: [] }
        return { data: null }
      },
    })
    expect(await ctx.consumer.pollOnce()).toBe(0)
  })
})

describe('SessionCommandConsumer concurrency', () => {
  it('runs claimed commands for different accounts concurrently', async () => {
    const rows: SessionCommandRow[] = [
      { id: 'cmd-slow', account_id: 'acc-slow', type: 'logout', status: 'claimed' },
      { id: 'cmd-fast', account_id: 'acc-fast', type: 'connect', status: 'claimed' },
    ]
    const ctx = setup({
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_commands') return { data: rows }
        return { data: null }
      },
    })
    let releaseSlow!: () => void
    ctx.manager.logout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSlow = () =>
            resolve(makeSnapshot('acc-slow', 'logged_out'))
        })
    )
    const poll = ctx.consumer.pollOnce()
    await Promise.resolve()
    await Promise.resolve()
    expect(ctx.manager.connect).toHaveBeenCalledWith('acc-fast')
    releaseSlow()
    await expect(poll).resolves.toBe(2)
  })
})

describe('SessionCommandConsumer scheduling', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('polls on an interval until stopped', async () => {
    vi.useFakeTimers()
    const ctx = setup({
      pollIntervalMs: 1000,
      rpc: (name) => {
        if (name === 'claim_whatsapp_session_commands') return { data: [] }
        return { data: null }
      },
    })
    ctx.consumer.start()
    ctx.consumer.start()
    await vi.advanceTimersByTimeAsync(1000)
    const claims = () =>
      ctx.db.rpcCalls.filter((c) => c.name === 'claim_whatsapp_session_commands')
        .length
    expect(claims()).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(claims()).toBe(3)
    ctx.consumer.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(claims()).toBe(3)
  })
})
