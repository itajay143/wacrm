/**
 * App-side WhatsApp Web session helpers and safe row mapping.
 *
 * The worker's live snapshot (including the short-lived QR while pairing)
 * comes from the authenticated internal status RPC. When the worker is
 * unreachable the status route falls back to the safe columns of
 * `whatsapp_sessions` — which never include QR or auth material.
 */

import type {
  SessionStatus,
  WorkerSessionSnapshot,
} from './worker-protocol'
import { isSessionStatus } from './worker-protocol'

export const WHATSAPP_SESSION_COLUMNS =
  'account_id, provider, status, me_jid, me_lid, phone_e164, push_name, last_connected_at, last_disconnect_code, last_error, reconnect_attempts, lock_owner, updated_at'

export interface WhatsAppSessionRow {
  account_id: string
  provider?: string | null
  status?: string | null
  me_jid?: string | null
  me_lid?: string | null
  phone_e164?: string | null
  push_name?: string | null
  last_connected_at?: string | null
  last_disconnect_code?: number | null
  last_error?: string | null
  reconnect_attempts?: number | null
  lock_owner?: string | null
  updated_at?: string | null
}

export function emptySessionSnapshot(
  accountId: string,
  nowMs: number = Date.now()
): WorkerSessionSnapshot {
  return {
    accountId,
    provider: 'baileys',
    status: 'disconnected',
    qr: null,
    meJid: null,
    meLid: null,
    phoneE164: null,
    pushName: null,
    lastConnectedAt: null,
    lastDisconnectCode: null,
    lastError: null,
    reconnectAttempts: 0,
    workerId: null,
    updatedAt: new Date(nowMs).toISOString(),
  }
}

export function sessionSnapshotFromRow(
  accountId: string,
  row: WhatsAppSessionRow | null | undefined
): WorkerSessionSnapshot | null {
  if (!row) return null
  const status: SessionStatus = isSessionStatus(row.status)
    ? row.status
    : 'disconnected'
  return {
    accountId: row.account_id || accountId,
    provider: 'baileys',
    status,
    qr: null,
    meJid: row.me_jid ?? null,
    meLid: row.me_lid ?? null,
    phoneE164: row.phone_e164 ?? null,
    pushName: row.push_name ?? null,
    lastConnectedAt: row.last_connected_at ?? null,
    lastDisconnectCode: row.last_disconnect_code ?? null,
    lastError: row.last_error ?? null,
    reconnectAttempts: row.reconnect_attempts ?? 0,
    workerId: row.lock_owner ?? null,
    updatedAt: row.updated_at ?? new Date().toISOString(),
  }
}

export function sessionStatusLabelKey(status: SessionStatus): string {
  switch (status) {
    case 'connected':
      return 'statusConnected'
    case 'pairing':
      return 'statusPairing'
    case 'connecting':
      return 'statusConnecting'
    case 'reconnecting':
      return 'statusReconnecting'
    case 'logged_out':
      return 'statusLoggedOut'
    case 'banned':
      return 'statusBanned'
    case 'conflict':
      return 'statusConflict'
    case 'error':
      return 'statusError'
    default:
      return 'statusDisconnected'
  }
}
