/**
 * Server-side helpers shared by the admin session API routes.
 *
 * Session actions follow a durable two-step path: append the command to
 * `whatsapp_session_commands` (audit + fallback), then nudge the worker
 * over its authenticated internal RPC. If the worker is unreachable the
 * row stays `pending` and the worker's poller executes it on the next
 * tick; if the worker rejects it the row is marked `failed` and the
 * error is returned to the caller.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type {
  SessionCommandType,
  WorkerSessionSnapshot,
} from './worker-protocol'
import { normalizeProvider } from './provider'
import {
  WorkerClientError,
  WorkerUnavailableError,
  workerSessionCommand,
} from './worker-client'

export type EnqueueResult =
  | {
      kind: 'executed'
      commandId: string
      session: WorkerSessionSnapshot
    }
  | {
      kind: 'queued'
      commandId: string
    }
  | {
      kind: 'rejected'
      commandId: string
      code: string
      message: string
      httpStatus: number
    }

/** @deprecated Use `normalizeProvider` from `./provider`; kept as an alias for existing callers. */
export const normalizeConfigProvider = normalizeProvider

export async function loadAccountProvider(
  db: SupabaseClient,
  accountId: string
): Promise<{ provider: 'cloud_api' | 'baileys'; ownerUserId: string } | null> {
  const { data, error } = await db
    .from('whatsapp_config')
    .select('provider, user_id')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) return null
  return {
    provider: normalizeConfigProvider(data?.provider),
    ownerUserId: (data?.user_id as string | undefined) ?? '',
  }
}

export async function enqueueAndDispatchSessionCommand(
  db: SupabaseClient,
  args: {
    accountId: string
    type: SessionCommandType
    requestedBy: string
    dispatch?: typeof workerSessionCommand
  }
): Promise<EnqueueResult> {
  const dispatch = args.dispatch ?? workerSessionCommand
  const { data: command, error } = await db
    .from('whatsapp_session_commands')
    .insert({
      account_id: args.accountId,
      type: args.type,
      requested_by: args.requestedBy,
    })
    .select('id')
    .single()

  if (error || !command?.id) {
    throw new Error(
      `Failed to record session command: ${error?.message ?? 'no row returned'}`
    )
  }
  const commandId = command.id as string

  try {
    const session = await dispatch(args.type, args.accountId, commandId)
    return { kind: 'executed', commandId, session }
  } catch (err) {
    if (err instanceof WorkerUnavailableError) {
      return { kind: 'queued', commandId }
    }
    if (err instanceof WorkerClientError) {
      // The worker marks a claimed command failed itself; this covers a
      // rejection before the row was claimed.
      await db
        .from('whatsapp_session_commands')
        .update({
          status: 'failed',
          error: err.message,
          processed_at: new Date().toISOString(),
        })
        .eq('id', commandId)
        .in('status', ['pending', 'processing'])
      return {
        kind: 'rejected',
        commandId,
        code: err.code,
        message: err.message,
        httpStatus: err.httpStatus,
      }
    }
    throw err
  }
}
