import { describe, expect, it } from 'vitest';
import {
  validateLocalTemplatePayload,
  validateTemplatePayload,
  type TemplatePayload,
} from './template-validators';

function payload(overrides: Partial<TemplatePayload> = {}): TemplatePayload {
  return {
    name: 'promo_local',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hello {{1}}',
    ...overrides,
  };
}

describe('validateLocalTemplatePayload (Baileys)', () => {
  it('does not require Meta review sample values', () => {
    expect(() => validateLocalTemplatePayload(payload())).not.toThrow();
    // Cloud API keeps requiring them.
    expect(() => validateTemplatePayload(payload())).toThrow(/sample/i);
  });

  it('does not require a URL-button example for {{1}} URLs', () => {
    const p = payload({
      body_text: 'Open the link',
      buttons: [{ type: 'URL', text: 'Open', url: 'https://acme.test/{{1}}' }],
    });
    expect(() => validateLocalTemplatePayload(p)).not.toThrow();
    expect(() => validateTemplatePayload(p)).toThrow(/example/i);
  });

  it('requires a media URL (not a Meta upload handle) for media headers', () => {
    expect(() =>
      validateLocalTemplatePayload(
        payload({ header_type: 'image', header_handle: '4::handle' }),
      ),
    ).toThrow(/media URL/);

    expect(() =>
      validateLocalTemplatePayload(
        payload({
          header_type: 'image',
          header_media_url: 'https://cdn.example.com/promo.png',
        }),
      ),
    ).not.toThrow();
  });

  it('still enforces the product limits', () => {
    expect(() =>
      validateLocalTemplatePayload(payload({ body_text: 'x'.repeat(1025) })),
    ).toThrow(/exceeds/);
    expect(() =>
      validateLocalTemplatePayload(payload({ body_text: '' })),
    ).toThrow();
    expect(() =>
      validateLocalTemplatePayload(payload({ name: 'Bad Name' })),
    ).toThrow();
    expect(() =>
      validateLocalTemplatePayload(
        payload({
          body_text: 'Hi {{1}} {{3}}',
        }),
      ),
    ).toThrow();
    expect(() =>
      validateLocalTemplatePayload(
        payload({
          body_text: 'Hi',
          buttons: Array.from({ length: 11 }, () => ({
            type: 'QUICK_REPLY' as const,
            text: 'Yes',
          })),
        }),
      ),
    ).toThrow();
    expect(() =>
      validateLocalTemplatePayload(
        payload({
          body_text: 'Hi',
          buttons: [
            { type: 'URL', text: 'A', url: 'https://a.test' },
            { type: 'URL', text: 'B', url: 'https://b.test' },
            { type: 'URL', text: 'C', url: 'https://c.test' },
          ],
        }),
      ),
    ).toThrow();
    expect(() =>
      validateLocalTemplatePayload(
        payload({ body_text: 'Hi', footer_text: 'x'.repeat(61) }),
      ),
    ).toThrow();
  });

  it('accepts every category locally (Authentication included)', () => {
    for (const category of ['Marketing', 'Utility', 'Authentication'] as const) {
      expect(() =>
        validateLocalTemplatePayload(payload({ category })),
      ).not.toThrow();
    }
  });
});
