import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  dispatchInboundToFlows: vi.fn(),
  resumeAwaitingReply: vi.fn(),
  runAutomationsForTrigger: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  flagBroadcastReply: vi.fn(),
  state: {
    contacts: [] as Row[],
    identities: [] as Row[],
    lidMappings: [] as Row[],
    conversations: [] as Row[],
    messages: [] as Row[],
    rpcs: [] as { name: string; args: Record<string, unknown> }[],
    merges: [] as { accountId: string; survivorId: string; loserId: string }[],
    failMerge: false,
  },
}))

vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
  resumeAwaitingReply: h.resumeAwaitingReply,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))
vi.mock('./message-status-sync', () => ({
  applyMessageStatus: vi.fn(),
}))
vi.mock('./broadcast-recipient-webhook', () => ({
  applyBroadcastRecipientStatus: vi.fn(),
  flagBroadcastReply: h.flagBroadcastReply,
}))

import { processInboundEvent } from './inbound-pipeline'
import type { NormalizedInboundMessageEvent } from './events'
import { normalizePhone } from './phone-utils'

const PN = '15551230000@s.whatsapp.net'
const LID = '123456789012345@lid'

function createDb(): SupabaseClient {
  const tableRows = (table: string): Row[] => {
    switch (table) {
      case 'contacts':
        return h.state.contacts
      case 'contact_identities':
        return h.state.identities
      case 'contact_lid_mappings':
        return h.state.lidMappings
      case 'conversations':
        return h.state.conversations
      case 'messages':
        return h.state.messages
      default:
        throw new Error(`unexpected table: ${table}`)
    }
  }

  function builder(table: string) {
    const rows = tableRows(table)
    let op:
      | { kind: 'select' }
      | { kind: 'update'; patch: Row }
      | { kind: 'insert'; rows: Row[] }
      | { kind: 'upsert'; rows: Row[]; opts: Record<string, unknown> }
      | { kind: 'delete' } = { kind: 'select' }
    const filters: Array<(row: Row) => boolean> = []
    let orderSpec: { col: string; ascending: boolean } | null = null
    let limitN: number | null = null
    let returning = false

    const valueOf = (row: Row, col: string) => {
      if (col === 'phone_normalized' && row[col] === undefined) {
        return normalizePhone(String(row.phone ?? ''))
      }
      return row[col]
    }

    const applyFilters = (source: Row[]) => {
      let out = source.filter((r) => filters.every((f) => f(r)))
      if (orderSpec) {
        const { col, ascending } = orderSpec
        out = [...out].sort((a, b) => {
          const av = String(a[col] ?? '')
          const bv = String(b[col] ?? '')
          return ascending ? av.localeCompare(bv) : bv.localeCompare(av)
        })
      }
      if (limitN !== null) out = out.slice(0, limitN)
      return out
    }

    const run = async (): Promise<{ data: Row[] | null; error: null }> => {
      if (op.kind === 'select') {
        return { data: applyFilters(rows).map((r) => ({ ...r })), error: null }
      }
      if (op.kind === 'update') {
        const matched = applyFilters(rows)
        for (const r of matched) Object.assign(r, op.patch)
        return {
          data: returning ? matched.map((r) => ({ ...r })) : null,
          error: null,
        }
      }
      if (op.kind === 'insert') {
        const inserted = op.rows.map((r) => ({
          id: `${table}-${rows.length + 1}`,
          ...r,
        }))
        rows.push(...inserted)
        return {
          data: returning ? inserted.map((r) => ({ ...r })) : null,
          error: null,
        }
      }
      if (op.kind === 'upsert') {
        const inserted: Row[] = []
        for (const r of op.rows) {
          if (table === 'messages') {
            const dup = rows.find(
              (x) =>
                x.conversation_id === r.conversation_id &&
                x.message_id === r.message_id
            )
            if (dup) continue
            const row = { id: `msg-${rows.length + 1}`, ...r }
            rows.push(row)
            inserted.push(row)
            continue
          }
          if (table === 'contact_identities') {
            const dup = rows.find(
              (x) =>
                x.account_id === r.account_id &&
                x.kind === r.kind &&
                x.value === r.value
            )
            if (dup) {
              if (!op.opts.ignoreDuplicates) Object.assign(dup, r)
              continue
            }
            rows.push({ ...r })
            inserted.push(r)
            continue
          }
          rows.push({ ...r })
          inserted.push(r)
        }
        return {
          data: returning ? inserted.map((r) => ({ ...r })) : null,
          error: null,
        }
      }
      return { data: null, error: null }
    }

    const b: Record<string, unknown> = {
      select: () => {
        returning = true
        return b
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => valueOf(r, col) === val)
        return b
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(valueOf(r, col)))
        return b
      },
      ilike: (col: string, pattern: string) => {
        const needle = pattern.replace(/%/g, '').toLowerCase()
        filters.push((r) =>
          String(valueOf(r, col) ?? '')
            .toLowerCase()
            .includes(needle)
        )
        return b
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => (r[col] ?? null) === val)
        return b
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderSpec = { col, ascending: opts?.ascending !== false }
        return b
      },
      limit: (n: number) => {
        limitN = n
        return b
      },
      maybeSingle: async () => {
        const res = await run()
        return { data: res.data?.[0] ?? null, error: null }
      },
      single: async () => {
        const res = await run()
        return { data: res.data?.[0] ?? null, error: null }
      },
      update: (patch: Row) => {
        op = { kind: 'update', patch }
        return b
      },
      insert: (input: Row | Row[]) => {
        op = { kind: 'insert', rows: Array.isArray(input) ? input : [input] }
        return b
      },
      upsert: (input: Row | Row[], opts: Record<string, unknown> = {}) => {
        op = {
          kind: 'upsert',
          rows: Array.isArray(input) ? input : [input],
          opts,
        }
        return b
      },
      delete: () => {
        op = { kind: 'delete' }
        return b
      },
      then: (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown
      ) => run().then(resolve, reject),
    }
    return b
  }

  return {
    from: (table: string) => builder(table),
    rpc: async (name: string, args: Record<string, unknown> = {}) => {
      h.state.rpcs.push({ name, args })
      if (name === 'record_contact_lid_mapping') {
        const accountId = String(args.p_account_id ?? '')
        const lid = String(args.p_lid ?? '')
        const pn = String(args.p_pn ?? '')
        const phone = pn.split('@')[0] ?? ''
        const existing = h.state.lidMappings.find(
          (m) => m.account_id === accountId && (m.lid === lid || m.pn === pn)
        )
        if (existing) {
          existing.lid = lid
          existing.pn = pn
          existing.phone = phone
        } else {
          h.state.lidMappings.push({ account_id: accountId, lid, pn, phone })
        }
        return { data: true, error: null }
      }
      if (name === 'merge_contacts') {
        const accountId = String(args.p_account_id ?? '')
        const survivorId = String(args.p_survivor_id ?? '')
        const loserId = String(args.p_loser_id ?? '')
        if (h.state.failMerge) {
          return { data: null, error: { message: 'merge_contacts failed' } }
        }
        const survivor = h.state.contacts.find(
          (c) => c.id === survivorId && c.account_id === accountId
        )
        const loser = h.state.contacts.find(
          (c) => c.id === loserId && c.account_id === accountId
        )
        if (!survivor || !loser) {
          return { data: null, error: { message: 'contact not found' } }
        }
        for (const [key, value] of Object.entries(loser)) {
          if (key === 'id' || key === 'created_at') continue
          if (
            (survivor[key] === null ||
              survivor[key] === undefined ||
              survivor[key] === '') &&
            value !== null &&
            value !== undefined &&
            value !== ''
          ) {
            survivor[key] = value
          }
        }
        for (const conv of h.state.conversations) {
          if (conv.account_id === accountId && conv.contact_id === loserId) {
            conv.contact_id = survivorId
          }
        }
        for (const ident of h.state.identities) {
          if (ident.account_id === accountId && ident.contact_id === loserId) {
            ident.contact_id = survivorId
          }
        }
        h.state.contacts = h.state.contacts.filter((c) => c !== loser)
        h.state.merges.push({ accountId, survivorId, loserId })
        return {
          data: { merged: true, survivor_id: survivorId, loser_id: loserId },
          error: null,
        }
      }
      return { data: null, error: null }
    },
  } as unknown as SupabaseClient
}

function legacyContact(): Row {
  return {
    id: 'contact-legacy',
    account_id: 'acc-1',
    user_id: 'user-1',
    phone: '15551230000',
    name: 'Ada',
    wa_user_id: null,
    wa_parent_user_id: null,
    wa_username: null,
    wa_jid: null,
    wa_lid: null,
    created_at: '2026-01-01T00:00:00.000Z',
  }
}

function conversation(
  id: string,
  contactId: string,
  accountId = 'acc-1',
  createdAt = '2026-01-01T00:00:00.000Z'
): Row {
  return {
    id,
    account_id: accountId,
    contact_id: contactId,
    status: 'open',
    first_inbound_at: '2026-01-01T00:00:00.000Z',
    created_at: createdAt,
  }
}

function event(
  overrides: Partial<NormalizedInboundMessageEvent> = {}
): NormalizedInboundMessageEvent {
  return {
    kind: 'message',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'user-1',
    providerMessageId: 'msg-1',
    providerMessageKey: { remoteJid: LID, id: 'msg-1', fromMe: false },
    timestamp: 1700000000,
    rawType: 'text',
    contentType: 'text',
    identity: {
      phone: '',
      waUserId: null,
      waParentUserId: null,
      waUsername: null,
      name: 'Ada',
      jid: null,
      lid: LID,
    },
    contentText: 'hello',
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.state.contacts = []
  h.state.identities = []
  h.state.lidMappings = []
  h.state.conversations = []
  h.state.messages = []
  h.state.rpcs = []
  h.state.merges = []
  h.state.failMerge = false
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.resumeAwaitingReply.mockResolvedValue(false)
  h.runAutomationsForTrigger.mockResolvedValue(undefined)
  h.dispatchInboundToAiReply.mockResolvedValue(undefined)
  h.dispatchWebhookEvent.mockResolvedValue(undefined)
  h.flagBroadcastReply.mockResolvedValue('skipped')
})

describe('inbound pipeline: contact identity resolution', () => {
  it('enriches a LID-only delivery from a persisted mapping and backfills the legacy phone contact', async () => {
    h.state.contacts = [legacyContact()]
    h.state.lidMappings = [
      { account_id: 'acc-1', lid: LID, pn: PN, phone: '15551230000' },
    ]
    h.state.conversations = [conversation('conv-legacy', 'contact-legacy')]

    await processInboundEvent(createDb(), event())

    expect(h.state.contacts).toHaveLength(1)
    expect(h.state.contacts[0]).toMatchObject({
      id: 'contact-legacy',
      phone: '15551230000',
      wa_jid: PN,
      wa_lid: LID,
    })
    expect(h.state.messages).toHaveLength(1)
    expect(h.state.messages[0].conversation_id).toBe('conv-legacy')
    expect(h.state.merges).toEqual([])
    expect(h.state.rpcs.map((r) => r.name)).toEqual([
      'record_contact_lid_mapping',
      'bump_conversation_on_inbound',
    ])
    const aliases = h.state.identities.map((i) => `${i.kind}:${i.value}`)
    expect(aliases).toContain(`lid:${LID}`)
    expect(aliases).toContain(`jid:${PN}`)
    expect(aliases).toContain('phone:15551230000')
  })

  it('auto-merges a legacy phone contact and a Baileys LID contact into the oldest row', async () => {
    h.state.contacts = [
      legacyContact(),
      {
        id: 'contact-lid',
        account_id: 'acc-1',
        user_id: 'user-1',
        phone: '',
        name: 'Ada',
        wa_user_id: null,
        wa_parent_user_id: null,
        wa_username: null,
        wa_jid: null,
        wa_lid: LID,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ]
    h.state.conversations = [
      conversation('conv-legacy', 'contact-legacy'),
      conversation(
        'conv-lid',
        'contact-lid',
        'acc-1',
        '2026-01-02T00:00:00.000Z'
      ),
    ]

    await processInboundEvent(
      createDb(),
      event({
        identity: {
          phone: '15551230000',
          waUserId: null,
          waParentUserId: null,
          waUsername: null,
          name: 'Ada',
          jid: PN,
          lid: LID,
        },
      })
    )

    expect(h.state.merges).toEqual([
      {
        accountId: 'acc-1',
        survivorId: 'contact-legacy',
        loserId: 'contact-lid',
      },
    ])
    expect(h.state.contacts.map((c) => c.id)).toEqual(['contact-legacy'])
    expect(h.state.contacts[0]).toMatchObject({
      phone: '15551230000',
      wa_jid: PN,
      wa_lid: LID,
    })
    expect(h.state.messages).toHaveLength(1)
    expect(h.state.messages[0].conversation_id).toBe('conv-legacy')
    expect(h.state.rpcs.map((r) => r.name)).toEqual([
      'record_contact_lid_mapping',
      'merge_contacts',
      'bump_conversation_on_inbound',
    ])
    expect(h.state.lidMappings).toEqual([
      { account_id: 'acc-1', lid: LID, pn: PN, phone: '15551230000' },
    ])
    expect(
      h.state.identities.filter((i) => i.contact_id === 'contact-lid')
    ).toHaveLength(0)
    const survivorAliases = h.state.identities
      .filter((i) => i.contact_id === 'contact-legacy')
      .map((i) => `${i.kind}:${i.value}`)
    expect(survivorAliases).toContain(`lid:${LID}`)
    expect(survivorAliases).toContain(`jid:${PN}`)
    expect(survivorAliases).toContain('phone:15551230000')
  })

  it('keeps processing on the oldest contact when merge_contacts fails', async () => {
    h.state.contacts = [
      legacyContact(),
      {
        id: 'contact-lid',
        account_id: 'acc-1',
        user_id: 'user-1',
        phone: '',
        name: 'Ada',
        wa_jid: null,
        wa_lid: LID,
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ]
    h.state.conversations = [
      conversation('conv-legacy', 'contact-legacy'),
      conversation(
        'conv-lid',
        'contact-lid',
        'acc-1',
        '2026-01-02T00:00:00.000Z'
      ),
    ]
    h.state.failMerge = true

    await processInboundEvent(
      createDb(),
      event({
        identity: {
          phone: '15551230000',
          waUserId: null,
          waParentUserId: null,
          waUsername: null,
          name: 'Ada',
          jid: PN,
          lid: LID,
        },
      })
    )

    expect(h.state.merges).toEqual([])
    expect(h.state.contacts.map((c) => c.id)).toEqual([
      'contact-legacy',
      'contact-lid',
    ])
    expect(h.state.messages).toHaveLength(1)
    expect(h.state.messages[0].conversation_id).toBe('conv-legacy')
    expect(h.state.rpcs.map((r) => r.name)).toEqual([
      'record_contact_lid_mapping',
      'merge_contacts',
      'bump_conversation_on_inbound',
    ])
    expect(
      h.state.contacts.find((c) => c.id === 'contact-legacy')?.wa_lid
    ).toBe(LID)
  })

  it('resolves a contact through a secondary LID alias without creating a duplicate', async () => {
    h.state.contacts = [
      {
        id: 'contact-alias',
        account_id: 'acc-1',
        user_id: 'user-1',
        phone: '15559990000',
        name: 'Alias',
        wa_jid: null,
        wa_lid: null,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    h.state.identities = [
      {
        account_id: 'acc-1',
        contact_id: 'contact-alias',
        kind: 'lid',
        value: LID,
      },
    ]
    h.state.lidMappings = [
      { account_id: 'acc-1', lid: LID, pn: PN, phone: '15551230000' },
    ]
    h.state.conversations = [conversation('conv-alias', 'contact-alias')]

    await processInboundEvent(createDb(), event())

    expect(h.state.contacts).toHaveLength(1)
    expect(h.state.contacts[0]).toMatchObject({
      id: 'contact-alias',
      phone: '15559990000',
      wa_lid: LID,
    })
    expect(h.state.messages).toHaveLength(1)
    expect(h.state.messages[0].conversation_id).toBe('conv-alias')
    expect(h.state.merges).toEqual([])
  })

  it('never fabricates a phone or merges on an unknown LID delivery', async () => {
    h.state.contacts = [legacyContact()]
    h.state.conversations = [conversation('conv-legacy', 'contact-legacy')]

    await processInboundEvent(createDb(), event())

    expect(h.state.contacts).toHaveLength(2)
    const created = h.state.contacts.find((c) => c.id !== 'contact-legacy')
    expect(created).toMatchObject({
      account_id: 'acc-1',
      phone: '',
      wa_lid: LID,
      name: 'Ada',
    })
    expect(h.state.rpcs.map((r) => r.name)).toEqual([
      'bump_conversation_on_inbound',
    ])
    expect(h.state.merges).toEqual([])
    expect(h.state.lidMappings).toEqual([])
    const newConv = h.state.conversations.find(
      (c) => c.contact_id === created?.id
    )
    expect(newConv).toBeDefined()
    expect(h.state.messages[0].conversation_id).toBe(newConv?.id)
  })

  it('scopes alias and mapping lookups to the delivering account', async () => {
    h.state.contacts = [
      {
        id: 'contact-a',
        account_id: 'acc-1',
        user_id: 'user-1',
        phone: '',
        name: 'Ada A',
        wa_jid: null,
        wa_lid: LID,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'contact-b',
        account_id: 'acc-2',
        user_id: 'user-2',
        phone: '15557770000',
        name: 'Ada B',
        wa_jid: null,
        wa_lid: null,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    h.state.identities = [
      { account_id: 'acc-1', contact_id: 'contact-a', kind: 'lid', value: LID },
    ]
    h.state.lidMappings = [
      { account_id: 'acc-1', lid: LID, pn: PN, phone: '15551230000' },
    ]
    h.state.conversations = [
      conversation('conv-b', 'contact-b', 'acc-2'),
    ]

    await processInboundEvent(
      createDb(),
      event({
        accountId: 'acc-2',
        configOwnerUserId: 'user-2',
        providerMessageKey: { remoteJid: LID, id: 'msg-1', fromMe: false },
      })
    )

    const acc2Contacts = h.state.contacts.filter(
      (c) => c.account_id === 'acc-2'
    )
    expect(acc2Contacts).toHaveLength(2)
    const created = acc2Contacts.find((c) => c.id !== 'contact-b')
    expect(created).toMatchObject({
      account_id: 'acc-2',
      phone: '',
      wa_lid: LID,
    })
    expect(h.state.merges).toEqual([])
    expect(h.state.lidMappings).toHaveLength(1)
    const acc2Aliases = h.state.identities.filter(
      (i) => i.account_id === 'acc-2'
    )
    expect(acc2Aliases.length).toBeGreaterThan(0)
    expect(acc2Aliases.every((i) => i.contact_id === created?.id)).toBe(true)
    expect(
      h.state.identities.find((i) => i.account_id === 'acc-1')?.contact_id
    ).toBe('contact-a')
    const newConv = h.state.conversations.find(
      (c) => c.contact_id === created?.id
    )
    expect(newConv).toBeDefined()
    expect(h.state.messages[0].conversation_id).toBe(newConv?.id)
  })
})
