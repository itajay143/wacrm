#!/usr/bin/env node
// Local Postgres query-plan benchmark (Phase 23.4).
//
// Compares the hot list/pagination queries under the pre-098 index set
// and the current (migration 098) index set on a synthetic dataset.
// Everything runs inside one transaction and is rolled back, so it
// never leaves data or index changes behind.
//
// Usage:
//   BENCH_DB_URL=postgres://postgres@localhost:5432/wacrm_dev \
//     node scripts/bench-db.mjs [--runs=3] [--scale=1] [--json]
//
// The target database must already have every migration applied
// (including 098). RLS queries run as the `authenticated` role with a
// synthetic JWT claim, mirroring PostgREST; the rest run as the
// connection role (like the service-role worker/API).
import { Client } from 'pg'

const args = process.argv.slice(2)
const jsonOnly = args.includes('--json')
function numberFlag(name, fallback) {
  const raw = args.find((a) => a.startsWith(`--${name}=`))
  if (!raw) return fallback
  const value = Number(raw.slice(name.length + 3))
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}
const runs = numberFlag('runs', 3)
const scale = numberFlag('scale', 1)

const url = process.env.BENCH_DB_URL
if (!url) {
  console.error('BENCH_DB_URL is required (e.g. postgres://postgres@localhost:5432/wacrm_dev)')
  process.exit(2)
}

const ACCOUNTS = 20
const CONTACTS_PER_ACCOUNT = 2500 * scale
const CONVERSATIONS_PER_ACCOUNT = 2500 * scale
const MESSAGES_PER_CONVERSATION = 100
// Only the first 100 conversations of each account get messages, so the
// thread benchmark works on a realistic 100-message thread while the
// conversation table stays large enough for ordered pagination plans.
const MESSAGED_CONVERSATIONS_PER_ACCOUNT = 100
const BROADCASTS_PER_ACCOUNT = 500 * scale
const QUEUED_PER_ACCOUNT = 500 * scale

const CONTACTS = ACCOUNTS * CONTACTS_PER_ACCOUNT
const CONVERSATIONS = ACCOUNTS * CONVERSATIONS_PER_ACCOUNT
const MESSAGED_CONVERSATIONS = ACCOUNTS * MESSAGED_CONVERSATIONS_PER_ACCOUNT
const MESSAGES = MESSAGED_CONVERSATIONS * MESSAGES_PER_CONVERSATION
const BROADCASTS = ACCOUNTS * BROADCASTS_PER_ACCOUNT
const QUEUED = ACCOUNTS * QUEUED_PER_ACCOUNT

const uuid = (prefix, n) => `${prefix}-0000-0000-0000-${String(n).padStart(12, '0')}`
const conversation = (n) => uuid('30000000', n)

const CONV1 = conversation(1)
// Account + owner ids are assigned by the handle_new_user trigger, so
// they are resolved after seeding auth.users.
let ACCT1 = ''
let USER1 = ''

const NEW_INDEXES = {
  idx_messages_conversation_created_id:
    'CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id ON public.messages (conversation_id, created_at DESC, id DESC)',
  idx_conversations_account_created_id:
    'CREATE INDEX IF NOT EXISTS idx_conversations_account_created_id ON public.conversations (account_id, created_at DESC, id DESC)',
  idx_contacts_account_created_id:
    'CREATE INDEX IF NOT EXISTS idx_contacts_account_created_id ON public.contacts (account_id, created_at DESC, id DESC)',
  idx_broadcasts_account_created_id:
    'CREATE INDEX IF NOT EXISTS idx_broadcasts_account_created_id ON public.broadcasts (account_id, created_at DESC, id DESC)',
}

const OLD_INDEXES = {
  idx_messages_conversation:
    'CREATE INDEX IF NOT EXISTS idx_messages_conversation ON public.messages (conversation_id)',
  idx_messages_conversation_created:
    'CREATE INDEX IF NOT EXISTS idx_messages_conversation_created ON public.messages (conversation_id, created_at)',
  idx_conversations_account_created:
    'CREATE INDEX IF NOT EXISTS idx_conversations_account_created ON public.conversations (account_id, created_at)',
}

function buildQueries() {
  return [
  {
    name: 'messages_thread_api',
    role: 'postgres',
    sql: `SELECT * FROM messages WHERE conversation_id = '${CONV1}' ORDER BY created_at DESC, id DESC LIMIT 51`,
  },
  {
    name: 'messages_thread_keyset',
    role: 'postgres',
    sql: `SELECT * FROM messages WHERE conversation_id = '${CONV1}' AND (created_at, id) < ('2026-01-01T00:00:50Z'::timestamptz, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY created_at DESC, id DESC LIMIT 51`,
  },
  {
    name: 'messages_thread_rls',
    role: 'authenticated',
    sql: `SELECT * FROM messages WHERE conversation_id = '${CONV1}' ORDER BY created_at DESC, id DESC LIMIT 51`,
  },
  {
    name: 'api_v1_conversations',
    role: 'postgres',
    sql: `SELECT * FROM conversations WHERE account_id = '${ACCT1}' ORDER BY created_at DESC, id DESC LIMIT 51`,
  },
  {
    name: 'api_v1_contacts',
    role: 'postgres',
    sql: `SELECT * FROM contacts WHERE account_id = '${ACCT1}' ORDER BY created_at DESC, id DESC LIMIT 51`,
  },
  {
    name: 'inbox_conversations_rls',
    role: 'authenticated',
    sql: 'SELECT * FROM conversations ORDER BY last_message_at DESC',
  },
  {
    name: 'broadcasts_list_rls',
    role: 'authenticated',
    sql: 'SELECT * FROM broadcasts ORDER BY created_at DESC',
  },
  {
    name: 'contacts_page_rls',
    role: 'authenticated',
    sql: 'SELECT * FROM contacts ORDER BY created_at DESC LIMIT 25',
  },
  {
    name: 'inbox_conversations_rls_filtered',
    role: 'authenticated',
    sql: `SELECT * FROM conversations WHERE account_id = '${ACCT1}' ORDER BY last_message_at DESC`,
  },
  {
    name: 'broadcasts_list_rls_filtered',
    role: 'authenticated',
    sql: `SELECT * FROM broadcasts WHERE account_id = '${ACCT1}' ORDER BY created_at DESC`,
  },
  {
    name: 'contacts_page_rls_filtered',
    role: 'authenticated',
    sql: `SELECT * FROM contacts WHERE account_id = '${ACCT1}' ORDER BY created_at DESC LIMIT 25`,
  },
  {
    name: 'worker_claim_queue',
    role: 'postgres',
    write: true,
    sql: "SELECT * FROM claim_whatsapp_outbound_queue('bench-worker', 5, 60)",
  },
  ]
}

function planPath(node) {
  const parts = []
  const walk = (n) => {
    if (!n) return
    const type = n['Node Type']
    if (
      type === 'Sort' ||
      type === 'Incremental Sort' ||
      type === 'Limit' ||
      type === 'Seq Scan' ||
      type === 'Bitmap Heap Scan' ||
      type === 'Bitmap Index Scan' ||
      type === 'Index Scan' ||
      type === 'Index Only Scan' ||
      type === 'Function Scan' ||
      type === 'Update'
    ) {
      parts.push(type)
    }
    for (const child of n.Plans ?? []) walk(child)
  }
  walk(node)
  return parts.join(' > ')
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function seed(client) {
  await client.query(`
    INSERT INTO auth.users (id, email)
    SELECT ('00000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid,
           'bench' || i || '@example.test'
    FROM generate_series(1, ${ACCOUNTS}) i
  `)
  // handle_new_user() created one account + owner profile per user.
  const { rows: accountRows } = await client.query(
    `SELECT a.id AS account_id, a.owner_user_id AS user_id
     FROM public.accounts a
     WHERE a.owner_user_id IN (
       SELECT ('00000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid
       FROM generate_series(1, ${ACCOUNTS}) i
     )
     ORDER BY a.owner_user_id`
  )
  if (accountRows.length !== ACCOUNTS) {
    throw new Error(`expected ${ACCOUNTS} seeded accounts, got ${accountRows.length}`)
  }
  ACCT1 = accountRows[0].account_id
  USER1 = accountRows[0].user_id
  const mapping = accountRows
    .map((row, idx) => `(${idx + 1}, '${row.account_id}'::uuid, '${row.user_id}'::uuid)`)
    .join(', ')

  await client.query(`
    INSERT INTO public.contacts (id, user_id, account_id, phone, name, email, company, created_at)
    SELECT ('20000000-0000-0000-0000-' || lpad(k::text, 12, '0'))::uuid,
           a.user_id,
           a.account_id,
           '+1555' || lpad(k::text, 7, '0'),
           'Contact ' || k,
           'contact' || k || '@example.test',
           'Company ' || (k % 50),
           '2026-01-01'::timestamptz + (k * interval '1 second')
    FROM generate_series(1, ${CONTACTS}) k
    JOIN (VALUES ${mapping}) AS a(acct_idx, account_id, user_id)
      ON a.acct_idx = (((k - 1) / ${CONTACTS_PER_ACCOUNT}) + 1)
  `)
  await client.query(`
    INSERT INTO public.conversations (id, user_id, contact_id, account_id, status, last_message_at, created_at, updated_at)
    SELECT ('30000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid,
           a.user_id,
           ('20000000-0000-0000-0000-' || lpad(((a.acct_idx - 1) * ${CONTACTS_PER_ACCOUNT} + ((i - 1) % ${CONTACTS_PER_ACCOUNT}) + 1)::text, 12, '0'))::uuid,
           a.account_id,
           'open',
           '2026-01-01'::timestamptz + (i * interval '1 minute'),
           '2026-01-01'::timestamptz + (i * interval '1 minute'),
           '2026-01-01'::timestamptz + (i * interval '1 minute')
    FROM generate_series(1, ${CONVERSATIONS}) i
    JOIN (VALUES ${mapping}) AS a(acct_idx, account_id, user_id)
      ON a.acct_idx = (((i - 1) / ${CONVERSATIONS_PER_ACCOUNT}) + 1)
  `)
  // track_conversation_message_times updates each conversation once per
  // message; disable user triggers while seeding so the conversation
  // table stays compact (the whole transaction is rolled back anyway).
  await client.query('ALTER TABLE public.messages DISABLE TRIGGER USER')
  await client.query(`
    INSERT INTO public.messages (conversation_id, sender_type, content_type, content_text, status, created_at)
    SELECT ('30000000-0000-0000-0000-' || lpad((
             (((((g - 1) / ${MESSAGES_PER_CONVERSATION}) % ${ACCOUNTS}) * ${CONVERSATIONS_PER_ACCOUNT})
              + (((g - 1) / ${MESSAGES_PER_CONVERSATION}) / ${ACCOUNTS})
              + 1)
           )::text, 12, '0'))::uuid,
           CASE WHEN g % 2 = 0 THEN 'customer' ELSE 'agent' END,
           'text',
           'Bench message ' || g,
           'sent',
           '2026-01-01'::timestamptz + ((g - 1) * interval '1 second')
    FROM generate_series(1, ${MESSAGES}) g
  `)
  await client.query('ALTER TABLE public.messages ENABLE TRIGGER USER')
  await client.query(`
    INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status, created_at)
    SELECT a.user_id,
           a.account_id,
           'Broadcast ' || i,
           'bench_template',
           'draft',
           '2026-01-01'::timestamptz + (i * interval '1 minute')
    FROM generate_series(1, ${BROADCASTS}) i
    JOIN (VALUES ${mapping}) AS a(acct_idx, account_id, user_id)
      ON a.acct_idx = (((i - 1) / ${BROADCASTS_PER_ACCOUNT}) + 1)
  `)
  await client.query(`
    INSERT INTO public.whatsapp_outbound_queue (account_id, kind, payload, status, next_attempt_at, created_at)
    SELECT a.account_id,
           'text',
           '{"to":"+15550000000","text":"bench"}'::jsonb,
           'queued',
           '2026-01-01'::timestamptz + (i * interval '1 second'),
           '2026-01-01'::timestamptz + (i * interval '1 second')
    FROM generate_series(1, ${QUEUED}) i
    JOIN (VALUES ${mapping}) AS a(acct_idx, account_id, user_id)
      ON a.acct_idx = (((i - 1) / ${QUEUED_PER_ACCOUNT}) + 1)
  `)
  await client.query(
    'ANALYZE public.accounts, public.profiles, public.contacts, public.conversations, public.messages, public.broadcasts, public.whatsapp_outbound_queue'
  )
}

async function setIndexSet(client, kind) {
  const [toDrop, toCreate] =
    kind === 'before' ? [NEW_INDEXES, OLD_INDEXES] : [OLD_INDEXES, NEW_INDEXES]
  for (const name of Object.keys(toDrop)) {
    await client.query(`DROP INDEX IF EXISTS public.${name}`)
  }
  for (const sql of Object.values(toCreate)) await client.query(sql)
}

async function measure(client, query) {
  const executionTimes = []
  const planningTimes = []
  let last
  for (let i = 0; i < runs; i++) {
    if (query.role === 'authenticated') {
      await client.query('SET LOCAL ROLE authenticated')
      await client.query(
        `SET LOCAL request.jwt.claims = '{"sub":"${USER1}","role":"authenticated"}'`
      )
    }
    if (query.write) await client.query('SAVEPOINT bench_sp')
    const res = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`)
    if (query.write) await client.query('ROLLBACK TO SAVEPOINT bench_sp')
    if (query.role === 'authenticated') await client.query('RESET ROLE')
    const payload = res.rows[0]['QUERY PLAN'][0]
    executionTimes.push(Number(payload['Execution Time']))
    planningTimes.push(Number(payload['Planning Time']))
    last = payload
  }
  return {
    planningMs: Number(median(planningTimes).toFixed(3)),
    executionMs: Number(median(executionTimes).toFixed(3)),
    sharedHitBlocks: last['Shared Hit Blocks'] ?? null,
    sharedReadBlocks: last['Shared Read Blocks'] ?? null,
    rows: last.Plan?.['Actual Rows'] ?? null,
    plan: planPath(last.Plan),
  }
}

const client = new Client({ connectionString: url })
await client.connect()
try {
  await client.query('BEGIN')
  await seed(client)
  const results = []
  for (const variant of ['before', 'after']) {
    await setIndexSet(client, variant)
    for (const query of buildQueries()) {
      const measured = await measure(client, query)
      const existing = results.find((r) => r.query === query.name)
      if (existing) existing[variant] = measured
      else results.push({ query: query.name, role: query.role, [variant]: measured })
    }
  }
  await client.query('ROLLBACK')

  const payload = {
    generatedAt: new Date().toISOString(),
    runs,
    scale,
    dataset: {
      accounts: ACCOUNTS,
      contacts: CONTACTS,
      conversations: CONVERSATIONS,
      messages: MESSAGES,
      broadcasts: BROADCASTS,
      queuedOutbound: QUEUED,
    },
    results,
  }

  if (jsonOnly) {
    console.log(JSON.stringify(payload, null, 2))
  } else {
    console.log(
      `dataset: ${MESSAGES} messages, ${CONVERSATIONS} conversations, ${CONTACTS} contacts, ${BROADCASTS} broadcasts, ${QUEUED} queued outbound (median of ${runs} runs)`
    )
    console.log('')
    const pad = (s, n) => String(s).padEnd(n)
    console.log(
      `${pad('query', 26)} ${pad('before ms', 10)} ${pad('after ms', 10)} ${pad('speedup', 9)} plan`
    )
    for (const r of results) {
      const speedup = r.before.executionMs > 0 ? r.before.executionMs / r.after.executionMs : 0
      console.log(
        `${pad(r.query, 26)} ${pad(r.before.executionMs.toFixed(3), 10)} ${pad(r.after.executionMs.toFixed(3), 10)} ${pad(speedup.toFixed(2) + 'x', 9)} ${r.after.plan}`
      )
    }
  }
} catch (err) {
  try {
    await client.query('ROLLBACK')
  } catch {
    // connection already broken
  }
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
} finally {
  await client.end().catch(() => {})
}
