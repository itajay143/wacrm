import { describe, expect, it } from 'vitest';
import {
  baileysHealthFromRow,
  isBaileysSessionFault,
  normalizeSessionStatus,
} from './whatsapp-health';

describe('normalizeSessionStatus', () => {
  it('keeps known statuses and defaults unknown values to disconnected', () => {
    expect(normalizeSessionStatus('connected')).toBe('connected');
    expect(normalizeSessionStatus('pairing')).toBe('pairing');
    expect(normalizeSessionStatus('something-else')).toBe('disconnected');
    expect(normalizeSessionStatus(null)).toBe('disconnected');
  });
});

describe('baileysHealthFromRow', () => {
  it('reports a missing session row as disconnected', () => {
    const health = baileysHealthFromRow(null);
    expect(health).toMatchObject({
      state: 'disconnected',
      displayPhoneNumber: null,
      quality: 'UNKNOWN',
      limit: null,
      provider: 'baileys',
    });
    expect(health.session?.status).toBe('disconnected');
  });

  it('reports a connected session with its phone number and diagnostics', () => {
    const health = baileysHealthFromRow({
      status: 'connected',
      phone_e164: '+15551230000',
      push_name: 'Acme Support',
      last_connected_at: '2027-01-01T10:00:00.000Z',
      last_disconnect_code: null,
      last_error: null,
      reconnect_attempts: 0,
    });
    expect(health).toEqual({
      state: 'connected',
      displayPhoneNumber: '+15551230000',
      quality: 'GREEN',
      limit: null,
      provider: 'baileys',
      session: {
        status: 'connected',
        phoneE164: '+15551230000',
        pushName: 'Acme Support',
        lastConnectedAt: '2027-01-01T10:00:00.000Z',
        lastDisconnectCode: null,
        lastError: null,
        reconnectAttempts: 0,
      },
    });
  });

  it('derives the display phone from me_jid when phone_e164 is missing', () => {
    const health = baileysHealthFromRow({
      status: 'connected',
      me_jid: '15551230000:2@s.whatsapp.net',
    });
    expect(health.displayPhoneNumber).toBe('+15551230000');
  });

  it('surfaces reconnecting / logged_out / banned as disconnected with status', () => {
    const reconnecting = baileysHealthFromRow({
      status: 'reconnecting',
      phone_e164: '+15551230000',
      reconnect_attempts: 3,
      last_disconnect_code: 515,
    });
    expect(reconnecting.state).toBe('disconnected');
    expect(reconnecting.displayPhoneNumber).toBeNull();
    expect(reconnecting.quality).toBe('UNKNOWN');
    expect(reconnecting.session).toMatchObject({
      status: 'reconnecting',
      reconnectAttempts: 3,
      lastDisconnectCode: 515,
    });

    const banned = baileysHealthFromRow({ status: 'banned' });
    expect(banned.state).toBe('disconnected');
    expect(banned.quality).toBe('RED');
  });
});

describe('isBaileysSessionFault', () => {
  it('flags terminal / attention states only', () => {
    expect(isBaileysSessionFault('logged_out')).toBe(true);
    expect(isBaileysSessionFault('banned')).toBe(true);
    expect(isBaileysSessionFault('conflict')).toBe(true);
    expect(isBaileysSessionFault('error')).toBe(true);
    expect(isBaileysSessionFault('connected')).toBe(false);
    expect(isBaileysSessionFault('pairing')).toBe(false);
    expect(isBaileysSessionFault('reconnecting')).toBe(false);
  });
});
