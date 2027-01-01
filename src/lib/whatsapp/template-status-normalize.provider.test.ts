import { describe, expect, it } from 'vitest';
import {
  LOCAL_TEMPLATE_STATUS,
  isLocalTemplateRow,
  normalizeStatusForProvider,
} from './template-status-normalize';

describe('template status helpers', () => {
  it('treats templates as active (APPROVED) for the only remaining provider', () => {
    expect(LOCAL_TEMPLATE_STATUS).toBe('APPROVED');
    expect(normalizeStatusForProvider('baileys', 'REJECTED')).toBe('APPROVED');
    expect(normalizeStatusForProvider('baileys', 'PENDING')).toBe('APPROVED');
    expect(normalizeStatusForProvider('baileys', '')).toBe('APPROVED');
    expect(normalizeStatusForProvider('cloud_api', 'PAUSED')).toBe('APPROVED');
  });

  it('detects local template rows by source', () => {
    expect(isLocalTemplateRow({ source: 'local' })).toBe(true);
    expect(isLocalTemplateRow({ source: 'meta' })).toBe(false);
    expect(isLocalTemplateRow({})).toBe(false);
    expect(isLocalTemplateRow(null)).toBe(false);
  });
});
