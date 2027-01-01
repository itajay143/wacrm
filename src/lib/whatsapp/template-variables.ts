/**
 * Pure template variable helpers and limits.
 *
 * Shared by `template-validators.ts`, `template-body.ts`,
 * `template-render.ts` and the worker. Kept free of i18n / Next / app
 * imports so the worker bundle never pulls the message catalogue.
 */

export const TEMPLATE_LIMITS = {
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
  buttonTextMaxLength: 25,
  maxButtonsTotal: 10,
  maxUrlButtons: 2,
  maxPhoneButtons: 1,
  maxCopyCodeButtons: 1,
  /** Meta: lowercase a-z, digits, underscore. Up to 512 chars. */
  nameRegex: /^[a-z0-9_]{1,512}$/,
} as const

/**
 * Extract sorted, deduplicated {{N}} indices from a string. Returns
 * `[1, 2, 4]` for `"Hi {{1}} {{2}}, item {{4}}"`.
 */
export function extractVariableIndices(text: string): number[] {
  const matches = text.matchAll(/\{\{(\d+)\}\}/g)
  const set = new Set<number>()
  for (const m of matches) {
    const n = Number(m[1])
    if (Number.isFinite(n) && n >= 1) set.add(n)
  }
  return [...set].sort((a, b) => a - b)
}

/** True for a NAMED template variable key (`customer_name`, not `1`). */
export function isNamedVariable(key: string): boolean {
  return !/^\d+$/.test(key)
}

/**
 * Variable keys a template text needs values for, in the order send-time
 * values are matched to them. Handles both of Meta's parameter formats:
 *
 *   - POSITIONAL `{{1}}`, `{{2}}` → `["1", "2"]` (numeric order)
 *   - NAMED `{{customer_name}}` → `["customer_name"]`. Meta's template
 *     editor creates these by default now. Sorted by name, matching how
 *     broadcasts and automations order their per-key values; Meta pairs
 *     named values by `parameter_name`, not position.
 *
 * A template uses one format or the other, never both.
 */
export function extractTemplateVariables(text: string): string[] {
  const keys = new Set<string>()
  for (const m of text.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) keys.add(m[1])
  const all = [...keys]
  if (all.length > 0 && all.every((k) => /^\d+$/.test(k))) {
    return extractVariableIndices(text).map(String)
  }
  return all.filter((k) => isNamedVariable(k)).sort((a, b) => a.localeCompare(b))
}
