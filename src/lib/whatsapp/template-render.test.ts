import { describe, expect, it } from 'vitest';
import type { MessageTemplate } from '@/types';
import {
  renderTemplate,
  renderedTemplateContentText,
  TemplateRenderError,
  TEMPLATE_CAPTION_MAX_LENGTH,
} from './template-render';
import en from '../../../messages/en.json';

function tpl(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-1',
    user_id: 'user-1',
    name: 'promo',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hello {{1}}, your order {{2}} shipped.',
    created_at: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('renderTemplate — body, header, footer', () => {
  it('substitutes positional body variables in order', () => {
    const out = renderTemplate({ template: tpl(), params: ['Ann', 'A123'] });
    expect(out.body).toBe('Hello Ann, your order A123 shipped.');
    expect(out.text).toBe('Hello Ann, your order A123 shipped.');
    expect(out.parts).toEqual([
      { type: 'text', text: 'Hello Ann, your order A123 shipped.' },
    ]);
  });

  it('prefers structured messageParams.body over flat params', () => {
    const out = renderTemplate({
      template: tpl({ body_text: 'Hi {{customer_name}}' }),
      params: ['legacy'],
      messageParams: { body: ['Structured'] },
    });
    expect(out.body).toBe('Hi Structured');
  });

  it('substitutes named body variables (sorted by name, matching template-body)', () => {
    const out = renderTemplate({
      template: tpl({ body_text: 'Hi {{customer_name}}, total {{amount}}' }),
      params: ['$5', 'Ann'],
    });
    expect(out.body).toBe('Hi Ann, total $5');
  });

  it('renders a static text header above the body', () => {
    const out = renderTemplate({
      template: tpl({
        header_type: 'text',
        header_content: 'Order update',
        footer_text: 'Acme Inc',
      }),
      params: ['Ann', 'A123'],
    });
    expect(out.header).toEqual({ type: 'text', text: 'Order update' });
    expect(out.footer).toBe('Acme Inc');
    expect(out.text).toBe(
      'Order update\n\nHello Ann, your order A123 shipped.\n\nAcme Inc',
    );
  });

  it('substitutes a text header variable from headerText', () => {
    const out = renderTemplate({
      template: tpl({ header_type: 'text', header_content: 'Order {{1}}' }),
      params: ['Ann', 'A123'],
      messageParams: { body: ['Ann', 'A123'], headerText: 'A123' },
    });
    expect(out.header).toEqual({ type: 'text', text: 'Order A123' });
    expect(out.text.startsWith('Order A123\n\n')).toBe(true);
  });

  it('throws when a text header variable has no value', () => {
    expect(() =>
      renderTemplate({
        template: tpl({ header_type: 'text', header_content: 'Order {{1}}' }),
        params: ['Ann', 'A123'],
      }),
    ).toThrow(/Header text variable/);
  });

  it('renders image, video and document headers as media parts', () => {
    for (const kind of ['image', 'video', 'document'] as const) {
      const out = renderTemplate({
        template: tpl({
          header_type: kind,
          header_media_url: `https://cdn.example.com/pic.${kind === 'document' ? 'pdf' : kind}`,
        }),
        params: ['Ann', 'A123'],
      });
      expect(out.header).toEqual({
        type: kind,
        link: `https://cdn.example.com/pic.${kind === 'document' ? 'pdf' : kind}`,
      });
      expect(out.parts).toEqual([
        {
          type: 'media',
          kind,
          link: `https://cdn.example.com/pic.${kind === 'document' ? 'pdf' : kind}`,
          caption: 'Hello Ann, your order A123 shipped.',
        },
      ]);
    }
  });

  it('honours the per-send headerMediaUrl override over the stored URL', () => {
    const out = renderTemplate({
      template: tpl({
        header_type: 'image',
        header_media_url: 'https://cdn.example.com/old.png',
      }),
      params: ['Ann', 'A123'],
      messageParams: {
        body: ['Ann', 'A123'],
        headerMediaUrl: 'https://cdn.example.com/new.png',
      },
    });
    expect(out.parts[0]).toMatchObject({
      type: 'media',
      link: 'https://cdn.example.com/new.png',
    });
  });

  it('throws when a media header has no usable link', () => {
    expect(() =>
      renderTemplate({
        template: tpl({ header_type: 'image' }),
        params: ['Ann', 'A123'],
      }),
    ).toThrow(/requires a media link/);
  });

  it('moves an over-long media caption to a follow-up text part', () => {
    const longBody = 'x'.repeat(TEMPLATE_CAPTION_MAX_LENGTH + 50);
    const out = renderTemplate({
      template: tpl({
        header_type: 'image',
        header_media_url: 'https://cdn.example.com/pic.png',
        body_text: longBody,
      }),
    });
    expect(out.parts).toHaveLength(2);
    expect(out.parts[0]).toEqual({
      type: 'media',
      kind: 'image',
      link: 'https://cdn.example.com/pic.png',
    });
    expect(out.parts[1]).toEqual({ type: 'text', text: longBody });
  });
});

describe('renderTemplate — buttons', () => {
  it('sends 1–3 short quick replies as native interactive buttons', () => {
    const out = renderTemplate({
      template: tpl({
        header_type: 'text',
        header_content: 'Confirm?',
        footer_text: 'Reply below',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Yes' },
          { type: 'QUICK_REPLY', text: 'No' },
        ],
      }),
      params: ['Ann', 'A123'],
    });
    expect(out.numbered).toBe(false);
    expect(out.quickReplies).toEqual([
      { id: 'quick_reply_1', title: 'Yes' },
      { id: 'quick_reply_2', title: 'No' },
    ]);
    expect(out.parts).toEqual([
      {
        type: 'buttons',
        headerText: 'Confirm?',
        bodyText: 'Hello Ann, your order A123 shipped.',
        footerText: 'Reply below',
        buttons: [
          { id: 'quick_reply_1', title: 'Yes' },
          { id: 'quick_reply_2', title: 'No' },
        ],
      },
    ]);
    // The plain-text fallback still lists the options numbered.
    expect(out.text).toContain('Reply with a number:\n1. Yes\n2. No');
  });

  it('falls back to numbered text when there are more than 3 quick replies', () => {
    const out = renderTemplate({
      template: tpl({
        body_text: 'Pick one',
        buttons: ['A', 'B', 'C', 'D'].map((text) => ({
          type: 'QUICK_REPLY' as const,
          text,
        })),
      }),
    });
    expect(out.numbered).toBe(true);
    expect(out.parts).toEqual([
      {
        type: 'text',
        text: 'Pick one\n\nReply with a number:\n1. A\n2. B\n3. C\n4. D',
      },
    ]);
  });

  it('falls back to numbered text when a quick-reply label exceeds 20 chars', () => {
    const out = renderTemplate({
      template: tpl({
        body_text: 'Pick one',
        buttons: [
          { type: 'QUICK_REPLY', text: 'This label is far too long' },
          { type: 'QUICK_REPLY', text: 'Short' },
        ],
      }),
    });
    expect(out.numbered).toBe(true);
    expect(out.parts[0].type).toBe('text');
    expect(out.text).toContain('1. This label is far too long\n2. Short');
  });

  it('appends URL, phone and copy-code buttons as text lines', () => {
    const out = renderTemplate({
      template: tpl({
        body_text: 'See details',
        buttons: [
          { type: 'URL', text: 'Track', url: 'https://acme.test/track/{{1}}' },
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+14155550123' },
          { type: 'COPY_CODE', text: 'Code', example: 'SAVE10' },
        ],
      }),
      messageParams: {
        body: [],
        buttonParams: { 0: 'A123', 2: 'VIP20' },
      },
    });
    expect(out.linkLines).toEqual([
      'Track: https://acme.test/track/A123',
      'Call us: +14155550123',
      'Code: VIP20',
    ]);
    expect(out.parts).toEqual([
      {
        type: 'text',
        text:
          'See details\nTrack: https://acme.test/track/A123\nCall us: +14155550123\nCode: VIP20',
      },
    ]);
  });

  it('uses the copy-code example when no per-send override is given', () => {
    const out = renderTemplate({
      template: tpl({
        body_text: 'Use the code',
        buttons: [{ type: 'COPY_CODE', text: 'Code', example: 'SAVE10' }],
      }),
    });
    expect(out.linkLines).toEqual(['Code: SAVE10']);
  });

  it('throws when a URL button variable has no override', () => {
    expect(() =>
      renderTemplate({
        template: tpl({
          buttons: [
            { type: 'URL', text: 'Track', url: 'https://acme.test/{{1}}' },
          ],
        }),
      }),
    ).toThrow(/requires a buttonParams/);
  });

  it('appends link lines to the interactive body when quick replies fit', () => {
    const out = renderTemplate({
      template: tpl({
        body_text: 'Confirm?',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Yes' },
          { type: 'URL', text: 'Details', url: 'https://acme.test/d' },
        ],
      }),
    });
    expect(out.parts).toEqual([
      {
        type: 'buttons',
        bodyText: 'Confirm?\nDetails: https://acme.test/d',
        buttons: [{ id: 'quick_reply_1', title: 'Yes' }],
      },
    ]);
  });

  it('uses numbered quick replies on media-header templates and folds them into the caption', () => {
    const out = renderTemplate({
      template: tpl({
        header_type: 'image',
        header_media_url: 'https://cdn.example.com/pic.png',
        body_text: 'Confirm?',
        footer_text: 'Acme',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Yes' },
          { type: 'QUICK_REPLY', text: 'No' },
        ],
      }),
    });
    expect(out.numbered).toBe(true);
    expect(out.parts).toEqual([
      {
        type: 'media',
        kind: 'image',
        link: 'https://cdn.example.com/pic.png',
        caption:
          'Confirm?\n\nAcme\n\nReply with a number:\n1. Yes\n2. No',
      },
    ]);
  });

  it('splits an over-long media caption with quick replies into media + text', () => {
    const body = 'y'.repeat(TEMPLATE_CAPTION_MAX_LENGTH - 10);
    const out = renderTemplate({
      template: tpl({
        header_type: 'image',
        header_media_url: 'https://cdn.example.com/pic.png',
        body_text: body,
        buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }],
      }),
    });
    expect(out.parts).toHaveLength(2);
    expect(out.parts[0]).toEqual({
      type: 'media',
      kind: 'image',
      link: 'https://cdn.example.com/pic.png',
      caption: body,
    });
    expect(out.parts[1]).toEqual({
      type: 'text',
      text: `${body}\n\nReply with a number:\n1. Yes`,
    });
  });

  it('localizes the numbered-reply prompt from the template language', () => {
    const es = renderTemplate({
      template: tpl({
        language: 'es_ES',
        body_text: 'Elige',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Sí' },
          { type: 'QUICK_REPLY', text: 'No' },
          { type: 'QUICK_REPLY', text: 'Quizá' },
          { type: 'QUICK_REPLY', text: 'Luego' },
        ],
      }),
    });
    expect(es.text).toContain('Responde con un número:\n1. Sí');

    const ko = renderTemplate({
      template: tpl({
        language: 'ko',
        body_text: '선택',
        buttons: ['A', 'B', 'C', 'D'].map((text) => ({
          type: 'QUICK_REPLY' as const,
          text,
        })),
      }),
    });
    expect(ko.text).toContain('번호로 답장하세요:');
  });
});

describe('renderedTemplateContentText', () => {
  it('prefers the substituted body', () => {
    const out = renderTemplate({ template: tpl(), params: ['Ann', 'A123'] });
    expect(renderedTemplateContentText(out)).toBe(
      'Hello Ann, your order A123 shipped.',
    );
  });

  it('falls back to the full text when the body is empty', () => {
    const out = renderTemplate({
      template: tpl({ body_text: '', header_type: 'text', header_content: 'Hi' }),
    });
    expect(renderedTemplateContentText(out)).toBe('Hi');
  });
});

describe('TemplateRenderError', () => {
  it('carries the structured Validation.templates key and values', () => {
    let caught: unknown;
    try {
      renderTemplate({
        template: tpl({
          header_type: 'text',
          header_content: 'Hi {{1}}',
          body_text: 'Body',
        }),
        messageParams: {},
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TemplateRenderError);
    const error = caught as TemplateRenderError;
    expect(error.key).toBe('headerTextValueRequired');
    expect(error.values).toEqual({ var: '{{1}}' });
    expect(error.message).toBe(
      en.Validation.templates.headerTextValueRequired.replace('{var}', '{{1}}'),
    );
  });

  it('carries the URL button param key and index', () => {
    let caught: unknown;
    try {
      renderTemplate({
        template: tpl({
          body_text: 'Body',
          buttons: [{ type: 'URL', text: 'Open', url: 'https://x.test/{{1}}' }],
        }),
        messageParams: {},
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TemplateRenderError);
    expect((caught as TemplateRenderError).key).toBe('urlButtonParamRequired');
    expect((caught as TemplateRenderError).values).toEqual({
      n: 1,
      var: '{{1}}',
      index: 0,
    });
  });
});
