import { describe, expect, it } from 'vitest';
import {
  missingTemplateSendParams,
  templateSendRequirements,
} from './template-param-requirements';

describe('templateSendRequirements', () => {
  it('reports no requirements for a static template', () => {
    expect(
      templateSendRequirements({
        header_type: null,
        header_content: null,
        buttons: null,
      }),
    ).toEqual({ headerTextVariable: null, buttonParams: [] });
  });

  it('detects a TEXT header variable', () => {
    expect(
      templateSendRequirements({
        header_type: 'text',
        header_content: 'Hi {{1}}',
        buttons: null,
      }).headerTextVariable,
    ).toBe('1');
  });

  it('ignores a static TEXT header and media headers', () => {
    expect(
      templateSendRequirements({
        header_type: 'text',
        header_content: 'News',
        buttons: null,
      }).headerTextVariable,
    ).toBeNull();
    expect(
      templateSendRequirements({
        header_type: 'image',
        header_content: 'Hi {{1}}',
        buttons: null,
      }).headerTextVariable,
    ).toBeNull();
  });

  it('marks URL buttons with a variable as required and COPY_CODE optional with an example', () => {
    const req = templateSendRequirements({
      header_type: null,
      header_content: null,
      buttons: [
        { type: 'QUICK_REPLY', text: 'Yes' },
        { type: 'URL', text: 'Shop', url: 'https://x.test/{{1}}' },
        { type: 'URL', text: 'Docs', url: 'https://x.test/docs' },
        { type: 'COPY_CODE', text: 'Promo', example: 'SAVE20' },
        { type: 'COPY_CODE', text: 'Secret' },
      ],
    });
    expect(req.buttonParams).toEqual([
      {
        index: 1,
        type: 'URL',
        label: 'Shop',
        required: true,
        variable: '1',
        example: null,
      },
      {
        index: 3,
        type: 'COPY_CODE',
        label: 'Promo',
        required: false,
        variable: null,
        example: 'SAVE20',
      },
      {
        index: 4,
        type: 'COPY_CODE',
        label: 'Secret',
        required: true,
        variable: null,
        example: null,
      },
    ]);
  });
});

describe('missingTemplateSendParams', () => {
  const template = {
    header_type: 'text' as const,
    header_content: 'Hi {{1}}',
    buttons: [
      { type: 'URL' as const, text: 'Shop', url: 'https://x.test/{{1}}' },
      { type: 'COPY_CODE' as const, text: 'Promo', example: 'SAVE20' },
    ],
  };

  it('lists the header and required button values still missing', () => {
    expect(missingTemplateSendParams(template, {})).toEqual([
      'header',
      'button:0',
    ]);
  });

  it('is empty once the required values are supplied', () => {
    expect(
      missingTemplateSendParams(template, {
        headerText: 'Ada',
        buttonParams: { 0: 'summer' },
      }),
    ).toEqual([]);
  });

  it('treats whitespace-only values as missing', () => {
    expect(
      missingTemplateSendParams(template, {
        headerText: '   ',
        buttonParams: { 0: ' ' },
      }),
    ).toEqual(['header', 'button:0']);
  });
});
