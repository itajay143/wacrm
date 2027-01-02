import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_SERVICE_WINDOW_MS,
  checkFreeFormSendGuardrail,
  customerServiceWindowState,
  isWindowGuardrailDisabledByEnv,
  resolveWindowGuardrail,
  windowExpiredMessage,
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
  it('enforces by default', () => {
    expect(resolveWindowGuardrail({}, {}).enforced).toBe(true);
  });

  it('honours the per-account off switch', () => {
    expect(
      resolveWindowGuardrail({ enforce24hWindow: false }, {}).enforced,
    ).toBe(false);
    expect(
      resolveWindowGuardrail({ enforce24hWindow: true }, {}).enforced,
    ).toBe(true);
  });

  it('honours the global env switch', () => {
    for (const value of ['false', '0', 'off', 'OFF', ' False ']) {
      expect(
        resolveWindowGuardrail(
          {},
          { WHATSAPP_ENFORCE_24H_WINDOW: value },
        ).enforced,
      ).toBe(false);
    }
    for (const value of ['true', '1', 'on', '']) {
      expect(
        resolveWindowGuardrail(
          {},
          { WHATSAPP_ENFORCE_24H_WINDOW: value },
        ).enforced,
      ).toBe(true);
    }
  });

  it('exposes the env helper', () => {
    expect(isWindowGuardrailDisabledByEnv({})).toBe(false);
    expect(
      isWindowGuardrailDisabledByEnv({ WHATSAPP_ENFORCE_24H_WINDOW: 'off' }),
    ).toBe(true);
  });
});

describe('checkFreeFormSendGuardrail', () => {
  const now = new Date('2027-01-01T12:00:00Z');
  const fresh = '2027-01-01T11:00:00Z';
  const stale = '2026-12-31T11:00:00Z';

  it('always allows templates, even outside the window', () => {
    expect(
      checkFreeFormSendGuardrail({
        messageType: 'template',
        lastInboundAt: null,
        now,
        env: {},
      }).allowed,
    ).toBe(true);
  });

  it('blocks free-form sends outside the window', () => {
    expect(
      checkFreeFormSendGuardrail({
        messageType: 'text',
        lastInboundAt: stale,
        now,
        env: {},
      }),
    ).toEqual({ allowed: false, reason: 'window_expired' });
    expect(
      checkFreeFormSendGuardrail({
        messageType: 'image',
        lastInboundAt: null,
        now,
        env: {},
      }).allowed,
    ).toBe(false);
  });

  it('allows free-form sends inside the window', () => {
    expect(
      checkFreeFormSendGuardrail({
        messageType: 'text',
        lastInboundAt: fresh,
        now,
        env: {},
      }).allowed,
    ).toBe(true);
  });

  it('honours the account switch and the env kill switch', () => {
    expect(
      checkFreeFormSendGuardrail({
        enforce24hWindow: false,
        messageType: 'text',
        lastInboundAt: stale,
        now,
        env: {},
      }).allowed,
    ).toBe(true);
    expect(
      checkFreeFormSendGuardrail({
        messageType: 'text',
        lastInboundAt: stale,
        now,
        env: { WHATSAPP_ENFORCE_24H_WINDOW: 'off' },
      }).allowed,
    ).toBe(true);
  });

  it('returns WhatsApp Web copy', () => {
    expect(windowExpiredMessage()).not.toContain('Meta');
    expect(windowExpiredMessage()).toContain('template');
  });
});
