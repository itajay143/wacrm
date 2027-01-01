import { describe, expect, it } from 'vitest'
import { INTERACTIVE_LIMITS as LIMITS_FROM_META_API } from './meta-api'
import { INTERACTIVE_LIMITS } from './interactive-limits'
import {
  validateInteractivePayload,
  type InteractiveButtonsPayload,
  type InteractiveListPayload,
} from './interactive'
import {
  NUMBERED_REPLY_INSTRUCTION,
  buildBaileysInteractiveContent,
  buildNumberedInteractiveFallback,
  normalizeBaileysInteractiveResponse,
  numberedOptionsForPayload,
  parseNumberedInteractiveReply,
  parseNumberedReplyFromOptions,
} from './baileys-interactive'

const BUTTONS: InteractiveButtonsPayload = {
  kind: 'buttons',
  header: 'Order update',
  body: 'Where should we deliver?',
  footer: 'Reply within 24h',
  buttons: [
    { id: 'home', title: 'Home' },
    { id: 'work', title: 'Work' },
  ],
}

const LIST: InteractiveListPayload = {
  kind: 'list',
  header: 'Menu',
  body: 'Pick a service',
  footer: 'Prices in USD',
  button_label: 'View menu',
  sections: [
    {
      title: 'Design',
      rows: [
        { id: 'logo', title: 'Logo', description: 'Brand mark' },
        { id: 'site', title: 'Website' },
      ],
    },
    {
      rows: [{ id: 'seo', title: 'SEO audit', description: '10 pages' }],
    },
  ],
}

describe('interactive-limits', () => {
  it('is the single provider-neutral source (meta-api re-exports the same object)', () => {
    expect(LIMITS_FROM_META_API).toBe(INTERACTIVE_LIMITS)
    expect(INTERACTIVE_LIMITS).toEqual({
      maxButtons: 3,
      buttonTitleMaxLength: 20,
      maxListSections: 10,
      maxListRowsTotal: 10,
      listRowTitleMaxLength: 24,
      listRowDescriptionMaxLength: 72,
      bodyMaxLength: 1024,
      footerMaxLength: 60,
      headerTextMaxLength: 60,
    })
    expect(validateInteractivePayload(BUTTONS)).toEqual({ ok: true })
    expect(validateInteractivePayload(LIST)).toEqual({ ok: true })
  })
})

describe('buildBaileysInteractiveContent', () => {
  it('builds replyButtons for a buttons payload', () => {
    expect(buildBaileysInteractiveContent(BUTTONS)).toEqual({
      replyButtons: {
        body: 'Where should we deliver?',
        footer: 'Reply within 24h',
        header: { title: 'Order update' },
        buttons: [
          { id: 'home', text: 'Home' },
          { id: 'work', text: 'Work' },
        ],
      },
    })
  })

  it('omits optional header/footer when absent', () => {
    const content = buildBaileysInteractiveContent({
      kind: 'buttons',
      body: 'Yes or no?',
      buttons: [{ id: 'y', title: 'Yes' }],
    })
    expect(content).toEqual({
      replyButtons: { body: 'Yes or no?', buttons: [{ id: 'y', text: 'Yes' }] },
    })
  })

  it('builds a native list message for a list payload', () => {
    expect(buildBaileysInteractiveContent(LIST)).toEqual({
      list: {
        body: 'Pick a service',
        buttonText: 'View menu',
        title: 'Menu',
        footer: 'Prices in USD',
        sections: [
          {
            title: 'Design',
            rows: [
              { id: 'logo', title: 'Logo', description: 'Brand mark' },
              { id: 'site', title: 'Website' },
            ],
          },
          {
            rows: [{ id: 'seo', title: 'SEO audit', description: '10 pages' }],
          },
        ],
      },
    })
  })
})

describe('numbered-text fallback', () => {
  it('numbers buttons and keeps header/body/footer/instruction', () => {
    const fallback = buildNumberedInteractiveFallback(BUTTONS)
    expect(fallback.options).toEqual([
      { index: 1, id: 'home', title: 'Home' },
      { index: 2, id: 'work', title: 'Work' },
    ])
    expect(fallback.text).toBe(
      [
        'Order update',
        '',
        'Where should we deliver?',
        '',
        '1. Home',
        '2. Work',
        '',
        'Reply within 24h',
        '',
        NUMBERED_REPLY_INSTRUCTION,
      ].join('\n')
    )
  })

  it('numbers list rows across sections and labels sections', () => {
    const fallback = buildNumberedInteractiveFallback(LIST)
    expect(fallback.options.map((o) => [o.index, o.id, o.section])).toEqual([
      [1, 'logo', 'Design'],
      [2, 'site', 'Design'],
      [3, 'seo', undefined],
    ])
    expect(fallback.text).toContain('Design:')
    expect(fallback.text).toContain('1. Logo — Brand mark')
    expect(fallback.text).toContain('3. SEO audit — 10 pages')
    expect(fallback.text).toContain(NUMBERED_REPLY_INSTRUCTION)
    expect(fallback.text).toContain('Prices in USD')
  })

  it('parses numeric replies back to the original option id/title', () => {
    expect(parseNumberedInteractiveReply('1', BUTTONS)).toEqual({ id: 'home', title: 'Home' })
    expect(parseNumberedInteractiveReply(' 2 ', BUTTONS)).toEqual({ id: 'work', title: 'Work' })
    expect(parseNumberedInteractiveReply('#2', LIST)).toEqual({ id: 'site', title: 'Website' })
    expect(parseNumberedInteractiveReply('3.', LIST)).toEqual({ id: 'seo', title: 'SEO audit' })
    expect(parseNumberedInteractiveReply('02', BUTTONS)).toEqual({ id: 'work', title: 'Work' })
  })

  it('rejects non-numeric or out-of-range replies', () => {
    expect(parseNumberedInteractiveReply('0', BUTTONS)).toBeNull()
    expect(parseNumberedInteractiveReply('3', BUTTONS)).toBeNull()
    expect(parseNumberedInteractiveReply('hello', BUTTONS)).toBeNull()
    expect(parseNumberedInteractiveReply('1.5', BUTTONS)).toBeNull()
    expect(parseNumberedInteractiveReply('', BUTTONS)).toBeNull()
    expect(parseNumberedInteractiveReply('1', null)).toBeNull()
  })

  it('parseNumberedReplyFromOptions maps arbitrary option lists', () => {
    const options = numberedOptionsForPayload(LIST)
    expect(parseNumberedReplyFromOptions('2', options)).toEqual({ id: 'site', title: 'Website' })
  })
})

describe('normalizeBaileysInteractiveResponse', () => {
  it('normalizes buttonsResponseMessage to the Meta button_reply envelope', () => {
    expect(
      normalizeBaileysInteractiveResponse({
        buttonsResponseMessage: {
          selectedButtonId: 'home',
          selectedDisplayText: 'Home',
        },
      })
    ).toEqual({
      type: 'button_reply',
      id: 'home',
      title: 'Home',
      interactive: { type: 'button_reply', button_reply: { id: 'home', title: 'Home' } },
      text: 'Home',
    })
  })

  it('normalizes templateButtonReplyMessage (quick reply on replyButtons/templates)', () => {
    const res = normalizeBaileysInteractiveResponse({
      templateButtonReplyMessage: {
        selectedId: 'work',
        selectedDisplayText: 'Work',
        selectedIndex: 1,
      },
    })
    expect(res).toMatchObject({
      type: 'button_reply',
      id: 'work',
      title: 'Work',
      interactive: { type: 'button_reply', button_reply: { id: 'work', title: 'Work' } },
    })
  })

  it('normalizes listResponseMessage to list_reply with description', () => {
    const res = normalizeBaileysInteractiveResponse({
      listResponseMessage: {
        title: 'Logo',
        description: 'Brand mark',
        singleSelectReply: { selectedRowId: 'logo' },
      },
    })
    expect(res).toEqual({
      type: 'list_reply',
      id: 'logo',
      title: 'Logo',
      description: 'Brand mark',
      interactive: {
        type: 'list_reply',
        list_reply: { id: 'logo', title: 'Logo', description: 'Brand mark' },
      },
      text: 'Logo',
    })
  })

  it('normalizes a native-flow quick reply (interactiveResponseMessage) via paramsJson', () => {
    const res = normalizeBaileysInteractiveResponse({
      interactiveResponseMessage: {
        body: { text: 'Home' },
        nativeFlowResponseMessage: {
          name: 'quick_reply',
          paramsJson: JSON.stringify({ id: 'home' }),
        },
      },
    })
    expect(res).toMatchObject({
      type: 'button_reply',
      id: 'home',
      title: 'Home',
    })
  })

  it('normalizes a single_select native-flow reply to list_reply', () => {
    const res = normalizeBaileysInteractiveResponse({
      interactiveResponseMessage: {
        body: { text: 'SEO audit' },
        nativeFlowResponseMessage: {
          name: 'single_select',
          paramsJson: JSON.stringify({ selectedRowId: 'seo' }),
        },
      },
    })
    expect(res).toMatchObject({ type: 'list_reply', id: 'seo', title: 'SEO audit' })
  })

  it('unwraps future-proof wrappers before reading the response', () => {
    const res = normalizeBaileysInteractiveResponse({
      ephemeralMessage: {
        message: {
          buttonsResponseMessage: { selectedButtonId: 'yes', selectedDisplayText: 'Yes' },
        },
      },
    })
    expect(res).toMatchObject({ type: 'button_reply', id: 'yes', title: 'Yes' })
  })

  it('falls back to the id when no display text is present, and vice versa', () => {
    expect(
      normalizeBaileysInteractiveResponse({
        buttonsResponseMessage: { selectedButtonId: 'only-id' },
      })
    ).toMatchObject({ id: 'only-id', title: 'only-id' })
    expect(
      normalizeBaileysInteractiveResponse({
        templateButtonReplyMessage: { selectedDisplayText: 'Only label' },
      })
    ).toMatchObject({ id: 'Only label', title: 'Only label' })
  })

  it('survives malformed paramsJson and returns null for non-interactive content', () => {
    expect(
      normalizeBaileysInteractiveResponse({
        interactiveResponseMessage: {
          body: { text: 'Typed answer' },
          nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: '{not json' },
        },
      })
    ).toMatchObject({ type: 'button_reply', id: 'Typed answer', title: 'Typed answer' })

    expect(normalizeBaileysInteractiveResponse({ conversation: 'hi' })).toBeNull()
    expect(normalizeBaileysInteractiveResponse({ buttonsResponseMessage: {} })).toBeNull()
    expect(normalizeBaileysInteractiveResponse(null)).toBeNull()
  })
})
