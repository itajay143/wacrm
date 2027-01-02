import { describe, expect, it } from 'vitest';
import { resolveWhatsAppTileState } from './whatsapp-tile';

describe('resolveWhatsAppTileState', () => {
  it('reports not set up when there is no config row', () => {
    expect(resolveWhatsAppTileState({ configRowExists: false })).toBe('notSetup');
  });

  it('treats a config row as configured when the session is connected', () => {
    expect(
      resolveWhatsAppTileState({
        configRowExists: true,
        configConnected: true,
        sessionStatus: 'connected',
      }),
    ).toBe('connected');
  });

  it('distinguishes an unpaired session from a fault needing reconnection', () => {
    for (const status of ['disconnected', 'pairing', 'connecting', null]) {
      expect(
        resolveWhatsAppTileState({
          configRowExists: true,
          configConnected: false,
          sessionStatus: status,
        }),
      ).toBe('notPaired');
    }
    for (const status of ['reconnecting', 'logged_out', 'banned', 'conflict', 'error']) {
      expect(
        resolveWhatsAppTileState({
          configRowExists: true,
          configConnected: false,
          sessionStatus: status,
        }),
      ).toBe('needsReconnecting');
    }
  });
});
