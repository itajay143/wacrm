import { describe, expect, it, vi } from 'vitest'
import {
  assertPreSchemaDropSchema,
  backfillLegacyMedia,
  buildLegacyMediaPath,
  buildMediaRollbackSql,
  classifyCandidate,
  extractLegacyMediaId,
  mimeToExtension,
  parseArgs,
  summarizeBackfill,
} from './backfill-legacy-media.mts'

describe('assertPreSchemaDropSchema', () => {
  it('allows the pre-091 schema with the access token column present', async () => {
    const db = { query: vi.fn(async () => ({ rows: [{ n: 1 }] })) }
    await expect(assertPreSchemaDropSchema(db)).resolves.toBeUndefined()
  })

  it('refuses a post-091 database with a clear message', async () => {
    const db = { query: vi.fn(async () => ({ rows: [{ n: 0 }] })) }
    await expect(assertPreSchemaDropSchema(db)).rejects.toThrow(
      /already been applied/,
    )
  })
})

describe('parseArgs', () => {
  it('defaults to dry-run and parses flags', () => {
    expect(parseArgs([]).apply).toBe(false)
    expect(
      parseArgs(['--apply', '--json', '--db-url=postgres://x/y', '--rollback-file=/tmp/r.sql']),
    ).toMatchObject({
      apply: true,
      json: true,
      dbUrl: 'postgres://x/y',
      rollbackFile: '/tmp/r.sql',
    })
    expect(() => parseArgs(['--nope'])).toThrow(/Unknown option/)
  })
})

describe('media helpers', () => {
  it('extracts numeric Meta media ids from legacy proxy URLs', () => {
    expect(extractLegacyMediaId('/api/whatsapp/media/987654')).toBe('987654')
    expect(extractLegacyMediaId('/api/whatsapp/media/987654?download=1')).toBe('987654')
    expect(extractLegacyMediaId('/api/whatsapp/media/abc')).toBeNull()
    expect(extractLegacyMediaId('/api/media/chat-media/account-1/a.jpg')).toBeNull()
    expect(extractLegacyMediaId(null)).toBeNull()
  })

  it('maps common MIME types to extensions and falls back to bin', () => {
    expect(mimeToExtension('image/jpeg')).toBe('jpg')
    expect(mimeToExtension('audio/ogg; codecs=opus')).toBe('ogg')
    expect(mimeToExtension('application/pdf')).toBe('pdf')
    expect(mimeToExtension('application/octet-stream')).toBe('bin')
    expect(mimeToExtension(undefined)).toBe('bin')
  })

  it('builds a stable account-scoped chat-media path', () => {
    expect(buildLegacyMediaPath('acct-1', '123456', 'image/png')).toBe(
      'account-acct-1/legacy-meta-123456.png',
    )
  })
})

describe('classifyCandidate', () => {
  const now = Date.parse('2027-01-01T00:00:00Z')

  it('skips malformed URLs and rows without a Meta token', () => {
    expect(
      classifyCandidate(
        { message_id: 'm1', media_url: '/api/whatsapp/media/abc', created_at: null, account_id: 'a', access_token: 'enc' },
        now,
      ),
    ).toEqual({ action: 'skip', reason: 'malformed_url' })
    expect(
      classifyCandidate(
        { message_id: 'm2', media_url: '/api/whatsapp/media/123', created_at: null, account_id: 'a', access_token: null },
        now,
      ),
    ).toEqual({ action: 'skip', reason: 'no_meta_token' })
  })

  it('distinguishes fresh media from rows past Meta retention', () => {
    expect(
      classifyCandidate(
        {
          message_id: 'm3',
          media_url: '/api/whatsapp/media/123',
          created_at: '2026-12-20T00:00:00Z',
          account_id: 'a',
          access_token: 'enc',
        },
        now,
      ),
    ).toEqual({ action: 'attempt', mediaId: '123', reason: 'within_retention' })
    expect(
      classifyCandidate(
        {
          message_id: 'm4',
          media_url: '/api/whatsapp/media/124',
          created_at: '2026-10-01T00:00:00Z',
          account_id: 'a',
          access_token: 'enc',
        },
        now,
      ),
    ).toEqual({ action: 'attempt', mediaId: '124', reason: 'likely_expired' })
  })
})

function fakeDb(rows: Record<string, unknown>[], templateRows: Record<string, unknown>[] = []) {
  const updates: { text: string; values: unknown[] }[] = []
  const templateUpdates: { text: string; values: unknown[] }[] = []
  const query = vi.fn(async (text: string, values?: unknown[]) => {
    if (text.startsWith('SELECT m.id')) return { rows, rowCount: rows.length }
    if (text.startsWith('SELECT t.id AS template_id')) {
      return { rows: templateRows, rowCount: templateRows.length }
    }
    if (text.startsWith('UPDATE public.messages')) {
      updates.push({ text, values: values ?? [] })
      return { rows: [], rowCount: 1 }
    }
    if (text.startsWith('UPDATE public.message_templates')) {
      templateUpdates.push({ text, values: values ?? [] })
      return { rows: [], rowCount: 1 }
    }
    if (text.startsWith('SELECT COUNT(*)')) {
      return { rows: [{ n: 0 }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  })
  return { db: { query }, query, updates, templateUpdates }
}

describe('backfillLegacyMedia', () => {
  const ROWS = [
    {
      message_id: 'm1',
      media_url: '/api/whatsapp/media/111',
      created_at: '2026-12-30T00:00:00Z',
      account_id: 'acct-1',
      access_token: 'enc-1',
    },
    {
      message_id: 'm2',
      media_url: '/api/whatsapp/media/222',
      created_at: '2026-12-30T00:00:00Z',
      account_id: 'acct-1',
      access_token: 'enc-1',
    },
  ]

  it('dry-run reports counts without downloading, uploading or updating', async () => {
    const { db, query } = fakeDb(ROWS)
    const fetchMedia = vi.fn()
    const upload = vi.fn()

    const report = await backfillLegacyMedia({
      db,
      storage: { upload },
      decryptToken: (c) => `plain-${c}`,
      fetchMedia,
      apply: false,
      nowMs: Date.parse('2027-01-01T00:00:00Z'),
    })

    expect(report.totalLegacyRows).toBe(2)
    expect(report.attempted).toBe(2)
    expect(report.backfilled).toBe(0)
    expect(fetchMedia).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledTimes(2)
    expect(report.accounts).toEqual([
      { account_id: 'acct-1', total: 2, within_retention: 2, older_than_retention: 0, has_token: true },
    ])
  })

  it('apply downloads, uploads with a stable path, and rewrites media_url in one transaction', async () => {
    const { db, query, updates } = fakeDb(ROWS)
    const fetchMedia = vi.fn(async ({ mediaId }: { mediaId: string }) => ({
      mimeType: mediaId === '111' ? 'image/jpeg' : 'application/pdf',
      bytes: new Uint8Array([1, 2, 3]),
    }))
    const upload = vi.fn(async () => ({ error: null }))

    const report = await backfillLegacyMedia({
      db,
      storage: { upload },
      decryptToken: (c) => `plain-${c}`,
      fetchMedia,
      apply: true,
      nowMs: Date.parse('2027-01-01T00:00:00Z'),
    })

    expect(fetchMedia).toHaveBeenCalledWith({
      mediaId: '111',
      accessToken: 'plain-enc-1',
      maxBytes: 16 * 1024 * 1024,
    })
    expect(upload).toHaveBeenCalledWith(
      'account-acct-1/legacy-meta-111.jpg',
      new Uint8Array([1, 2, 3]),
      { contentType: 'image/jpeg', upsert: true },
    )
    expect(upload).toHaveBeenCalledWith(
      'account-acct-1/legacy-meta-222.pdf',
      expect.any(Uint8Array),
      { contentType: 'application/pdf', upsert: true },
    )
    expect(report.backfilled).toBe(2)
    expect(report.updates).toEqual([
      {
        message_id: 'm1',
        old_url: '/api/whatsapp/media/111',
        new_url: '/api/media/chat-media/account-acct-1/legacy-meta-111.jpg',
      },
      {
        message_id: 'm2',
        old_url: '/api/whatsapp/media/222',
        new_url: '/api/media/chat-media/account-acct-1/legacy-meta-222.pdf',
      },
    ])
    expect(query.mock.calls.some(([sql]) => sql === 'BEGIN')).toBe(true)
    expect(query.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(true)
    expect(updates).toHaveLength(2)
    expect(report.remainingLegacyRows).toBe(0)
  })

  it('skips rows whose token cannot be decrypted and reports them', async () => {
    const { db, updates } = fakeDb([ROWS[0]])
    const report = await backfillLegacyMedia({
      db,
      storage: { upload: vi.fn() },
      decryptToken: () => {
        throw new Error('bad key')
      },
      fetchMedia: vi.fn(),
      apply: true,
      nowMs: Date.parse('2027-01-01T00:00:00Z'),
    })

    expect(report.skipped.decryptFailed).toBe(1)
    expect(report.errors[0].reason).toContain('decrypt_failed')
    expect(updates).toHaveLength(0)
  })

  const TEMPLATE_ROWS = [
    {
      template_id: 't1',
      account_id: 'acct-1',
      name: 'promo',
      header_media_url: '/api/whatsapp/media/111',
      created_at: '2026-12-30T00:00:00Z',
      access_token: 'enc-1',
    },
    {
      template_id: 't2',
      account_id: 'acct-1',
      name: 'no_token',
      header_media_url: '/api/whatsapp/media/333',
      created_at: '2026-12-30T00:00:00Z',
      access_token: null,
    },
  ]

  it('dry-run reports legacy template media rows without network calls', async () => {
    const { db, query } = fakeDb([], TEMPLATE_ROWS)
    const fetchMedia = vi.fn()
    const upload = vi.fn()

    const report = await backfillLegacyMedia({
      db,
      storage: { upload },
      decryptToken: (c) => `plain-${c}`,
      fetchMedia,
      apply: false,
      nowMs: Date.parse('2027-01-01T00:00:00Z'),
    })

    expect(report.totalLegacyTemplateRows).toBe(2)
    expect(report.templateAttempted).toBe(1)
    expect(report.skipped.noMetaToken).toBe(1)
    expect(report.templatesBackfilled).toBe(0)
    expect(fetchMedia).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('apply backfills template header media, reusing one download/upload per media id', async () => {
    const { db, query, updates, templateUpdates } = fakeDb(ROWS, TEMPLATE_ROWS)
    const fetchMedia = vi.fn(async ({ mediaId }: { mediaId: string }) => ({
      mimeType: 'image/jpeg',
      bytes: new Uint8Array([mediaId.length]),
    }))
    const upload = vi.fn(async () => ({ error: null }))

    const report = await backfillLegacyMedia({
      db,
      storage: { upload },
      decryptToken: (c) => `plain-${c}`,
      fetchMedia,
      apply: true,
      nowMs: Date.parse('2027-01-01T00:00:00Z'),
    })

    // media 111 is referenced by message m1 and template t1
    expect(fetchMedia).toHaveBeenCalledTimes(2)
    expect(upload).toHaveBeenCalledTimes(2)
    expect(report.backfilled).toBe(2)
    expect(report.templatesBackfilled).toBe(1)
    expect(report.templateUpdates).toEqual([
      {
        template_id: 't1',
        old_url: '/api/whatsapp/media/111',
        new_url: '/api/media/chat-media/account-acct-1/legacy-meta-111.jpg',
      },
    ])
    expect(updates).toHaveLength(2)
    expect(templateUpdates).toHaveLength(1)
    expect(templateUpdates[0].text).toContain('UPDATE public.message_templates SET header_media_url = $1')
    expect(templateUpdates[0].values).toEqual([
      '/api/media/chat-media/account-acct-1/legacy-meta-111.jpg',
      't1',
      '/api/whatsapp/media/111',
    ])
    expect(query.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1)
    expect(query.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1)
    expect(report.remainingLegacyRows).toBe(0)
    expect(report.remainingLegacyTemplateRows).toBe(0)
  })

  it('records template download failures without aborting message rows', async () => {
    const { db } = fakeDb(ROWS, TEMPLATE_ROWS)
    const fetchMedia = vi.fn(async ({ mediaId }: { mediaId: string }) => {
      if (mediaId === '111') throw new Error('Media fetch failed: 404')
      return { mimeType: 'image/jpeg', bytes: new Uint8Array([1]) }
    })
    const report = await backfillLegacyMedia({
      db,
      storage: { upload: vi.fn(async () => ({ error: null })) },
      decryptToken: (c) => c,
      fetchMedia,
      apply: true,
      nowMs: Date.parse('2027-01-01T00:00:00Z'),
    })

    expect(report.failed).toBe(2)
    expect(report.backfilled).toBe(1)
    expect(report.templatesBackfilled).toBe(0)
    expect(report.errors[0]).toMatchObject({
      message_id: 'm1',
      template_id: null,
      media_id: '111',
      reason: 'Media fetch failed: 404',
    })
    // t1 shares media 111 with m1, so the cached failure applies to it too
    expect(report.errors[1]).toMatchObject({
      message_id: null,
      template_id: 't1',
      media_id: '111',
    })
  })

  it('records too-large media and download failures without aborting other rows', async () => {
    const { db } = fakeDb(ROWS)
    const fetchMedia = vi.fn(async ({ mediaId }: { mediaId: string }) => {
      if (mediaId === '111') {
        const err = new Error('Media exceeds 16777216 bytes') as Error & { code?: string }
        err.code = 'too_large'
        throw err
      }
      throw new Error('Media fetch failed: 404')
    })
    const report = await backfillLegacyMedia({
      db,
      storage: { upload: vi.fn() },
      decryptToken: (c) => c,
      fetchMedia,
      apply: true,
      nowMs: Date.parse('2027-01-01T00:00:00Z'),
    })

    expect(report.tooLarge).toBe(1)
    expect(report.failed).toBe(1)
    expect(report.backfilled).toBe(0)
  })
})

describe('rollback and summary', () => {
  it('builds rollback SQL restoring old media URLs', () => {
    const sql = buildMediaRollbackSql(
      [
        {
          message_id: 'm1',
          old_url: '/api/whatsapp/media/111',
          new_url: '/api/media/chat-media/account-acct-1/legacy-meta-111.jpg',
        },
      ],
      '2027-01-01T00:00:00.000Z',
    )
    expect(sql).toContain('BEGIN;')
    expect(sql).toContain(
      "UPDATE public.messages SET media_url = '/api/whatsapp/media/111' WHERE id = 'm1' AND media_url = '/api/media/chat-media/account-acct-1/legacy-meta-111.jpg';",
    )
    expect(sql).toContain('COMMIT;')
  })

  it('includes template header media updates in rollback SQL', () => {
    const sql = buildMediaRollbackSql(
      [],
      '2027-01-01T00:00:00.000Z',
      [
        {
          template_id: 't1',
          old_url: '/api/whatsapp/media/111',
          new_url: '/api/media/chat-media/account-acct-1/legacy-meta-111.jpg',
        },
      ],
    )
    expect(sql).toContain(
      "UPDATE public.message_templates SET header_media_url = '/api/whatsapp/media/111' WHERE id = 't1' AND header_media_url = '/api/media/chat-media/account-acct-1/legacy-meta-111.jpg';",
    )
  })

  it('summarizes dry-run vs applied output', () => {
    const report = {
      applied: false,
      generatedAt: '2027-01-01T00:00:00.000Z',
      totalLegacyRows: 1,
      attempted: 1,
      backfilled: 0,
      skipped: { malformedUrl: 0, noMetaToken: 0, decryptFailed: 0 },
      failed: 0,
      tooLarge: 0,
      uploadFailed: 0,
      remainingLegacyRows: 1,
      totalLegacyTemplateRows: 1,
      templateAttempted: 1,
      templatesBackfilled: 0,
      remainingLegacyTemplateRows: 1,
      accounts: [
        { account_id: 'acct-1', total: 1, within_retention: 1, older_than_retention: 0, has_token: true },
      ],
      errors: [],
      updates: [],
      templateUpdates: [],
    }
    expect(summarizeBackfill(report)).toContain('DRY RUN (no writes)')
    expect(summarizeBackfill(report)).toContain(
      'Legacy template media rows: 1 (attempted=1, backfilled=0, remaining=1)',
    )
    expect(summarizeBackfill(report)).toContain('account acct-1'.replace('account ', '') + ': total=1') // sanity
    expect(summarizeBackfill(report)).toContain('Dry run: nothing was downloaded')
  })
})
