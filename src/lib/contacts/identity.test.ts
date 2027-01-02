import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  appendIdentityIdsToContactFilter,
  canonicalContactIdentity,
  canonicalJidIdentity,
  contactCoversIdentity,
  enrichIdentityWithLidMapping,
  findContactByIdentity,
  findContactByPhoneIdentity,
  findMatchingContacts,
  findPhoneIdentityMatch,
  getContactIdentityHealth,
  identitiesFromContact,
  identitiesFromWaIdentity,
  lookupContactIdByIdentity,
  lookupLidMapping,
  mergeContacts,
  mergeMatchedContacts,
  pickMergeSurvivor,
  recordLidMapping,
  recordLidMappingFromIdentity,
  registerContactIdentities,
  resetContactIdentityHealth,
  searchContactIdsByIdentity,
} from './identity';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';

type Row = Record<string, unknown>;

interface RpcCall {
  name: string;
  args: Record<string, unknown>;
}

interface FakeOptions {
  contacts?: Row[];
  identities?: Row[];
  lidMappings?: Row[];
  failTables?: string[];
  rpc?: (
    name: string,
    args: Record<string, unknown>
  ) => { data?: unknown; error?: { message: string } | null };
}

function makeDb(options: FakeOptions = {}) {
  const tables: Record<string, Row[]> = {
    contacts: options.contacts ?? [],
    contact_identities: options.identities ?? [],
    contact_lid_mappings: options.lidMappings ?? [],
  };
  const failTables = new Set(options.failTables ?? []);
  const rpcCalls: RpcCall[] = [];
  const upserts: Array<{ table: string; rows: Row[]; options: unknown }> = [];
  const queries: Array<{
    table: string;
    filters: Array<[string, unknown]>;
    method: string;
    args: unknown[];
  }> = [];

  function matches(row: Row, filters: Array<[string, unknown]>): boolean {
    return filters.every(([col, value]) => {
      const actual =
        col === 'phone_normalized' && row[col] === undefined
          ? normalizePhone(String(row.phone ?? ''))
          : row[col];
      if (Array.isArray(value)) return value.includes(actual);
      return actual === value;
    });
  }

  function builder(table: string) {
    if (failTables.has(table)) {
      throw new Error(`table ${table} unavailable`);
    }
    const rows = (tables[table] ??= []);
    const filters: Array<[string, unknown]> = [];
    let mode: 'select' | 'upsert' = 'select';
    let upsertRows: Row[] = [];
    let ilikeValue: [string, string] | null = null;
    let limitCount: number | null = null;
    let orderBy: { col: string; ascending: boolean } | null = null;

    const runSelect = () => {
      let matched = rows.filter((r) => matches(r, filters));
      if (ilikeValue) {
        const [col, pattern] = ilikeValue;
        const needle = pattern.replace(/%/g, '').replace(/\\(.)/g, '$1').toLowerCase();
        matched = matched.filter((r) =>
          String(r[col] ?? '').toLowerCase().includes(needle)
        );
      }
      if (orderBy) {
        const { col, ascending } = orderBy;
        matched = [...matched].sort((a, b) => {
          const cmp = String(a[col] ?? '').localeCompare(String(b[col] ?? ''));
          return ascending ? cmp : -cmp;
        });
      }
      if (limitCount !== null) matched = matched.slice(0, limitCount);
      return matched.map((r) => ({ ...r }));
    };

    const b: Record<string, unknown> = {
      select: (...args: unknown[]) => {
        queries.push({ table, filters, method: 'select', args });
        return b;
      },
      eq: (col: string, value: unknown) => {
        filters.push([col, value]);
        return b;
      },
      in: (col: string, values: unknown[]) => {
        filters.push([col, values]);
        return b;
      },
      ilike: (col: string, pattern: string) => {
        ilikeValue = [col, pattern];
        queries.push({ table, filters, method: 'ilike', args: [col, pattern] });
        return b;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderBy = { col, ascending: opts?.ascending !== false };
        queries.push({ table, filters, method: 'order', args: [col, opts] });
        return b;
      },
      limit: (n: number) => {
        limitCount = n;
        queries.push({ table, filters, method: 'limit', args: [n] });
        return b;
      },
      maybeSingle: async () => {
        const found = runSelect();
        return { data: found[0] ?? null, error: null };
      },
      upsert: async (payload: Row | Row[], opts?: unknown) => {
        mode = 'upsert';
        upsertRows = Array.isArray(payload) ? payload : [payload];
        upserts.push({ table, rows: upsertRows, options: opts });
        const ignoreDuplicates =
          typeof opts === 'object' &&
          opts !== null &&
          Boolean((opts as { ignoreDuplicates?: unknown }).ignoreDuplicates);
        for (const row of upsertRows) {
          const existing = rows.find(
            (r) =>
              r.account_id === row.account_id &&
              r.kind === row.kind &&
              r.value === row.value
          );
          if (existing) {
            if (!ignoreDuplicates) Object.assign(existing, row);
          } else {
            rows.push({ ...row });
          }
        }
        return { error: null };
      },
      then: (resolve: (value: unknown) => unknown) => {
        if (mode === 'upsert') return resolve({ error: null });
        return resolve({ data: runSelect(), error: null });
      },
    };
    return b;
  }

  const db = {
    from: (table: string) => builder(table),
    rpc: async (name: string, args: Record<string, unknown> = {}) => {
      rpcCalls.push({ name, args });
      if (!options.rpc) return { data: null, error: null };
      const result = options.rpc(name, args);
      return { data: result.data ?? null, error: result.error ?? null };
    },
  } as unknown as SupabaseClient;

  return { db, tables, rpcCalls, upserts, queries };
}

const PN = '15551230000@s.whatsapp.net';
const LID = '123456789012345@lid';
const BSUID = 'US.13491208655302741918';
const OLD = '2027-01-01T00:00:00.000Z';
const NEW = '2027-01-02T00:00:00.000Z';

describe('canonicalContactIdentity', () => {
  it('normalizes phones to digits and rejects blanks', () => {
    expect(canonicalContactIdentity('phone', '+1 (555) 123-0000')).toBe(
      '15551230000'
    );
    expect(canonicalContactIdentity('phone', '   ')).toBeNull();
    expect(canonicalContactIdentity('phone', null)).toBeNull();
  });

  it('returns null for the removed bsuid namespace', () => {
    expect(canonicalContactIdentity('bsuid' as never, ` ${BSUID} `)).toBeNull();
    expect(canonicalContactIdentity('bsuid' as never, 'garbage')).toBeNull();
  });

  it('canonicalizes PN JIDs and folds legacy @c.us / device suffixes', () => {
    expect(canonicalContactIdentity('jid', '15551230000:4@c.us')).toBe(PN);
    expect(canonicalContactIdentity('jid', '15551230000:1@s.whatsapp.net')).toBe(
      PN
    );
    expect(canonicalContactIdentity('jid', LID)).toBeNull();
    expect(canonicalContactIdentity('jid', '120363000000000000@g.us')).toBeNull();
  });

  it('canonicalizes LIDs and rejects PN JIDs', () => {
    expect(canonicalContactIdentity('lid', '123456789012345')).toBe(LID);
    expect(canonicalContactIdentity('lid', '123456789012345:2@lid')).toBe(LID);
    expect(canonicalContactIdentity('lid', PN)).toBeNull();
    expect(canonicalContactIdentity('lid', '')).toBeNull();
  });

  it('classifies stored wa_jid values into the right namespace', () => {
    expect(canonicalJidIdentity(PN)).toEqual({ kind: 'jid', value: PN });
    expect(canonicalJidIdentity(LID)).toEqual({ kind: 'lid', value: LID });
    expect(canonicalJidIdentity('120363000000000000@g.us')).toBeNull();
    expect(canonicalJidIdentity(null)).toBeNull();
  });
});

describe('identitiesFromContact / identitiesFromWaIdentity', () => {
  it('collects every stored identifier in lookup priority order', () => {
    expect(
      identitiesFromContact({
        wa_jid: PN,
        phone: '+1 (555) 123-0000',
        wa_lid: LID,
      })
    ).toEqual([
      { kind: 'jid', value: PN },
      { kind: 'phone', value: '15551230000' },
      { kind: 'lid', value: LID },
    ]);
  });

  it('classifies a LID stored in wa_jid and never fabricates identifiers', () => {
    expect(identitiesFromContact({ wa_jid: LID })).toEqual([
      { kind: 'lid', value: LID },
    ]);
    expect(identitiesFromContact({ phone: '', wa_jid: 'garbage' })).toEqual([]);
    expect(identitiesFromContact(null)).toEqual([]);
  });

  it('deduplicates a LID present in both wa_jid and wa_lid', () => {
    expect(identitiesFromContact({ wa_jid: LID, wa_lid: LID })).toEqual([
      { kind: 'lid', value: LID },
    ]);
  });

  it('maps a delivery identity without inventing a phone from a LID', () => {
    expect(
      identitiesFromWaIdentity({
        phone: '',
        waUsername: null,
        name: 'Ada',
        jid: null,
        lid: LID,
      })
    ).toEqual([{ kind: 'lid', value: LID }]);
    expect(
      identitiesFromWaIdentity({
        phone: '15551230000',
        waUsername: null,
        name: '',
        jid: PN,
        lid: LID,
      })
    ).toEqual([
      { kind: 'jid', value: PN },
      { kind: 'phone', value: '15551230000' },
      { kind: 'lid', value: LID },
    ]);
  });
});

describe('contactCoversIdentity / pickMergeSurvivor', () => {
  it('matches only the exact same identity in the same namespace', () => {
    const contact = { phone: '15551230000', wa_jid: PN, wa_lid: null };
    expect(contactCoversIdentity(contact, { kind: 'jid', value: PN })).toBe(true);
    expect(
      contactCoversIdentity(contact, { kind: 'phone', value: '15551230000' })
    ).toBe(true);
    expect(
      contactCoversIdentity(contact, { kind: 'lid', value: '15551230000@lid' })
    ).toBe(false);
    expect(
      contactCoversIdentity({ wa_jid: LID }, { kind: 'lid', value: LID })
    ).toBe(true);
  });

  it('picks the oldest contact deterministically', () => {
    const contacts = [
      { id: 'c-new', created_at: NEW },
      { id: 'c-old', created_at: OLD },
      { id: 'c-old-b', created_at: OLD },
    ];
    expect(pickMergeSurvivor(contacts).id).toBe('c-old');
    expect(
      pickMergeSurvivor([
        { id: 'b', created_at: null },
        { id: 'a', created_at: null },
      ]).id
    ).toBe('a');
  });
});

describe('alias lookup and matching', () => {
  it('looks up by account, kind and value (account-scoped)', async () => {
    const { db } = makeDb({
      contacts: [
        { id: 'c-a', account_id: 'acc-a', phone: '15551230000', wa_lid: LID },
        { id: 'c-b', account_id: 'acc-b', phone: '15551230000', wa_lid: LID },
      ],
      identities: [
        { account_id: 'acc-a', contact_id: 'c-a', kind: 'lid', value: LID },
        { account_id: 'acc-b', contact_id: 'c-b', kind: 'lid', value: LID },
      ],
    });
    await expect(
      lookupContactIdByIdentity(db, 'acc-b', { kind: 'lid', value: LID })
    ).resolves.toBe('c-b');
    await expect(
      lookupContactIdByIdentity(db, 'acc-a', { kind: 'lid', value: LID })
    ).resolves.toBe('c-a');
    await expect(
      lookupContactIdByIdentity(db, 'acc-c', { kind: 'lid', value: LID })
    ).resolves.toBeNull();
  });

  it('finds a contact through a secondary alias and falls back to legacy columns', async () => {
    const { db } = makeDb({
      contacts: [
        { id: 'c-alias', account_id: 'acc', phone: '+15559990000', wa_lid: null },
        { id: 'c-legacy', account_id: 'acc', phone: '', wa_jid: PN },
      ],
      identities: [
        { account_id: 'acc', contact_id: 'c-alias', kind: 'lid', value: LID },
      ],
    });
    await expect(
      findContactByIdentity(db, 'acc', { kind: 'lid', value: LID })
    ).resolves.toMatchObject({ id: 'c-alias' });
    await expect(
      findContactByIdentity(db, 'acc', { kind: 'jid', value: PN })
    ).resolves.toMatchObject({ id: 'c-legacy' });
  });

  it('finds phone aliases by trunk variant and falls back to findExistingContact', async () => {
    const { db } = makeDb({
      contacts: [
        { id: 'c-phone', account_id: 'acc', phone: '+37063949836' },
        { id: 'c-alias', account_id: 'acc', phone: '+15550001111' },
      ],
      identities: [
        {
          account_id: 'acc',
          contact_id: 'c-alias',
          kind: 'phone',
          value: '370063949836',
        },
      ],
    });
    // Trunk-zero alias lookup (alias is consulted before legacy columns).
    await expect(
      findContactByIdentity(db, 'acc', { kind: 'phone', value: '37063949836' })
    ).resolves.toMatchObject({ id: 'c-alias' });
    await expect(
      findContactByIdentity(db, 'acc', { kind: 'phone', value: '370063949836' })
    ).resolves.toMatchObject({ id: 'c-alias' });
    // Legacy fallback when no alias exists.
    const legacyOnly = makeDb({
      contacts: [{ id: 'c-phone', account_id: 'acc', phone: '+37063949836' }],
    });
    await expect(
      findContactByIdentity(legacyOnly.db, 'acc', {
        kind: 'phone',
        value: '37063949836',
      })
    ).resolves.toMatchObject({ id: 'c-phone' });
  });

  it('gathers every distinct contact matched by a multi-identity delivery', async () => {
    const { db } = makeDb({
      contacts: [
        { id: 'c-phone', account_id: 'acc', phone: '15551230000' },
        { id: 'c-lid', account_id: 'acc', phone: '', wa_lid: LID },
      ],
    });
    const matches = await findMatchingContacts(db, 'acc', [
      { kind: 'lid', value: LID },
      { kind: 'phone', value: '15551230000' },
    ]);
    expect(matches.map((m) => m.id).sort()).toEqual(['c-lid', 'c-phone']);
  });

  it('skips re-querying an identity already carried by a matched contact', async () => {
    const { db, queries } = makeDb({
      contacts: [
        { id: 'c-1', account_id: 'acc', phone: '15551230000', wa_lid: LID },
      ],
      failTables: ['contact_identities'],
    });
    const matches = await findMatchingContacts(db, 'acc', [
      { kind: 'lid', value: LID },
      { kind: 'phone', value: '15551230000' },
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0].id).toBe('c-1');
    // Both identities are covered by the contact's own columns.
    expect(queries.filter((q) => q.table === 'contact_identities')).toHaveLength(0);
  });

  it('survives an unavailable alias table, resolves legacy columns and counts the failure', async () => {
    resetContactIdentityHealth();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db } = makeDb({
      contacts: [{ id: 'c-legacy', account_id: 'acc', phone: '', wa_jid: PN }],
      failTables: ['contact_identities'],
    });
    await expect(
      findMatchingContacts(db, 'acc', [{ kind: 'jid', value: PN }])
    ).resolves.toMatchObject([{ id: 'c-legacy' }]);
    const health = getContactIdentityHealth();
    expect(health.aliasTableFailures).toBeGreaterThanOrEqual(1);
    expect(health.failedOperations).toContain('lookup');
    expect(health.lastFailure).toMatchObject({ operation: 'lookup' });
    expect(warn).toHaveBeenCalledTimes(1);
    // Further failures keep counting but do not re-log the same operation.
    await findMatchingContacts(db, 'acc', [{ kind: 'jid', value: PN }]);
    expect(getContactIdentityHealth().aliasTableFailures).toBeGreaterThan(
      health.aliasTableFailures
    );
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    resetContactIdentityHealth();
  });
});

describe('registerContactIdentities', () => {
  it('upserts deduped canonical rows with DO NOTHING semantics', async () => {
    const { db, upserts, tables } = makeDb({
      identities: [
        { account_id: 'acc', contact_id: 'c-other', kind: 'lid', value: LID },
      ],
    });
    await registerContactIdentities(db, 'acc', 'c-1', [
      { kind: 'phone', value: '+1 (555) 123-0000' },
      { kind: 'phone', value: '15551230000' },
      { kind: 'lid', value: LID },
      { kind: 'jid', value: 'garbage' },
    ]);
    expect(upserts).toHaveLength(1);
    expect(upserts[0].rows).toEqual([
      { account_id: 'acc', contact_id: 'c-1', kind: 'phone', value: '15551230000' },
      { account_id: 'acc', contact_id: 'c-1', kind: 'lid', value: LID },
    ]);
    expect(upserts[0].options).toEqual({
      onConflict: 'account_id,kind,value',
      ignoreDuplicates: true,
    });
    // The existing owner of the LID is not stolen.
    expect(
      tables.contact_identities.find((r) => r.value === LID)?.contact_id
    ).toBe('c-other');
  });

  it('swallows alias-table errors so contact writes never fail', async () => {
    const { db } = makeDb({ failTables: ['contact_identities'] });
    await expect(
      registerContactIdentities(db, 'acc', 'c-1', [
        { kind: 'phone', value: '15551230000' },
      ])
    ).resolves.toBeUndefined();
  });

  it('converges after an alias-table failure: the next registration lands and lookups use it', async () => {
    resetContactIdentityHealth();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const broken = makeDb({ failTables: ['contact_identities'] });
      await registerContactIdentities(broken.db, 'acc', 'c-1', [
        { kind: 'lid', value: LID },
      ]);
      expect(getContactIdentityHealth().aliasTableFailures).toBe(1);

      const healthy = makeDb({
        contacts: [{ id: 'c-1', account_id: 'acc', phone: '', wa_lid: null }],
      });
      await registerContactIdentities(healthy.db, 'acc', 'c-1', [
        { kind: 'lid', value: LID },
      ]);
      await expect(
        lookupContactIdByIdentity(healthy.db, 'acc', { kind: 'lid', value: LID })
      ).resolves.toBe('c-1');
    } finally {
      warn.mockRestore();
      resetContactIdentityHealth();
    }
  });
});

describe('LID mappings', () => {
  it('persists a mapping through the atomic RPC with canonical values', async () => {
    const { db, rpcCalls } = makeDb();
    await expect(
      recordLidMapping(db, 'acc', '123456789012345:2@lid', '15551230000:1@c.us')
    ).resolves.toBe(true);
    expect(rpcCalls).toEqual([
      {
        name: 'record_contact_lid_mapping',
        args: {
          p_account_id: 'acc',
          p_lid: LID,
          p_pn: PN,
        },
      },
    ]);
  });

  it('rejects invalid mapping pairs without calling the RPC', async () => {
    const { db, rpcCalls } = makeDb();
    await expect(recordLidMapping(db, 'acc', LID, LID)).resolves.toBe(false);
    await expect(recordLidMapping(db, 'acc', '', PN)).resolves.toBe(false);
    expect(rpcCalls).toHaveLength(0);
  });

  it('derives the PN from a valid phone when the identity has no jid', async () => {
    const { db, rpcCalls } = makeDb();
    await expect(
      recordLidMappingFromIdentity(db, 'acc', {
        lid: LID,
        jid: null,
        phone: '15551230000',
      })
    ).resolves.toBe(true);
    expect(rpcCalls[0]).toEqual({
      name: 'record_contact_lid_mapping',
      args: { p_account_id: 'acc', p_lid: LID, p_pn: PN },
    });
  });

  it('enriches a LID-only identity from a persisted mapping without inventing anything', async () => {
    const { db } = makeDb({
      lidMappings: [
        { account_id: 'acc', lid: LID, pn: PN, phone: '15551230000' },
      ],
    });
    const enriched = await enrichIdentityWithLidMapping(db, 'acc', {
      phone: '',
      waUsername: null,
      name: 'Ada',
      jid: null,
      lid: LID,
    });
    expect(enriched).toMatchObject({ phone: '15551230000', jid: PN, lid: LID });
  });

  it('enriches a PN-only identity with the mapped LID', async () => {
    const { db } = makeDb({
      lidMappings: [
        { account_id: 'acc', lid: LID, pn: PN, phone: '15551230000' },
      ],
    });
    const enriched = await enrichIdentityWithLidMapping(db, 'acc', {
      phone: '15551230000',
      waUsername: null,
      name: 'Ada',
      jid: PN,
      lid: null,
    });
    expect(enriched.lid).toBe(LID);
  });

  it('leaves an identity unchanged when no mapping exists or the table is unavailable', async () => {
    const { db } = makeDb({ failTables: ['contact_lid_mappings'] });
    const identity = {
      phone: '',
      waUsername: null,
      name: 'Ada',
      jid: null,
      lid: LID,
    };
    await expect(enrichIdentityWithLidMapping(db, 'acc', identity)).resolves.toEqual(
      identity
    );
    await expect(
      lookupLidMapping(db, 'acc', { lid: LID })
    ).resolves.toBeNull();
  });
});

describe('merge helpers', () => {
  it('calls the merge_contacts RPC with account scope and reports failures', async () => {
    const ok = makeDb({
      rpc: (name, args) =>
        name === 'merge_contacts'
          ? { data: { merged: true, ...args } }
          : { data: null },
    });
    await expect(
      mergeContacts(ok.db, 'acc', 'c-survivor', 'c-loser')
    ).resolves.toMatchObject({ ok: true });
    expect(ok.rpcCalls[0]).toEqual({
      name: 'merge_contacts',
      args: {
        p_account_id: 'acc',
        p_survivor_id: 'c-survivor',
        p_loser_id: 'c-loser',
      },
    });

    const failed = makeDb({
      rpc: () => ({ error: { message: 'cross-account' } }),
    });
    await expect(
      mergeContacts(failed.db, 'acc', 'c-survivor', 'c-loser')
    ).resolves.toEqual({ ok: false, error: 'cross-account' });
    await expect(
      mergeContacts(failed.db, 'acc', 'c-same', 'c-same')
    ).resolves.toEqual({ ok: false, error: 'invalid merge pair' });
  });

  it('merges every match into the oldest and refetches the survivor', async () => {
    const { db, rpcCalls } = makeDb({
      contacts: [
        { id: 'c-new', account_id: 'acc', created_at: NEW, wa_lid: LID },
        {
          id: 'c-old',
          account_id: 'acc',
          created_at: OLD,
          phone: '15551230000',
          wa_lid: LID,
        },
      ],
      rpc: (name, args) => {
        if (name !== 'merge_contacts') return { data: null };
        return { data: { merged: true, ...args } };
      },
    });
    const result = await mergeMatchedContacts(db, 'acc', [
      { id: 'c-new', account_id: 'acc', created_at: NEW },
      { id: 'c-old', account_id: 'acc', created_at: OLD },
    ]);
    expect(result.merged).toBe(1);
    expect(result.failed).toBe(false);
    expect(result.survivor.id).toBe('c-old');
    expect(rpcCalls[0].args).toEqual({
      p_account_id: 'acc',
      p_survivor_id: 'c-old',
      p_loser_id: 'c-new',
    });
  });

  it('retries a failed merge once and succeeds when the retry lands', async () => {
    resetContactIdentityHealth();
    let attempts = 0;
    const { db, rpcCalls } = makeDb({
      contacts: [
        { id: 'c-old', account_id: 'acc', created_at: OLD },
        { id: 'c-new', account_id: 'acc', created_at: NEW },
      ],
      rpc: (name, args) => {
        if (name !== 'merge_contacts') return { data: null };
        attempts += 1;
        if (attempts === 1) return { error: { message: 'lock timeout' } };
        return { data: { merged: true, ...args } };
      },
    });
    const result = await mergeMatchedContacts(db, 'acc', [
      { id: 'c-new', created_at: NEW },
      { id: 'c-old', created_at: OLD },
    ]);
    expect(result).toMatchObject({ merged: 1, failed: false });
    expect(result.survivor.id).toBe('c-old');
    expect(rpcCalls).toHaveLength(2);
    const health = getContactIdentityHealth();
    expect(health.mergeFailures).toBe(0);
    expect(health.mergesSucceeded).toBe(1);
    resetContactIdentityHealth();
  });

  it('fails open to the survivor after a retry and counts the failure', async () => {
    resetContactIdentityHealth();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, rpcCalls } = makeDb({
      rpc: () => ({ error: { message: 'boom' } }),
    });
    const result = await mergeMatchedContacts(db, 'acc', [
      { id: 'c-old', created_at: OLD },
      { id: 'c-new', created_at: NEW },
    ]);
    expect(result).toMatchObject({
      merged: 0,
      failed: true,
      survivor: { id: 'c-old' },
    });
    // One immediate retry, then fail open leaving the duplicate in place.
    expect(rpcCalls).toHaveLength(2);
    const health = getContactIdentityHealth();
    expect(health.mergeFailures).toBe(1);
    expect(health.lastFailure).toMatchObject({ operation: 'merge', message: 'boom' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    resetContactIdentityHealth();
  });
});

describe('phone match helpers', () => {
  it('treats an alias hit as an exact match', async () => {
    const { db } = makeDb({
      contacts: [
        { id: 'c-alias', account_id: 'acc', phone: '+15550001111', name: 'Alias' },
      ],
      identities: [
        { account_id: 'acc', contact_id: 'c-alias', kind: 'phone', value: '15551230000' },
      ],
    });
    await expect(
      findPhoneIdentityMatch(db, 'acc', '+1 (555) 123-0000')
    ).resolves.toMatchObject({ exact: true, contact: { id: 'c-alias' } });
    await expect(
      findContactByPhoneIdentity(db, 'acc', '15551230000')
    ).resolves.toMatchObject({ id: 'c-alias' });
  });

  it('marks a trunk-variant legacy match as non-exact', async () => {
    const { db } = makeDb({
      contacts: [
        { id: 'c-phone', account_id: 'acc', phone: '370063949836' },
      ],
    });
    await expect(
      findPhoneIdentityMatch(db, 'acc', '37063949836')
    ).resolves.toMatchObject({ exact: false, contact: { id: 'c-phone' } });
  });
});

describe('alias-aware search helpers', () => {
  it('finds alias contact ids for a phone-like or text search, account-scoped', async () => {
    const { db } = makeDb({
      identities: [
        {
          account_id: 'acc',
          contact_id: 'c0000000-0000-4000-8000-000000000001',
          kind: 'phone',
          value: '15551230000',
        },
        {
          account_id: 'other',
          contact_id: 'c0000000-0000-4000-8000-000000000002',
          kind: 'phone',
          value: '15551230000',
        },
      ],
    });
    await expect(
      searchContactIdsByIdentity(db, 'acc', '+1 (555) 123-0000')
    ).resolves.toEqual(['c0000000-0000-4000-8000-000000000001']);
    await expect(searchContactIdsByIdentity(db, 'acc', '   ')).resolves.toEqual(
      []
    );
  });

  it('returns every distinct alias-matched contact ordered by id', async () => {
    const id1 = 'c0000000-0000-4000-8000-000000000001';
    const id2 = 'c0000000-0000-4000-8000-000000000002';
    const id3 = 'c0000000-0000-4000-8000-000000000003';
    const { db } = makeDb({
      identities: [
        { account_id: 'acc', contact_id: id3, kind: 'phone', value: '15551230000' },
        { account_id: 'acc', contact_id: id1, kind: 'phone', value: '15551230000' },
        // Same contact matched twice (two aliases) — de-duplicated.
        { account_id: 'acc', contact_id: id1, kind: 'jid', value: PN },
        // Different number — not a match for the search term.
        {
          account_id: 'acc',
          contact_id: id2,
          kind: 'jid',
          value: '447700900123@s.whatsapp.net',
        },
      ],
    });
    await expect(searchContactIdsByIdentity(db, 'acc', '1555')).resolves.toEqual([
      id1,
      id3,
    ]);
  });

  it('truncates deterministically at the limit and clamps oversized limits', async () => {
    const ids = [
      'c0000000-0000-4000-8000-000000000003',
      'c0000000-0000-4000-8000-000000000001',
      'c0000000-0000-4000-8000-000000000002',
    ];
    const { db, queries } = makeDb({
      identities: ids.map((contact_id) => ({
        account_id: 'acc',
        contact_id,
        kind: 'phone',
        value: '15551230000',
      })),
    });
    await expect(
      searchContactIdsByIdentity(db, 'acc', '15551230000', 2)
    ).resolves.toEqual([ids[1], ids[2]]);
    await searchContactIdsByIdentity(db, 'acc', '15551230000', 9999);
    const limits = queries
      .filter((q) => q.method === 'limit')
      .map((q) => q.args[0]);
    expect(limits).toEqual([2, 200]);
    expect(
      queries.find((q) => q.method === 'order')?.args[0]
    ).toBe('contact_id');
  });

  it('escapes LIKE metacharacters in the search term', async () => {
    const { db, queries } = makeDb();
    await searchContactIdsByIdentity(db, 'acc', 'jane_doe');
    const ilike = queries.find((q) => q.method === 'ilike');
    expect(ilike?.args).toEqual(['value', '%jane\\_doe%']);
  });

  it('returns [] and counts the failure when the alias table is unavailable', async () => {
    resetContactIdentityHealth();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db } = makeDb({ failTables: ['contact_identities'] });
    await expect(searchContactIdsByIdentity(db, 'acc', 'Ada')).resolves.toEqual(
      []
    );
    expect(getContactIdentityHealth().aliasTableFailures).toBe(1);
    expect(getContactIdentityHealth().lastFailure?.operation).toBe('search');
    warn.mockRestore();
    resetContactIdentityHealth();
  });

  it('appends validated id.in clauses to a PostgREST filter', () => {
    const id = 'c0000000-0000-4000-8000-000000000001';
    expect(appendIdentityIdsToContactFilter('name.ilike.*Ada*', [id])).toBe(
      `name.ilike.*Ada*,id.in.(${id})`
    );
    expect(appendIdentityIdsToContactFilter(null, [id])).toBe(
      `id.in.(${id})`
    );
    expect(appendIdentityIdsToContactFilter('name.ilike.*Ada*', ['bad,id'])).toBe(
      'name.ilike.*Ada*'
    );
    expect(appendIdentityIdsToContactFilter(null, [])).toBeNull();
  });
});
