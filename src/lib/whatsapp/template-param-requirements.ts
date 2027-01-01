/**
 * Send-time template parameter requirements derived from the stored
 * template row. Shared by the broadcast wizard and the automation
 * builder so both collect the same header-text / URL-button /
 * COPY_CODE values that the Meta send-builder and the local Baileys
 * renderer demand before sending.
 */

import { extractTemplateVariables } from './template-validators';

export interface TemplateButtonParamField {
  /** Index in the template's `buttons` array — key in `SendTimeParams.buttonParams`. */
  index: number;
  type: 'URL' | 'COPY_CODE';
  label: string;
  /** True when a send fails without an explicit value. */
  required: boolean;
  /** Variable name for a URL button (`1`, `customer_id`, …). */
  variable: string | null;
  /** Stored example value (COPY_CODE fallback, URL sample). */
  example: string | null;
}

export interface TemplateSendRequirements {
  /** Variable in a TEXT header (e.g. `1`), or null when the header is static. */
  headerTextVariable: string | null;
  buttonParams: TemplateButtonParamField[];
}

interface RequirementButton {
  type?: string | null;
  text?: string | null;
  url?: string | null;
  example?: string | null;
}

/**
 * Structural subset of a stored template row. Rows come from the DB with
 * nullable columns and vary between provider shapes, so this is looser
 * than the `MessageTemplate` TS type (which `MessageTemplate` still
 * satisfies).
 */
export interface RequirementTemplate {
  header_type?: string | null;
  header_content?: string | null;
  buttons?: RequirementButton[] | null;
}

export function templateSendRequirements(
  template: RequirementTemplate | null | undefined,
): TemplateSendRequirements {
  if (!template) return { headerTextVariable: null, buttonParams: [] };

  let headerTextVariable: string | null = null;
  if (template.header_type === 'text') {
    const keys = extractTemplateVariables(template.header_content ?? '');
    if (keys.length > 0) headerTextVariable = keys[0];
  }

  const buttonParams: TemplateButtonParamField[] = [];
  (template.buttons ?? []).forEach((button, index) => {
    if (!button) return;
    const label = button.text?.trim() || `#${index + 1}`;
    if (button.type === 'URL') {
      const keys = extractTemplateVariables(button.url ?? '');
      if (keys.length > 0) {
        buttonParams.push({
          index,
          type: 'URL',
          label,
          required: true,
          variable: keys[0],
          example: button.example?.trim() || null,
        });
      }
    } else if (button.type === 'COPY_CODE') {
      const example = button.example?.trim() || null;
      buttonParams.push({
        index,
        type: 'COPY_CODE',
        label,
        required: !example,
        variable: null,
        example,
      });
    }
  });

  return { headerTextVariable, buttonParams };
}

export interface TemplateSendParamValues {
  headerText?: string;
  buttonParams?: Record<number, string>;
}

/** Keys of the required send-time params that are still empty. */
export function missingTemplateSendParams(
  template: RequirementTemplate | null | undefined,
  values: TemplateSendParamValues,
): string[] {
  const requirements = templateSendRequirements(template);
  const missing: string[] = [];
  if (
    requirements.headerTextVariable &&
    !values.headerText?.trim()
  ) {
    missing.push('header');
  }
  for (const field of requirements.buttonParams) {
    if (field.required && !values.buttonParams?.[field.index]?.trim()) {
      missing.push(`button:${field.index}`);
    }
  }
  return missing;
}
