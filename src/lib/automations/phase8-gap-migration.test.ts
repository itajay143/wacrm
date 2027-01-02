import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const migrationsDir = join(process.cwd(), 'supabase', 'migrations')

const migrations = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(join(migrationsDir, name), 'utf8') }))

function latestFunctionBody(functionName: string): { name: string; body: string } {
  const header = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+(?:public\\.)?${functionName}\\s*\\(`,
    'i',
  )
  const latest = migrations.filter(({ sql }) => header.test(sql)).at(-1)
  if (!latest) throw new Error(`${functionName} is not defined in any migration`)
  const start = latest.sql.search(header)
  const bodyStart = latest.sql.indexOf('$$', start)
  const bodyEnd = latest.sql.indexOf('$$', bodyStart + 2)
  return { name: latest.name, body: latest.sql.slice(bodyStart + 2, bodyEnd) }
}

describe('Phase 8 gap-fix migration 083', () => {
  it('searches the WhatsApp identity columns in filter_contacts_by_tags', () => {
    const { body } = latestFunctionBody('filter_contacts_by_tags')
    for (const column of ['wa_username', 'wa_jid', 'wa_lid']) {
      expect(body).toContain(`c.${column} ILIKE`)
    }
    // Migration 097 dropped the obsolete Meta BSUID column.
    expect(body).not.toContain('wa_user_id')
  })

  it('counts bot sends as replies in the conversation times trigger', () => {
    const { name, body } = latestFunctionBody('track_conversation_message_times')
    expect(name).toBe('083_phase8_contact_and_reply_fixes.sql')
    expect(body).toMatch(/sender_type\s+IN\s*\('agent',\s*'bot'\)/i)
    expect(body).toMatch(/m\.sender_type\s+IN\s*\('agent',\s*'bot'\)/i)
    const sql = migrations.find((m) => m.name === name)!.sql
    expect(sql).toMatch(/UPDATE conversations c[\s\S]*sender_type IN \('agent', 'bot'\)/i)
  })

  it('replaces knowledge chunks atomically', () => {
    const { body } = latestFunctionBody('replace_ai_knowledge_chunks')
    const deleteAt = body.search(/DELETE\s+FROM\s+ai_knowledge_chunks/i)
    const insertAt = body.search(/INSERT\s+INTO\s+ai_knowledge_chunks/i)
    expect(deleteAt).toBeGreaterThanOrEqual(0)
    expect(insertAt).toBeGreaterThan(deleteAt)
  })

  it('sets REPLICA IDENTITY FULL for filtered realtime DELETE tables', () => {
    const sql = migrations.find((m) => m.name === '083_phase8_contact_and_reply_fixes.sql')!.sql
    expect(sql).toMatch(/ALTER TABLE message_reactions REPLICA IDENTITY FULL/i)
    expect(sql).toMatch(/ALTER TABLE member_presence REPLICA IDENTITY FULL/i)
  })

  it('parks awaiting-reply runs atomically with a unique per-contact index', () => {
    const { body } = latestFunctionBody('park_automation_reply_wait')
    expect(body).toMatch(/UPDATE\s+automation_pending_executions[\s\S]*status\s*=\s*'superseded'/i)
    expect(body).toMatch(/INSERT\s+INTO\s+automation_pending_executions/i)
    const sql = migrations.find((m) => m.name === '083_phase8_contact_and_reply_fixes.sql')!.sql
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_pending_awaiting_reply_per_contact/i,
    )
  })
})
