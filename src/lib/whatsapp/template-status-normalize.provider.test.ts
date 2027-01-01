import { describe, expect, it } from 'vitest';
import { isLocalTemplateRow, LOCAL_TEMPLATE_STATUS } from './template-status-normalize';

describe('local template status', () => {
  it('saves local templates as APPROVED', () => {
    expect(LOCAL_TEMPLATE_STATUS).toBe('APPROVED');
  });

  it('identifies local template rows', () => {
    expect(isLocalTemplateRow({ source: 'local' })).toBe(true);
    expect(isLocalTemplateRow({ source: 'meta' })).toBe(false);
    expect(isLocalTemplateRow({})).toBe(false);
    expect(isLocalTemplateRow(null)).toBe(false);
  });
});
