import { describe, expect, it } from 'vitest';
import { resolveWhatsAppTileState } from './whatsapp-tile';

describe('resolveWhatsAppTileState', () => {
  it('reports not set up when there is no config row', () => {
    expect(
      resolveWhatsAppTileState({ configRowExists: false, provider: 'baileys' }),
    ).toBe('notSetup');
  });

  it('keeps Cloud API behaviour (phone_number_id + connected)', () => {
    expect(
      resolveWhatsAppTileState({
        configRowExists: true,
        provider: 'cloud_api',
        phoneNumberId: null,
        configConnected: true,
      }),
    ).toBe('notSetup');
    expect(
      resolveWhatsAppTileState({
        configRowExists: true,
        provider: 'cloud_api',
        phoneNumberId: 'pn-1',
        configConnected: true,
      }),
    ).toBe('connected');
    expect(
      resolveWhatsAppTileState({
        configRowExists: true,
        provider: null,
        phoneNumberId: 'pn-1',
        configConnected: false,
      }),
    ).toBe('needsReconnecting');
  });

  it('treats a Baileys config row as configured without a phone_number_id', () => {
    expect(
      resolveWhatsAppTileState({
        configRowExists: true,
        provider: 'baileys',
        phoneNumberId: null,
        configConnected: true,
        sessionStatus: 'connected',
      }),
    ).toBe('connected');
  });

  it('distinguishes an unpaired Baileys session from a fault needing reconnection', () => {
    for (const status of ['disconnected', 'pairing', 'connecting', null]) {
      expect(
        resolveWhatsAppTileState({
          configRowExists: true,
          provider: 'baileys',
          configConnected: false,
          sessionStatus: status,
        }),
      ).toBe('notPaired');
    }
    for (const status of ['reconnecting', 'logged_out', 'banned', 'conflict', 'error']) {
      expect(
        resolveWhatsAppTileState({
          configRowExists: true,
          provider: 'baileys',
          configConnected: false,
          sessionStatus: status,
        }),
      ).toBe('needsReconnecting');
    }
  });
});
