// ============================================================
// Provider-neutral local template renderer.
//
// WhatsApp Web (Baileys) has no server-side template engine: Meta's
// approval + `sendTemplateMessage` pipeline disappears for Baileys
// accounts, and templates stored in `message_templates` have to be
// rendered into ordinary WhatsApp messages:
//
//   - header: text (with its single {{1}} variable) or image/video/
//     document media from `header_media_url` / the per-send override,
//   - body: variables substituted through `renderTemplateBody`,
//   - footer: plain grey line,
//   - buttons: QUICK_REPLY buttons become native interactive reply
//     buttons (≤3, ≤20-char labels); URL / PHONE_NUMBER / COPY_CODE
//     buttons are appended as text links / numbers / codes. Whenever a
//     native interactive message cannot carry everything (media header,
//     more than 3 quick replies, over-long labels, over-long body), the
//     quick replies fall back to a numbered text list ("Reply with a
//     number:").
//
// The output is a plain ordered `parts` list so `transport-baileys` can
// dispatch each part through its own `sock.sendMessage` primitives and
// return every part's provider id/key (the first part also fills the
// top-level result for single-part compatibility). This module is pure:
// no Supabase, no network, no Next.js runtime — the worker can import it
// directly to render broadcast queue items.
// ============================================================

import type { MessageTemplate } from '@/types';
import { renderTemplateBody, templateBodyParams } from './template-body';
import { extractTemplateVariables } from './template-variables';
import type { SendTimeParams } from './template-send-builder';
import { INTERACTIVE_LIMITS } from './interactive-limits';
import type { InteractiveMessagePayload } from './interactive';

export type TemplateRenderErrorKey =
  | 'headerTextValueRequired'
  | 'mediaHeaderSendSource'
  | 'urlButtonParamRequired'

/**
 * English fallback text for render-time validation failures. The worker
 * returns `key` + `values` as a structured `reason` over the internal
 * protocol and the app renders the localized message from
 * `Validation.templates` in `messages/*.json`; this fallback keeps
 * worker logs, tests and non-localized callers readable without pulling
 * the catalogue into the worker bundle.
 */
const TEMPLATE_RENDER_FALLBACK: Record<TemplateRenderErrorKey, string> = {
  headerTextValueRequired:
    'Header text variable {var} requires a value — pass headerText.',
  mediaHeaderSendSource:
    '{type} header requires a media link or id at send time — set header_media_url on the template or pass headerMediaUrl/headerMediaId.',
  urlButtonParamRequired:
    'URL button #{n} uses {var} — requires a buttonParams[{index}] value.',
}

function formatFallback(
  template: string,
  values: Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? String(values[key]) : match,
  );
}

export class TemplateRenderError extends Error {
  readonly key: TemplateRenderErrorKey
  readonly values: Record<string, string | number>

  constructor(
    key: TemplateRenderErrorKey,
    values: Record<string, string | number> = {},
  ) {
    super(formatFallback(TEMPLATE_RENDER_FALLBACK[key], values))
    this.name = 'TemplateRenderError'
    this.key = key
    this.values = values
  }
}

/** WhatsApp media captions are capped at 1024 characters. */
export const TEMPLATE_CAPTION_MAX_LENGTH = 1024;

export type RenderedTemplateHeader =
  | { type: 'text'; text: string }
  | { type: 'image' | 'video' | 'document'; link: string };

export interface RenderedTemplateButton {
  /** Stable id echoed back in the button response. */
  id: string;
  /** Visible label (≤ 20 chars when sent natively). */
  title: string;
}

export type RenderedTemplatePart =
  | {
      type: 'media';
      kind: 'image' | 'video' | 'document';
      link: string;
      caption?: string;
      filename?: string;
    }
  | { type: 'text'; text: string }
  | {
      type: 'buttons';
      bodyText: string;
      headerText?: string;
      footerText?: string;
      buttons: RenderedTemplateButton[];
    };

export interface RenderedTemplate {
  header: RenderedTemplateHeader | null;
  /** Body with variables substituted (no header/footer/buttons). */
  body: string;
  footer: string | null;
  /** URL / phone / copy-code buttons rendered as text lines. */
  linkLines: string[];
  /** Quick-reply buttons in template order. */
  quickReplies: RenderedTemplateButton[];
  /**
   * True when the quick replies are delivered as a numbered text list
   * instead of a native interactive message.
   */
  numbered: boolean;
  /** Complete plain-text rendering — always a valid fallback message. */
  text: string;
  /** Ordered send plan; always at least one part. */
  parts: RenderedTemplatePart[];
}

export interface RenderTemplateInput {
  template: MessageTemplate;
  /** Flat positional body values (legacy callers). */
  params?: string[];
  /** Structured per-send values (body/headerText/headerMediaUrl/buttonParams). */
  messageParams?: SendTimeParams;
}

const NUMBERED_REPLY_PROMPTS: Record<string, string> = {
  en: 'Reply with a number:',
  es: 'Responde con un número:',
  pt: 'Responda com um número:',
  ko: '번호로 답장하세요:',
  fr: 'Répondez par un numéro :',
  de: 'Antworten Sie mit einer Nummer:',
  it: 'Rispondi con un numero:',
  nl: 'Antwoord met een nummer:',
  pl: 'Odpowiedz numerem:',
  ru: 'Ответьте номером:',
  tr: 'Bir numarayla yanıtlayın:',
  lt: 'Atsakykite skaičiumi:',
};

function numberedReplyPrompt(language: string | undefined): string {
  const base = (language ?? '').toLowerCase().split(/[_-]/)[0];
  return NUMBERED_REPLY_PROMPTS[base] ?? NUMBERED_REPLY_PROMPTS.en;
}

function resolveHeader(
  template: MessageTemplate,
  messageParams: SendTimeParams | undefined,
): RenderedTemplateHeader | null {
  const headerType = template.header_type;
  if (!headerType) return null;

  if (headerType === 'text') {
    const content = template.header_content ?? '';
    if (!content.trim()) return null;
    const keys = extractTemplateVariables(content);
    if (keys.length === 0) return { type: 'text', text: content };
    const value = messageParams?.headerText;
    if (!value || !value.trim()) {
      throw new TemplateRenderError('headerTextValueRequired', {
        var: `{{${keys[0]}}}`,
      });
    }
    return { type: 'text', text: renderTemplateBody(content, [value.trim()]) };
  }

  const link =
    messageParams?.headerMediaUrl?.trim() || template.header_media_url?.trim();
  if (!link) {
    throw new TemplateRenderError('mediaHeaderSendSource', { type: headerType });
  }
  return { type: headerType, link };
}

function resolveButtons(
  template: MessageTemplate,
  messageParams: SendTimeParams | undefined,
): { quickReplies: RenderedTemplateButton[]; linkLines: string[] } {
  const quickReplies: RenderedTemplateButton[] = [];
  const linkLines: string[] = [];

  (template.buttons ?? []).forEach((button, index) => {
    const label = button.text?.trim() ?? '';
    switch (button.type) {
      case 'QUICK_REPLY': {
        if (!label) break;
        quickReplies.push({
          id: `quick_reply_${quickReplies.length + 1}`,
          title: label,
        });
        break;
      }
      case 'URL': {
        let url = button.url?.trim() ?? '';
        if (/\{\{\s*\d+\s*\}\}/.test(url)) {
          const override = messageParams?.buttonParams?.[index]?.trim();
          if (!override) {
            throw new TemplateRenderError('urlButtonParamRequired', {
              n: index + 1,
              var: '{{1}}',
              index,
            });
          }
          url = url.replace(/\{\{\s*1\s*\}\}/g, override);
        }
        if (label && url) linkLines.push(`${label}: ${url}`);
        else if (url) linkLines.push(url);
        break;
      }
      case 'PHONE_NUMBER': {
        const phone = button.phone_number?.trim() ?? '';
        if (label && phone) linkLines.push(`${label}: ${phone}`);
        else if (phone) linkLines.push(phone);
        break;
      }
      case 'COPY_CODE': {
        const code =
          messageParams?.buttonParams?.[index]?.trim() ||
          button.example?.trim() ||
          '';
        if (label && code) linkLines.push(`${label}: ${code}`);
        else if (label) linkLines.push(label);
        break;
      }
    }
  });

  return { quickReplies, linkLines };
}

function joinSections(sections: (string | null | undefined)[]): string {
  return sections
    .map((s) => (s ?? '').trim())
    .filter((s) => s.length > 0)
    .join('\n\n');
}

/**
 * Render a stored template row into provider-neutral WhatsApp message
 * parts. Throws on send-time parameter gaps (missing header variable,
 * missing media link, missing URL-button suffix) with the same messages
 * the Meta send-builder uses, so callers surface an actionable error
 * before anything is sent.
 */
export function renderTemplate(input: RenderTemplateInput): RenderedTemplate {
  const { template, messageParams } = input;
  const bodyValues = templateBodyParams(input.params, messageParams);
  const body = renderTemplateBody(template.body_text ?? '', bodyValues);

  const header = resolveHeader(template, messageParams);
  const footer = template.footer_text?.trim() ? template.footer_text.trim() : null;
  const { quickReplies, linkLines } = resolveButtons(template, messageParams);

  const bodyWithLinks = [body.trim(), linkLines.join('\n')]
    .filter((s) => s.length > 0)
    .join('\n');
  const headerText = header?.type === 'text' ? header.text : null;
  const mediaHeader =
    header && header.type !== 'text'
      ? { kind: header.type, link: header.link }
      : null;

  const numberedLines = quickReplies.map((q, i) => `${i + 1}. ${q.title}`);
  const numberedBlock = numberedLines.length
    ? `${numberedReplyPrompt(template.language)}\n${numberedLines.join('\n')}`
    : null;

  const text = joinSections([
    headerText,
    bodyWithLinks,
    footer,
    numberedBlock,
  ]);

  const canNativeButtons =
    !mediaHeader &&
    quickReplies.length >= 1 &&
    quickReplies.length <= INTERACTIVE_LIMITS.maxButtons &&
    quickReplies.every(
      (q) => q.title.length <= INTERACTIVE_LIMITS.buttonTitleMaxLength,
    ) &&
    bodyWithLinks.length <= INTERACTIVE_LIMITS.bodyMaxLength &&
    (headerText?.length ?? 0) <= INTERACTIVE_LIMITS.headerTextMaxLength &&
    (footer?.length ?? 0) <= INTERACTIVE_LIMITS.footerMaxLength;

  let parts: RenderedTemplatePart[];
  let numbered = false;

  if (mediaHeader) {
    const captionCore = joinSections([bodyWithLinks, footer]);
    if (quickReplies.length > 0) {
      numbered = true;
      const fullCaption = joinSections([captionCore, numberedBlock]);
      if (fullCaption.length <= TEMPLATE_CAPTION_MAX_LENGTH) {
        parts = [
          {
            type: 'media',
            kind: mediaHeader.kind,
            link: mediaHeader.link,
            caption: fullCaption,
          },
        ];
      } else {
        parts = [
          {
            type: 'media',
            kind: mediaHeader.kind,
            link: mediaHeader.link,
            ...(captionCore.length > 0 &&
            captionCore.length <= TEMPLATE_CAPTION_MAX_LENGTH
              ? { caption: captionCore }
              : {}),
          },
          { type: 'text', text: fullCaption },
        ];
      }
    } else if (captionCore.length <= TEMPLATE_CAPTION_MAX_LENGTH) {
      parts = [
        {
          type: 'media',
          kind: mediaHeader.kind,
          link: mediaHeader.link,
          ...(captionCore ? { caption: captionCore } : {}),
        },
      ];
    } else {
      parts = [
        { type: 'media', kind: mediaHeader.kind, link: mediaHeader.link },
        { type: 'text', text: captionCore },
      ];
    }
  } else if (canNativeButtons) {
    parts = [
      {
        type: 'buttons',
        bodyText: bodyWithLinks,
        ...(headerText ? { headerText } : {}),
        ...(footer ? { footerText: footer } : {}),
        buttons: quickReplies,
      },
    ];
  } else {
    numbered = quickReplies.length > 0;
    parts = [{ type: 'text', text }];
  }

  return {
    header,
    body,
    footer,
    linkLines,
    quickReplies,
    numbered,
    text,
    parts,
  };
}

/**
 * The text a rendered template send persists as `messages.content_text`.
 * Mirrors the Cloud API path (`templateContentText`): the substituted
 * body, or the complete rendered text when the template only consists of
 * header/footer/buttons.
 */
export function renderedTemplateContentText(rendered: RenderedTemplate): string {
  return rendered.body.trim() ? rendered.body : rendered.text;
}

/**
 * Interactive payload for a rendered template that carries QUICK_REPLY
 * buttons. Persisted on the outbound `messages` row so a customer's
 * quoted numeric reply ("2") can be mapped back to the button id
 * (`quick_reply_N`) by the inbound pipeline — the same lookup already
 * used for native interactive sends. Returns null when the template has
 * no quick replies.
 */
export function renderedTemplateInteractivePayload(
  rendered: RenderedTemplate,
): InteractiveMessagePayload | null {
  if (rendered.quickReplies.length === 0) return null;
  const body = rendered.body.trim() || rendered.text.trim();
  if (!body) return null;
  return {
    kind: 'buttons',
    body,
    ...(rendered.header?.type === 'text' ? { header: rendered.header.text } : {}),
    ...(rendered.footer ? { footer: rendered.footer } : {}),
    buttons: rendered.quickReplies.map((b) => ({ id: b.id, title: b.title })),
  };
}

/**
 * Best-effort variant for post-send persistence: renders the template
 * with the same inputs the transport used and returns its interactive
 * payload, or null when there are no quick replies / rendering throws
 * (the message was already delivered — never fail persistence over it).
 */
export function templateInteractivePayloadForSend(input: RenderTemplateInput): InteractiveMessagePayload | null {
  try {
    return renderedTemplateInteractivePayload(renderTemplate(input));
  } catch {
    return null;
  }
}
