import { describe, expect, it } from 'vitest'

import { SESSION_STATUSES } from './worker-protocol'
import {
  WHATSAPP_SESSION_COLUMNS,
  emptySessionSnapshot,
  sessionSnapshotFromRow,
  sessionStatusLabelKey,
} from './session'

describe('WHATSAPP_SESSION_COLUMNS', () => {
  it('selects only safe session columns and never QR or auth material', () => {
    const columns = WHATSAPP_SESSION_COLUMNS.split(',').map((c) => c.trim())
    expect(columns).toContain('account_id')
    expect(columns).toContain('status')
    expect(columns).toContain('me_jid')
    expect(columns).toContain('last_error')
    for (const forbidden of ['qr', 'qr_code', 'creds', 'keys', 'auth_state', 'session_data']) {
      expect(columns).not.toContain(forbidden)
    }
  })
})

describe('emptySessionSnapshot', () => {
  it('returns a disconnected snapshot with no QR', () => {
    expect(emptySessionSnapshot('acc-1', 1_700_000_000_000)).toEqual({
      accountId: 'acc-1',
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
      updatedAt: '2023-11-14T22:13:20.000Z',
    })
  })
})

describe('sessionSnapshotFromRow', () => {
  it('returns null for a missing row', () => {
    expect(sessionSnapshotFromRow('acc-1', null)).toBeNull()
    expect(sessionSnapshotFromRow('acc-1', undefined)).toBeNull()
  })

  it('maps stored columns into a safe snapshot without QR', () => {
    const snapshot = sessionSnapshotFromRow('acc-1', {
      account_id: 'acc-1',
      provider: 'baileys',
      status: 'connected',
      me_jid: '15551230000:12@s.whatsapp.net',
      me_lid: '998877665544@lid',
      phone_e164: '+15551230000',
      push_name: 'Shop',
      last_connected_at: '2027-01-01T00:00:00.000Z',
      last_disconnect_code: 515,
      last_error: null,
      reconnect_attempts: 1,
      lock_owner: 'worker-a',
      updated_at: '2027-01-01T00:01:00.000Z',
    })
    expect(snapshot).toEqual({
      accountId: 'acc-1',
      provider: 'baileys',
      status: 'connected',
      qr: null,
      meJid: '15551230000:12@s.whatsapp.net',
      meLid: '998877665544@lid',
      phoneE164: '+15551230000',
      pushName: 'Shop',
      lastConnectedAt: '2027-01-01T00:00:00.000Z',
      lastDisconnectCode: 515,
      lastError: null,
      reconnectAttempts: 1,
      workerId: 'worker-a',
      updatedAt: '2027-01-01T00:01:00.000Z',
    })
  })

  it('coerces unknown statuses to disconnected and fills defaults', () => {
    const snapshot = sessionSnapshotFromRow('acc-1', {
      account_id: '',
      status: 'mystery',
    })
    expect(snapshot).toMatchObject({
      accountId: 'acc-1',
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
    })
    expect(typeof snapshot?.updatedAt).toBe('string')
  })
})

describe('sessionStatusLabelKey', () => {
  it('maps every protocol status to an i18n key', () => {
    const keys = SESSION_STATUSES.map((status) => sessionStatusLabelKey(status))
    expect(new Set(keys).size).toBe(SESSION_STATUSES.length)
    expect(sessionStatusLabelKey('connected')).toBe('statusConnected')
    expect(sessionStatusLabelKey('pairing')).toBe('statusPairing')
    expect(sessionStatusLabelKey('connecting')).toBe('statusConnecting')
    expect(sessionStatusLabelKey('reconnecting')).toBe('statusReconnecting')
    expect(sessionStatusLabelKey('logged_out')).toBe('statusLoggedOut')
    expect(sessionStatusLabelKey('banned')).toBe('statusBanned')
    expect(sessionStatusLabelKey('conflict')).toBe('statusConflict')
    expect(sessionStatusLabelKey('error')).toBe('statusError')
    expect(sessionStatusLabelKey('disconnected')).toBe('statusDisconnected')
  })
})
