/**
 * Durable session command consumer.
 *
 * The app appends connect/disconnect/logout/restart commands to
 * `whatsapp_session_commands` (migration 078) and nudges the worker over
 * the internal RPC. If the RPC never arrives (worker restarting), this
 * poller claims pending rows with `claim_whatsapp_session_commands` and
 * executes them. Both paths claim a row atomically first, so a command
 * runs at most once.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type {
  SessionCommandType,
  WorkerSessionSnapshot,
} from '../src/lib/whatsapp/worker-protocol'
import { isSessionCommandType } from '../src/lib/whatsapp/worker-protocol'
import { WorkerError } from './errors'
import type { WorkerLogger } from './logger'
import type { SessionManager } from './session-manager'

export interface SessionCommandRow {
  id: string
  account_id: string
  type: string
  status: string
  payload?: Record<string, unknown> | null
}

export interface SessionCommandConsumerDeps {
  supabase: SupabaseClient
  manager: SessionManager
  logger: WorkerLogger
  pollIntervalMs: number
  batchSize?: number
}

export class SessionCommandConsumer {
  private readonly supabase: SupabaseClient
  private readonly manager: SessionManager
  private readonly logger: WorkerLogger
  private readonly pollIntervalMs: number
  private readonly batchSize: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private polling = false

  constructor(deps: SessionCommandConsumerDeps) {
    this.supabase = deps.supabase
    this.manager = deps.manager
    this.logger = deps.logger
    this.pollIntervalMs = deps.pollIntervalMs
    this.batchSize = deps.batchSize ?? 10
  }

  async claimById(id: string): Promise<boolean> {
    const { data, error } = await this.supabase.rpc('claim_whatsapp_session_command', {
      p_id: id,
    })
    if (error) {
      throw new WorkerError('internal', `Failed to claim session command: ${error.message}`)
    }
    return data === true
  }

  async complete(
    id: string,
    status: 'done' | 'failed',
    error: string | null = null
  ): Promise<void> {
    const { error: rpcError } = await this.supabase.rpc(
      'complete_whatsapp_session_command',
      { p_id: id, p_status: status, p_error: error }
    )
    if (rpcError) {
      this.logger.warn('completing session command failed', {
        commandId: id,
        error: rpcError.message,
      })
    }
  }

  private async execute(type: SessionCommandType, accountId: string): Promise<WorkerSessionSnapshot> {
    switch (type) {
      case 'connect':
        return this.manager.connect(accountId)
      case 'disconnect':
        return this.manager.disconnect(accountId)
      case 'logout':
        return this.manager.logout(accountId)
      case 'restart':
        return this.manager.restart(accountId)
    }
  }

  /**
   * Execute a command, claiming its audit row first when an id is given.
   * If the row was already claimed/processed, returns the current session
   * snapshot instead of executing twice.
   */
  async runCommand(
    type: SessionCommandType,
    accountId: string,
    commandId?: string | null
  ): Promise<WorkerSessionSnapshot> {
    if (commandId) {
      const claimed = await this.claimById(commandId)
      if (!claimed) {
        this.logger.info('session command already handled; returning current state', {
          commandId,
          type,
          accountId,
        })
        return this.manager.status(accountId)
      }
    }
    try {
      const snapshot = await this.execute(type, accountId)
      if (commandId) await this.complete(commandId, 'done')
      return snapshot
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Session command failed'
      // Shutdown raced this command: leave the row processing so its
      // lease expires and the restarted worker reclaims it instead of
      // terminally failing a command that never ran.
      if (err instanceof WorkerError && err.code === 'worker_unavailable') {
        if (commandId) {
          this.logger.info('session command left for lease reclaim during shutdown', {
            commandId,
            type,
            accountId,
          })
        }
      } else if (commandId) {
        await this.complete(commandId, 'failed', message)
      }
      throw err
    }
  }

  async pollOnce(): Promise<number> {
    const { data, error } = await this.supabase.rpc(
      'claim_whatsapp_session_commands',
      { p_limit: this.batchSize }
    )
    if (error) {
      this.logger.warn('claiming session commands failed', { error: error.message })
      return 0
    }
    const rows = (data ?? []) as SessionCommandRow[]
    // Execute claimed commands concurrently: SessionManager serializes
    // per account, while one account's slow logout/restart must not block
    // another account's connect/disconnect.
    const outcomes = await Promise.all(
      rows.map(async (row): Promise<number> => {
        if (!isSessionCommandType(row.type)) {
          await this.complete(row.id, 'failed', `Unknown command type: ${row.type}`)
          return 0
        }
        try {
          await this.execute(row.type, row.account_id)
          await this.complete(row.id, 'done')
          this.logger.info('session command executed', {
            commandId: row.id,
            type: row.type,
            accountId: row.account_id,
          })
          return 1
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Session command failed'
          if (err instanceof WorkerError && err.code === 'worker_unavailable') {
            // Shutdown raced this command: leave the row processing so
            // its lease expires and the next worker reclaims it.
            this.logger.info('session command left for lease reclaim during shutdown', {
              commandId: row.id,
              type: row.type,
              accountId: row.account_id,
            })
            return 0
          }
          await this.complete(row.id, 'failed', message)
          this.logger.warn('session command failed', {
            commandId: row.id,
            type: row.type,
            accountId: row.account_id,
            error: message,
          })
          return 0
        }
      })
    )
    return outcomes.reduce((sum, value) => sum + value, 0)
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.schedule()
  }

  private schedule(): void {
    if (!this.running) return
    this.timer = setTimeout(() => {
      void this.tick()
    }, this.pollIntervalMs)
    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref()
    }
  }

  private async tick(): Promise<void> {
    if (this.polling) {
      this.schedule()
      return
    }
    this.polling = true
    try {
      await this.pollOnce()
    } catch (err) {
      this.logger.warn('session command poll failed', { error: err })
    } finally {
      this.polling = false
      this.schedule()
    }
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
