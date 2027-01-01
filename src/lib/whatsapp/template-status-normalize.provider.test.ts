import { describe, expect, it } from 'vitest';
import {
  LOCAL_TEMPLATE_STATUS,
  isLocalTemplateRow,
  normalizeStatusForProvider,
} from './template-status-normalize';
import { normalizeStatus } from './template-status-meta';

describe('provider-aware template status helpers', () => {
  it('treats local templates as active (APPROVED)', () => {
    expect(LOCAL_TEMPLATE_STATUS).toBe('APPROVED');
    expect(normalizeStatusForProvider('baileys', 'REJECTED')).toBe('APPROVED');
    expect(normalizeStatusForProvider('baileys', 'PENDING')).toBe('APPROVED');
    expect(normalizeStatusForProvider('baileys', '')).toBe('APPROVED');
  });

  it('keeps Meta status normalization identical for cloud_api', () => {
    expect(normalizeStatusForProvider('cloud_api', 'PENDING_REVIEW')).toBe(
      normalizeStatus('PENDING_REVIEW'),
    );
    expect(normalizeStatusForProvider('cloud_api', 'APPROVED')).toBe(
      'APPROVED',
    );
    expect(normalizeStatusForProvider('cloud_api', 'PAUSED')).toBe('PAUSED');
  });

  it('detects local template rows by source', () => {
    expect(isLocalTemplateRow({ source: 'local' })).toBe(true);
    expect(isLocalTemplateRow({ source: 'meta' })).toBe(false);
    expect(isLocalTemplateRow({})).toBe(false);
    expect(isLocalTemplateRow(null)).toBe(false);
  });
});
