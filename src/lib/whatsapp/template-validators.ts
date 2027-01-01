/**
 * Pure validators for local message templates (WhatsApp Web / Baileys).
 *
 * Templates are stored locally and rendered by `template-render.ts` —
 * there is no Meta submission or approval lifecycle. The validators keep
 * the product limits (body/header/footer/button caps and the placeholder
 * rules the local renderer relies on) so a bad template fails at save
 * time with a specific field-level error rather than at send time.
 *
 * Per-element button validation lives here rather than as a JSONB CHECK
 * because Postgres CHECK constraints can't contain subqueries, and
 * generic CHECK violations don't give users an actionable error
 * ("button #3 has no `text`" beats "constraint violated").
 */

import type {
  MessageTemplate,
  TemplateButton,
  TemplateSampleValues,
} from '@/types';
import { getT } from '@/lib/i18n/translate';
import { parseMediaUrl } from '@/lib/storage/media-ref';
import { TEMPLATE_LIMITS, extractVariableIndices } from './template-variables';

export {
  TEMPLATE_LIMITS,
  extractTemplateVariables,
  extractVariableIndices,
  isNamedVariable,
} from './template-variables';

const t = getT('Validation.templates');

export interface TemplatePayload {
  name: string;
  category: MessageTemplate['category'];
  language: string;
  header_type?: MessageTemplate['header_type'];
  header_content?: string;
  header_media_url?: string;
  header_handle?: string;
  body_text: string;
  footer_text?: string;
  buttons?: TemplateButton[];
  sample_values?: TemplateSampleValues;
}

export function validateTemplateName(name: string): void {
  if (!name) throw new Error(t('nameRequired'));
  if (!TEMPLATE_LIMITS.nameRegex.test(name)) {
    throw new Error(t('nameInvalid'));
  }
}

/**
 * Meta requires contiguous, 1-indexed variables. `{{1}} {{3}}` is
 * invalid — it must be `{{1}} {{2}}`.
 */
function assertBodyContiguous(indices: number[]): void {
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] !== i + 1) {
      throw new Error(
        t('bodyNotContiguous', {
          first: '{{1}}',
          found: indices.map((n) => `{{${n}}}`).join(', '),
        }),
      );
    }
  }
}

export function validateBody(bodyText: string): number[] {
  if (!bodyText.trim()) throw new Error(t('bodyRequired'));
  if (bodyText.length > TEMPLATE_LIMITS.bodyMaxLength) {
    throw new Error(
      t('bodyTooLong', { max: TEMPLATE_LIMITS.bodyMaxLength, got: bodyText.length }),
    );
  }
  const indices = extractVariableIndices(bodyText);
  assertBodyContiguous(indices);
  return indices;
}

export function validateFooter(footerText: string | undefined): void {
  if (!footerText) return;
  if (footerText.length > TEMPLATE_LIMITS.footerMaxLength) {
    throw new Error(
      t('footerTooLong', { max: TEMPLATE_LIMITS.footerMaxLength, got: footerText.length }),
    );
  }
  if (extractVariableIndices(footerText).length > 0) {
    throw new Error(t('footerNoVariables', { placeholder: '{{N}}' }));
  }
}

export interface HeaderValidationResult {
  /** number of {{N}} placeholders in a TEXT header — 0 or 1. */
  variableCount: number;
}

export function validateHeader(
  payload: Pick<
    TemplatePayload,
    'header_type' | 'header_content' | 'header_media_url' | 'header_handle'
  >,
): HeaderValidationResult {
  const { header_type, header_content, header_media_url } = payload;
  if (!header_type) return { variableCount: 0 };

  if (header_type === 'text') {
    if (!header_content || !header_content.trim()) {
      throw new Error(t('headerTextRequired'));
    }
    if (header_content.length > TEMPLATE_LIMITS.headerTextMaxLength) {
      throw new Error(
        t('headerTextTooLong', {
          max: TEMPLATE_LIMITS.headerTextMaxLength,
          got: header_content.length,
        }),
      );
    }
    const indices = extractVariableIndices(header_content);
    if (indices.length > 1) {
      throw new Error(
        t('headerTooManyVariables', { count: indices.length }),
      );
    }
    if (indices.length === 1 && indices[0] !== 1) {
      throw new Error(t('headerVariableMustBeFirst', { var: '{{1}}' }));
    }
    return { variableCount: indices.length };
  }

  // Local templates render the header from header_media_url at send
  // time; an upload handle is unusable without a media URL.
  if (!header_media_url) {
    throw new Error(t('localMediaHeaderRequiresUrl', { type: header_type }));
  }
  if (header_media_url && !parseMediaUrl(header_media_url)) {
    try {
      const u = new URL(header_media_url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        throw new Error(t('headerMediaUrlScheme'));
      }
    } catch {
      throw new Error(t('headerMediaUrlInvalid'));
    }
  }
  return { variableCount: 0 };
}

function countButtonsByType(
  buttons: TemplateButton[],
): Record<TemplateButton['type'], number> {
  const counts: Record<TemplateButton['type'], number> = {
    QUICK_REPLY: 0,
    URL: 0,
    PHONE_NUMBER: 0,
    COPY_CODE: 0,
  };
  for (const b of buttons) counts[b.type]++;
  return counts;
}

export function validateButtons(buttons: TemplateButton[] | undefined): void {
  if (!buttons || buttons.length === 0) return;
  if (buttons.length > TEMPLATE_LIMITS.maxButtonsTotal) {
    throw new Error(
      t('tooManyButtons', { max: TEMPLATE_LIMITS.maxButtonsTotal, got: buttons.length }),
    );
  }

  const counts = countButtonsByType(buttons);
  if (counts.URL > TEMPLATE_LIMITS.maxUrlButtons) {
    throw new Error(
      t('tooManyUrlButtons', { max: TEMPLATE_LIMITS.maxUrlButtons, got: counts.URL }),
    );
  }
  if (counts.PHONE_NUMBER > TEMPLATE_LIMITS.maxPhoneButtons) {
    throw new Error(
      t('tooManyPhoneButtons', {
        max: TEMPLATE_LIMITS.maxPhoneButtons,
        got: counts.PHONE_NUMBER,
      }),
    );
  }
  if (counts.COPY_CODE > TEMPLATE_LIMITS.maxCopyCodeButtons) {
    throw new Error(
      t('tooManyCopyCodeButtons', {
        max: TEMPLATE_LIMITS.maxCopyCodeButtons,
        got: counts.COPY_CODE,
      }),
    );
  }

  // QUICK_REPLY buttons must be contiguous — they can't be interleaved
  // with CTA buttons.
  let sawNonQR = false;
  for (const b of buttons) {
    if (b.type === 'QUICK_REPLY') {
      if (sawNonQR) {
        throw new Error(
          t('quickReplyInterleaved'),
        );
      }
    } else {
      sawNonQR = true;
    }
  }

  for (let i = 0; i < buttons.length; i++) {
    const b = buttons[i];
    if (!b.text?.trim()) {
      throw new Error(t('buttonMissingText', { n: i + 1, type: b.type }));
    }
    if (b.text.length > TEMPLATE_LIMITS.buttonTextMaxLength) {
      throw new Error(
        t('buttonTextTooLong', { n: i + 1, max: TEMPLATE_LIMITS.buttonTextMaxLength }),
      );
    }
    switch (b.type) {
      case 'URL': {
        if (!b.url?.trim()) {
          throw new Error(t('urlButtonMissingUrl', { n: i + 1 }));
        }
        try {
          new URL(b.url);
        } catch {
          throw new Error(t('urlButtonInvalidUrl', { n: i + 1 }));
        }
        const urlVars = extractVariableIndices(b.url);
        if (urlVars.length > 1) {
          throw new Error(
            t('urlButtonTooManyVariables', { n: i + 1 }),
          );
        }
        if (urlVars.length === 1 && urlVars[0] !== 1) {
          throw new Error(
            t('urlButtonVariableMustBeFirst', { n: i + 1, var: '{{1}}' }),
          );
        }
        break;
      }
      case 'PHONE_NUMBER':
        if (!b.phone_number?.trim()) {
          throw new Error(
            t('phoneButtonMissingNumber', { n: i + 1 }),
          );
        }
        break;
      case 'COPY_CODE':
        if (!b.example?.trim()) {
          throw new Error(
            t('copyCodeButtonMissingExample', { n: i + 1 }),
          );
        }
        break;
    }
  }
}

/**
 * Run every validator. Throws on the first failure with a specific,
 * field-level message. Returns the variable counts so callers can reuse
 * them when rendering the template.
 */
export function validateTemplatePayload(payload: TemplatePayload): {
  bodyVarCount: number;
  headerVarCount: number;
} {
  validateTemplateName(payload.name);
  if (!payload.language?.trim()) {
    throw new Error(t('languageRequired'));
  }
  const bodyVars = validateBody(payload.body_text);
  validateFooter(payload.footer_text);
  const headerResult = validateHeader(payload);
  validateButtons(payload.buttons);
  return {
    bodyVarCount: bodyVars.length,
    headerVarCount: headerResult.variableCount,
  };
}

/** Alias kept for callers/tests that name the local validation path explicitly. */
export const validateLocalTemplatePayload = validateTemplatePayload;
