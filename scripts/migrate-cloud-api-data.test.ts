import { describe, expect, it } from 'vitest'
import {
  buildRollbackSql,
  classifyTemplateRow,
  extractLegacyMediaId,
  isLegacyMediaUrl,
  isMediaHeaderMissingUrl,
  parseArgs,
  planTemplates,
  summarizeReport,
} from './migrate-cloud-api-data.mjs'

const BASE_ROW = {
  id: 'tpl-1',
  account_id: 'acct-1',
  name: 'promo',
  language: 'en_US',
  status: 'APPROVED',
  source: 'meta',
  header_type: 'none',
  header_media_url: null,
  meta_template_id: 'meta-1',
  quality_score: 'GREEN',
  rejection_reason: null,
  submission_error: null,
  last_submitted_at: '2026-01-01T00:00:00.000Z',
  header_handle: 'h-handle',
  sample_values: { body: ['Ann'] },
}

describe('parseArgs', () => {
  it('defaults to dry-run', () => {
    expect(parseArgs([])).toEqual({
      apply: false,
      json: false,
      help: false,
      dbUrl: null,
      rollbackFile: null,
    })
  })

  it('parses --apply, --json, --db-url and --rollback-file', () => {
    expect(
      parseArgs([
        '--apply',
        '--json',
        '--db-url=postgres://x/y',
        '--rollback-file=/tmp/rollback.sql',
      ]),
    ).toEqual({
      apply: true,
      json: true,
      help: false,
      dbUrl: 'postgres://x/y',
      rollbackFile: '/tmp/rollback.sql',
    })
  })

  it('rejects unknown flags', () => {
    expect(() => parseArgs(['--force'])).toThrow(/Unknown option/)
  })
})

describe('classifyTemplateRow', () => {
  it('converts APPROVED source=meta rows to the local contract', () => {
    expect(classifyTemplateRow(BASE_ROW)).toBe('convert')
  })

  it('archives non-APPROVED source=meta rows', () => {
    for (const status of ['DRAFT', 'PENDING', 'REJECTED', 'PAUSED', 'IN_APPEAL', 'PENDING_DELETION']) {
      expect(classifyTemplateRow({ ...BASE_ROW, status })).toBe('archive')
    }
  })

  it('skips already-archived DISABLED rows and local rows (idempotent)', () => {
    expect(classifyTemplateRow({ ...BASE_ROW, status: 'DISABLED' })).toBe('skip')
    expect(classifyTemplateRow({ ...BASE_ROW, source: 'local' })).toBe('skip')
  })
})

describe('planTemplates', () => {
  it('separates convert/archive and flags media headers without a URL', () => {
    const plan = planTemplates([
      BASE_ROW,
      { ...BASE_ROW, id: 'tpl-2', status: 'PENDING' },
      { ...BASE_ROW, id: 'tpl-3', status: 'DISABLED' },
      {
        ...BASE_ROW,
        id: 'tpl-4',
        header_type: 'image',
        header_media_url: null,
        header_handle: 'only-handle',
      },
      {
        ...BASE_ROW,
        id: 'tpl-5',
        header_type: 'video',
        header_media_url: 'https://cdn.example.com/v.mp4',
      },
    ])

    expect(plan.convert.map((r) => r.id)).toEqual(['tpl-1', 'tpl-4', 'tpl-5'])
    expect(plan.archive.map((r) => r.id)).toEqual(['tpl-2'])
    expect(plan.mediaHeaderMissingUrl.map((r) => r.id)).toEqual(['tpl-4'])
  })

  it('does not flag a text header or a media header with a URL', () => {
    expect(isMediaHeaderMissingUrl({ header_type: 'text', header_media_url: null })).toBe(false)
    expect(
      isMediaHeaderMissingUrl({
        header_type: 'document',
        header_media_url: 'https://cdn.example.com/a.pdf',
      }),
    ).toBe(false)
  })
})

describe('legacy media URL helpers', () => {
  it('recognizes only /api/whatsapp/media/<numeric id>', () => {
    expect(isLegacyMediaUrl('/api/whatsapp/media/123456')).toBe(true)
    expect(isLegacyMediaUrl('/api/media/chat-media/account-x/a.jpg')).toBe(false)
    expect(isLegacyMediaUrl(null)).toBe(false)
    expect(extractLegacyMediaId('/api/whatsapp/media/123456?x=1')).toBe('123456')
    expect(extractLegacyMediaId('/api/whatsapp/media/not-a-number')).toBeNull()
    expect(extractLegacyMediaId('/api/whatsapp/media/123/extra')).toBeNull()
  })
})

describe('buildRollbackSql', () => {
  it('restores captured config, template and flow event values in one transaction', () => {
    const sql = buildRollbackSql({
      generatedAt: '2027-01-01T00:00:00.000Z',
      configs: [{ account_id: 'acct-1', provider: 'cloud_api' }],
      convertedTemplates: [
        {
          id: 'tpl-1',
          meta_template_id: "meta'1",
          quality_score: 'GREEN',
          rejection_reason: null,
          submission_error: null,
          last_submitted_at: new Date('2026-01-01T00:00:00.000Z'),
          header_handle: null,
          sample_values: { body: ['Ann'] },
        },
      ],
      archivedTemplates: [{ id: 'tpl-2', status: 'PENDING' }],
      flowEventIds: ['evt-1', 'evt-2'],
    })

    expect(sql).toContain('BEGIN;')
    expect(sql).toContain('COMMIT;')
    expect(sql).toContain(
      "UPDATE public.whatsapp_config SET provider = 'cloud_api' WHERE account_id = 'acct-1';",
    )
    expect(sql).toContain("meta_template_id = 'meta''1'")
    expect(sql).toContain("last_submitted_at = '2026-01-01T00:00:00.000Z'")
    expect(sql).toContain("sample_values = '{\"body\":[\"Ann\"]}'::jsonb")
    expect(sql).toContain(
      "UPDATE public.message_templates SET status = 'PENDING' WHERE id = 'tpl-2';",
    )
    expect(sql).toContain(
      "UPDATE public.flow_run_events SET payload = payload - 'provider_message_id' WHERE id IN ('evt-1', 'evt-2');",
    )
  })
})

describe('summarizeReport', () => {
  it('renders dry-run counts, warnings and reports', () => {
    const text = summarizeReport({
      applied: false,
      database: 'postgres://user:***@db/x',
      configs: { planned: 1, updated: 0, accounts: [] },
      templates: {
        convert: 1,
        converted: 0,
        archive: 1,
        archived: 0,
        mediaHeaderMissingUrl: [
          { id: 'tpl-4', account_id: 'acct-1', name: 'promo', header_type: 'image' },
        ],
      },
      flowEvents: { planned: 2, updated: 0 },
      bsuidContacts: { total: 0, withCandidateMatch: 0, rows: [] },
      legacyMedia: {
        total: 1,
        withinRetention: 1,
        olderThanRetention: 0,
        withoutToken: 0,
        accounts: [
          {
            account_id: 'acct-1',
            total: 1,
            within_retention: 1,
            older_than_retention: 0,
            has_meta_token: true,
          },
        ],
      },
      rowCounts: { whatsapp_config: { before: 1, after: 1 } },
      verification: [],
    } as never)

    expect(text).toContain('DRY RUN (no writes)')
    expect(text).toContain('whatsapp_config.provider → baileys: 1 row(s)')
    expect(text).toContain('media-header templates converted without header_media_url')
    expect(text).toContain('tpl-4 (acct-1) promo [image]')
    expect(text).toContain('Dry run: nothing was written')
  })
})
