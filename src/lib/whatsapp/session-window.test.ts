import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_SERVICE_WINDOW_MS,
  customerServiceWindowState,
  isWindowGuardrailDisabledByEnv,
  resolveWindowGuardrail,
} from './session-window';

describe('customerServiceWindowState', () => {
  const now = new Date('2027-01-01T12:00:00Z');

  it('treats a fresh customer message as open', () => {
    const state = customerServiceWindowState(
      '2027-01-01T11:00:00Z',
      now,
    );
    expect(state.expired).toBe(false);
    expect(state.msRemaining).toBe(23 * 60 * 60 * 1000);
  });

  it('expires exactly at the 24-hour mark', () => {
    expect(
      customerServiceWindowState('2026-12-31T12:00:00Z', now).expired,
    ).toBe(true);
    expect(
      customerServiceWindowState('2026-12-31T12:00:01Z', now).expired,
    ).toBe(false);
  });

  it('treats a missing or unparseable timestamp as expired', () => {
    expect(customerServiceWindowState(null, now).expired).toBe(true);
    expect(customerServiceWindowState(undefined, now).expired).toBe(true);
    expect(customerServiceWindowState('not-a-date', now).expired).toBe(true);
  });

  it('accepts Date instances', () => {
    const state = customerServiceWindowState(
      new Date(now.getTime() - 1000),
      now,
    );
    expect(state.expired).toBe(false);
    expect(state.msRemaining).toBe(CUSTOMER_SERVICE_WINDOW_MS - 1000);
  });
});

describe('resolveWindowGuardrail', () => {
  it('enforces by default for both providers', () => {
    expect(
      resolveWindowGuardrail({ provider: 'cloud_api' }, {}).enforced,
    ).toBe(true);
    expect(resolveWindowGuardrail({ provider: 'baileys' }, {}).enforced).toBe(
      true,
    );
  });

  it('honours the per-account off switch', () => {
    expect(
      resolveWindowGuardrail(
        { provider: 'baileys', enforce24hWindow: false },
        {},
      ).enforced,
    ).toBe(false);
    expect(
      resolveWindowGuardrail(
        { provider: 'cloud_api', enforce24hWindow: true },
        {},
      ).enforced,
    ).toBe(true);
  });

  it('clamps the per-account off switch to enforced for Cloud API', () => {
    expect(
      resolveWindowGuardrail(
        { provider: 'cloud_api', enforce24hWindow: false },
        {},
      ).enforced,
    ).toBe(true);
  });

  it('honours the global env switch', () => {
    for (const value of ['false', '0', 'off', 'OFF', ' False ']) {
      expect(
        resolveWindowGuardrail(
          { provider: 'cloud_api' },
          { WHATSAPP_ENFORCE_24H_WINDOW: value },
        ).enforced,
      ).toBe(false);
    }
    for (const value of ['true', '1', 'on', '']) {
      expect(
        resolveWindowGuardrail(
          { provider: 'cloud_api' },
          { WHATSAPP_ENFORCE_24H_WINDOW: value },
        ).enforced,
      ).toBe(true);
    }
  });

  it('keeps the provider on the resolution for provider-aware copy', () => {
    expect(
      resolveWindowGuardrail({ provider: 'baileys' }, {}).provider,
    ).toBe('baileys');
  });

  it('exposes the env helper', () => {
    expect(isWindowGuardrailDisabledByEnv({})).toBe(false);
    expect(
      isWindowGuardrailDisabledByEnv({ WHATSAPP_ENFORCE_24H_WINDOW: 'off' }),
    ).toBe(true);
  });
});
