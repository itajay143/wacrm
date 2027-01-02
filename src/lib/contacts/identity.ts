/**
 * Canonical contact identity resolution.
 *
 * A WhatsApp Web (Baileys) user is addressed by one of three identifiers:
 *
 *   jid    phone-number JID (`<digits>@s.whatsapp.net`)
 *   phone  E.164 digits (`contacts.phone_normalized` form)
 *   lid    privacy LID (`<digits>@lid`)
 *
 * `contact_identities` (migration 086) stores every known alias per
 * account with UNIQUE (account_id, kind, value), kept in sync with the
 * contact columns by a DB trigger. `contact_lid_mappings` stores the
 * LID ↔ PN pairings learned from Baileys `lid-mapping.update` (worker)
 * or derived from a contact row that carries both. Migration 097 removed
 * the obsolete Meta BSUID namespace.
 *
 * Every lookup in this module is account-scoped. Alias-table access is
 * best-effort: if the table is missing/unavailable (an older schema or
 * a test double that only models the contacts table) resolution falls
 * back to the contact columns, so inbound processing never breaks. Each
 * failure increments a per-process counter (`getContactIdentityHealth`)
 * and the first failure per operation logs a warning; the counters are
 * surfaced on `/api/whatsapp/health`.
 *
 * Auto-merge survivor rule: the oldest contact (`created_at`, then id)
 * wins; every loser is merged into it through the transactional
 * `merge_contacts` RPC, which re-points all children and keeps the
 * loser's identifiers as aliases. A failed merge is retried once and
 * then fails open to the survivor (the duplicate stays and the next
 * delivery retries the merge).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { WaIdentity } from '@/lib/whatsapp/wa-identity';
import { normalizeJid, parseJid } from '@/lib/whatsapp/jid';
import {
  isValidE164,
  normalizePhone,
  phoneVariants,
  phonesMatch,
} from '@/lib/whatsapp/phone-utils';
import { findExistingContact } from '@/lib/contacts/dedupe';
import {
  phoneSearchDigits,
  sanitizeContactSearch,
} from '@/lib/contacts/search-filter';

export type ContactIdentityKind = 'jid' | 'lid' | 'phone';

export interface ContactIdentity {
  kind: ContactIdentityKind;
  value: string;
}

export interface IdentityContactRow {
  id: string;
  account_id?: string;
  phone?: string | null;
  wa_jid?: string | null;
  wa_lid?: string | null;
  wa_username?: string | null;
  name?: string | null;
  created_at?: string | null;
  [key: string]: unknown;
}

export interface LidMapping {
  lid: string;
  pn: string;
  phone: string;
}

export interface MergeContactsResult {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

export interface ContactIdentityHealth {
  /** Identity-table operations (contact_identities / contact_lid_mappings)
   *  that failed and fell back to the contact columns. */
  aliasTableFailures: number;
  /** Auto-merge RPCs that failed after the retry. */
  mergeFailures: number;
  /** Auto-merge RPCs that succeeded. */
  mergesSucceeded: number;
  /** Distinct operations that have failed since process start. */
  failedOperations: string[];
  lastFailure: {
    operation: string;
    message: string;
    at: string;
  } | null;
}

const warnedOperations = new Set<string>();

const identityHealth: ContactIdentityHealth = {
  aliasTableFailures: 0,
  mergeFailures: 0,
  mergesSucceeded: 0,
  failedOperations: [],
  lastFailure: null,
};

/** Per-process identity resolution health, surfaced on the health route. */
export function getContactIdentityHealth(): ContactIdentityHealth {
  return {
    ...identityHealth,
    failedOperations: [...identityHealth.failedOperations],
    lastFailure: identityHealth.lastFailure
      ? { ...identityHealth.lastFailure }
      : null,
  };
}

/** Reset the counters and once-per-operation warning state (tests only). */
export function resetContactIdentityHealth(): void {
  identityHealth.aliasTableFailures = 0;
  identityHealth.mergeFailures = 0;
  identityHealth.mergesSucceeded = 0;
  identityHealth.failedOperations = [];
  identityHealth.lastFailure = null;
  warnedOperations.clear();
}

function recordFailure(operation: string, message: string): void {
  identityHealth.lastFailure = {
    operation,
    message,
    at: new Date().toISOString(),
  };
  if (!identityHealth.failedOperations.includes(operation)) {
    identityHealth.failedOperations.push(operation);
  }
}

function warnIdentityTableOnce(operation: string, error: unknown): void {
  const message = errorMessage(error);
  identityHealth.aliasTableFailures += 1;
  recordFailure(operation, message);
  if (warnedOperations.has(operation)) return;
  warnedOperations.add(operation);
  console.warn(
    `[identity] contact identity table ${operation} failed; falling back to contact columns:`,
    message
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message);
  }
  return String(error);
}

/**
 * Canonicalize one identity value for its namespace, or null when the
 * value is not valid for that kind. Mirrors SQL
 * `public.canonical_contact_identity`.
 */
export function canonicalContactIdentity(
  kind: ContactIdentityKind,
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  switch (kind) {
    case 'phone': {
      const digits = normalizePhone(trimmed);
      return digits || null;
    }
    case 'jid': {
      const parsed = parseJid(trimmed);
      return parsed?.kind === 'pn' ? normalizeJid(parsed.raw) : null;
    }
    case 'lid': {
      const candidate = trimmed.includes('@') ? trimmed : `${trimmed}@lid`;
      const parsed = parseJid(candidate);
      return parsed?.kind === 'lid' ? normalizeJid(parsed.raw) : null;
    }
    default:
      // Removed namespaces (e.g. the legacy bsuid kind, migration 097).
      return null;
  }
}

/** Classify a stored `wa_jid` value: it may hold a PN JID or a legacy LID. */
export function canonicalJidIdentity(
  raw: string | null | undefined
): ContactIdentity | null {
  const parsed = parseJid(raw ?? '');
  if (!parsed) return null;
  if (parsed.kind === 'pn') {
    return { kind: 'jid', value: normalizeJid(parsed.raw) };
  }
  if (parsed.kind === 'lid') {
    return { kind: 'lid', value: normalizeJid(parsed.raw) };
  }
  return null;
}

function dedupeIdentities(identities: ContactIdentity[]): ContactIdentity[] {
  const seen = new Set<string>();
  const out: ContactIdentity[] = [];
  for (const identity of identities) {
    const value = canonicalContactIdentity(identity.kind, identity.value);
    if (!value) continue;
    const key = `${identity.kind}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: identity.kind, value });
  }
  return out;
}

/**
 * Every canonical identity stored on a contact row, in lookup priority
 * order (PN JID → phone → LID).
 */
export function identitiesFromContact(
  contact:
    | Pick<IdentityContactRow, 'phone' | 'wa_jid' | 'wa_lid'>
    | null
    | undefined
): ContactIdentity[] {
  if (!contact) return [];
  const list: ContactIdentity[] = [];
  const jid = canonicalJidIdentity(contact.wa_jid);
  if (jid) list.push(jid);
  const phone = canonicalContactIdentity('phone', contact.phone);
  if (phone) list.push({ kind: 'phone', value: phone });
  const lid = canonicalContactIdentity('lid', contact.wa_lid);
  if (lid) list.push({ kind: 'lid', value: lid });
  return dedupeIdentities(list);
}

/** Identities carried by an inbound delivery / resolved WaIdentity. */
export function identitiesFromWaIdentity(
  identity: WaIdentity | null | undefined
): ContactIdentity[] {
  if (!identity) return [];
  const list: ContactIdentity[] = [];
  const jid = canonicalJidIdentity(identity.jid);
  if (jid) list.push(jid);
  const phone = canonicalContactIdentity('phone', identity.phone);
  if (phone) list.push({ kind: 'phone', value: phone });
  const lid = canonicalContactIdentity('lid', identity.lid);
  if (lid) list.push({ kind: 'lid', value: lid });
  return dedupeIdentities(list);
}

/** True when the contact row itself already carries `identity` in a column. */
export function contactCoversIdentity(
  contact: Pick<IdentityContactRow, 'phone' | 'wa_jid' | 'wa_lid'> | null | undefined,
  identity: ContactIdentity
): boolean {
  if (!contact) return false;
  if (identity.kind === 'phone') {
    return normalizePhone(contact.phone ?? '') === identity.value;
  }
  if (identity.kind === 'jid') {
    return canonicalJidIdentity(contact.wa_jid)?.kind === 'jid' &&
      canonicalJidIdentity(contact.wa_jid)?.value === identity.value;
  }
  return (
    canonicalContactIdentity('lid', contact.wa_lid) === identity.value ||
    canonicalContactIdentity('lid', contact.wa_jid) === identity.value
  );
}

/** Oldest contact (created_at, then id) — the canonical merge survivor. */
export function pickMergeSurvivor<
  T extends { id: string; created_at?: string | null }
>(contacts: readonly T[]): T {
  return [...contacts].sort((a, b) => {
    const at = a.created_at ?? '';
    const bt = b.created_at ?? '';
    if (at !== bt) return at < bt ? -1 : 1;
    return String(a.id).localeCompare(String(b.id));
  })[0];
}

/** Fetch one account-scoped contact row by id, or null. */
export async function getContactRow(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<IdentityContactRow | null> {
  try {
    const { data, error } = await db
      .from('contacts')
      .select('*')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (error || !data) return null;
    return data as IdentityContactRow;
  } catch {
    return null;
  }
}

/** Look up the contact id owning an alias, or null. Account-scoped. */
export async function lookupContactIdByIdentity(
  db: SupabaseClient,
  accountId: string,
  identity: ContactIdentity
): Promise<string | null> {
  const value = canonicalContactIdentity(identity.kind, identity.value);
  if (!value) return null;
  const candidates =
    identity.kind === 'phone' ? phoneVariants(value) : [value];
  try {
    for (const candidate of candidates) {
      const { data, error } = await db
        .from('contact_identities')
        .select('contact_id')
        .eq('account_id', accountId)
        .eq('kind', identity.kind)
        .eq('value', candidate)
        .maybeSingle();
      if (error) {
        warnIdentityTableOnce('lookup', error);
        return null;
      }
      if (data && typeof (data as { contact_id?: unknown }).contact_id === 'string') {
        return (data as { contact_id: string }).contact_id;
      }
    }
  } catch (err) {
    warnIdentityTableOnce('lookup', err);
  }
  return null;
}

async function findLegacyContactByIdentity(
  db: SupabaseClient,
  accountId: string,
  identity: ContactIdentity
): Promise<IdentityContactRow | null> {
  const value = canonicalContactIdentity(identity.kind, identity.value);
  if (!value) return null;

  if (identity.kind === 'phone') {
    const existing = await findExistingContact(db, accountId, value);
    return (existing as IdentityContactRow | null) ?? null;
  }

  const column = identity.kind === 'jid' ? 'wa_jid' : 'wa_lid';
  try {
    const { data, error } = await db
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .eq(column, value)
      .maybeSingle();
    if (!error && data) return data as IdentityContactRow;
  } catch {
    // fall through to the secondary lookup below
  }
  if (identity.kind === 'lid') {
    // Legacy rows occasionally stored a LID in wa_jid.
    try {
      const { data, error } = await db
        .from('contacts')
        .select('*')
        .eq('account_id', accountId)
        .eq('wa_jid', value)
        .maybeSingle();
      if (!error && data) return data as IdentityContactRow;
    } catch {
      // ignore
    }
  }
  return null;
}

/** Find one contact by an identity (alias table first, legacy columns second). */
export async function findContactByIdentity(
  db: SupabaseClient,
  accountId: string,
  identity: ContactIdentity
): Promise<IdentityContactRow | null> {
  const aliasId = await lookupContactIdByIdentity(db, accountId, identity);
  if (aliasId) {
    const row = await getContactRow(db, accountId, aliasId);
    if (row) return row;
  }
  return findLegacyContactByIdentity(db, accountId, identity);
}

/**
 * Find every distinct contact that matches any of `identities`.
 *
 * When an identity is already carried in a matched contact's own columns
 * we skip re-querying it (unique column indexes guarantee no other row
 * can hold the same value). Otherwise both the alias table and the
 * legacy column are consulted so a cross-column duplicate is discovered
 * and can be merged.
 */
export async function findMatchingContacts(
  db: SupabaseClient,
  accountId: string,
  identities: readonly ContactIdentity[],
  options: { knownContacts?: readonly IdentityContactRow[] } = {}
): Promise<IdentityContactRow[]> {
  const matches: IdentityContactRow[] = [];
  const add = (contact: IdentityContactRow | null) => {
    if (!contact || typeof contact.id !== 'string') return;
    if (!matches.some((m) => m.id === contact.id)) matches.push(contact);
  };
  for (const contact of options.knownContacts ?? []) add(contact);

  for (const identity of dedupeIdentities([...identities])) {
    if (matches.some((c) => contactCoversIdentity(c, identity))) continue;
    const aliasId = await lookupContactIdByIdentity(db, accountId, identity);
    let found: IdentityContactRow | null = null;
    if (aliasId) {
      found = await getContactRow(db, accountId, aliasId);
      if (found) add(found);
    }
    if (!found || !contactCoversIdentity(found, identity)) {
      const legacy = await findLegacyContactByIdentity(db, accountId, identity);
      if (legacy) add(legacy);
    }
  }
  return matches;
}

/**
 * Persist canonical aliases for a contact (best-effort). Existing aliases
 * owned by another contact are never stolen (ON CONFLICT DO NOTHING).
 */
export async function registerContactIdentities(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  identities: readonly ContactIdentity[]
): Promise<void> {
  const rows = dedupeIdentities([...identities]).map((identity) => ({
    account_id: accountId,
    contact_id: contactId,
    kind: identity.kind,
    value: identity.value,
  }));
  if (rows.length === 0) return;
  try {
    const { error } = await db
      .from('contact_identities')
      .upsert(rows, {
        onConflict: 'account_id,kind,value',
        ignoreDuplicates: true,
      });
    if (error) warnIdentityTableOnce('register', error);
  } catch (err) {
    warnIdentityTableOnce('register', err);
  }
}

/**
 * Persist a LID ↔ PN mapping (atomic upsert RPC; replaces stale
 * contradictory pairings). Returns true when persisted.
 */
export async function recordLidMapping(
  db: SupabaseClient,
  accountId: string,
  lid: string | null | undefined,
  pn: string | null | undefined
): Promise<boolean> {
  const canonicalLid = canonicalContactIdentity('lid', lid);
  const canonicalPn = canonicalContactIdentity('jid', pn);
  if (!canonicalLid || !canonicalPn) return false;
  try {
    const { error } = await db.rpc('record_contact_lid_mapping', {
      p_account_id: accountId,
      p_lid: canonicalLid,
      p_pn: canonicalPn,
    });
    if (error) {
      warnIdentityTableOnce('lid mapping', error);
      return false;
    }
    return true;
  } catch (err) {
    warnIdentityTableOnce('lid mapping', err);
    return false;
  }
}

/** Record a LID↔PN mapping whenever the identity carries both sides. */
export async function recordLidMappingFromIdentity(
  db: SupabaseClient,
  accountId: string,
  identity: Pick<WaIdentity, 'lid' | 'jid' | 'phone'>
): Promise<boolean> {
  const lid = canonicalContactIdentity('lid', identity.lid);
  if (!lid) return false;
  let pn = canonicalContactIdentity('jid', identity.jid);
  if (!pn) {
    const phone = canonicalContactIdentity('phone', identity.phone);
    if (phone && isValidE164(phone)) pn = `${phone}@s.whatsapp.net`;
  }
  if (!pn) return false;
  return recordLidMapping(db, accountId, lid, pn);
}

/** Look up a persisted LID↔PN mapping by lid, pn or phone. */
export async function lookupLidMapping(
  db: SupabaseClient,
  accountId: string,
  query: { lid?: string | null; pn?: string | null; phone?: string | null }
): Promise<LidMapping | null> {
  const lid = canonicalContactIdentity('lid', query.lid);
  const pn = canonicalContactIdentity('jid', query.pn);
  const phone = canonicalContactIdentity('phone', query.phone);
  const column = lid ? 'lid' : pn ? 'pn' : phone ? 'phone' : null;
  const value = lid ?? pn ?? phone;
  if (!column || !value) return null;
  try {
    const { data, error } = await db
      .from('contact_lid_mappings')
      .select('lid, pn, phone')
      .eq('account_id', accountId)
      .eq(column, value)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as { lid?: unknown; pn?: unknown; phone?: unknown };
    if (typeof row.lid !== 'string' || typeof row.pn !== 'string') return null;
    return {
      lid: row.lid,
      pn: row.pn,
      phone: typeof row.phone === 'string' ? row.phone : '',
    };
  } catch (err) {
    warnIdentityTableOnce('lid mapping lookup', err);
    return null;
  }
}

/**
 * Fill in the other side of a LID ↔ PN pairing from persisted mappings.
 * Never invents an identifier: only returns identifiers the mapping
 * table or the delivery itself supplied.
 */
export async function enrichIdentityWithLidMapping(
  db: SupabaseClient,
  accountId: string,
  identity: WaIdentity
): Promise<WaIdentity> {
  const next: WaIdentity = { ...identity };
  if (identity.lid && (!identity.jid || !identity.phone)) {
    const mapping = await lookupLidMapping(db, accountId, { lid: identity.lid });
    if (mapping) {
      if (!next.jid) next.jid = mapping.pn;
      if (!next.phone) {
        next.phone =
          mapping.phone || mapping.pn.split('@')[0] || next.phone;
      }
    }
  } else if (!identity.lid && (identity.jid || identity.phone)) {
    const mapping = await lookupLidMapping(db, accountId, {
      pn: identity.jid,
      phone: identity.phone,
    });
    if (mapping && !next.lid) next.lid = mapping.lid;
  }
  return next;
}

/**
 * Merge `loserId` into `survivorId` through the transactional
 * `merge_contacts` RPC (same account; no data loss).
 */
export async function mergeContacts(
  db: SupabaseClient,
  accountId: string,
  survivorId: string,
  loserId: string
): Promise<MergeContactsResult> {
  if (!survivorId || !loserId || survivorId === loserId) {
    return { ok: false, error: 'invalid merge pair' };
  }
  try {
    const { data, error } = await db.rpc('merge_contacts', {
      p_account_id: accountId,
      p_survivor_id: survivorId,
      p_loser_id: loserId,
    });
    if (error) {
      return { ok: false, error: errorMessage(error) };
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'merge_contacts returned no result' };
    }
    const result = data as Record<string, unknown>;
    if (result.merged !== true) {
      return { ok: false, error: 'merge_contacts did not report success' };
    }
    identityHealth.mergesSucceeded += 1;
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * Merge every matched contact into the oldest one (the deterministic
 * survivor rule: `created_at`, then id — see `pickMergeSurvivor`).
 * Returns the survivor (refetched when a merge succeeded), how many
 * merges landed, and whether any merge still failed after its retry.
 *
 * A failed merge is retried once immediately (transient RPC failures
 * such as lock timeouts); if it fails again the merge fails open to the
 * survivor, the duplicate is left in place for a later delivery to
 * retry, and the failure is counted in `getContactIdentityHealth()`.
 */
export async function mergeMatchedContacts(
  db: SupabaseClient,
  accountId: string,
  contacts: readonly IdentityContactRow[]
): Promise<{
  survivor: IdentityContactRow;
  merged: number;
  failed: boolean;
}> {
  const survivorRow = pickMergeSurvivor(contacts);
  let survivor = survivorRow;
  const losers = contacts.filter((contact) => contact.id !== survivorRow.id);
  let merged = 0;
  let failed = false;
  for (const loser of losers) {
    let outcome = await mergeContacts(db, accountId, survivor.id, loser.id);
    if (!outcome.ok) {
      outcome = await mergeContacts(db, accountId, survivor.id, loser.id);
    }
    if (outcome.ok) {
      merged += 1;
      console.info(
        `[identity] contact auto-merge: survivor=${survivor.id} loser=${loser.id}`
      );
    } else {
      failed = true;
      const message = outcome.error ?? 'unknown error';
      identityHealth.mergeFailures += 1;
      recordFailure('merge', message);
      console.warn('[identity] contact merge failed:', message);
    }
  }
  if (merged > 0) {
    const refreshed = await getContactRow(db, accountId, survivor.id);
    if (refreshed) survivor = refreshed;
  }
  return { survivor, merged, failed };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Default cap on alias-matched contact ids merged into one search
 * surface's filter. Raised from 50 to 100 in Phase 22.3 (LIM-025) so a
 * heavily merged address book still surfaces every alias match; callers
 * can pass a smaller/larger limit up to `CONTACT_IDENTITY_SEARCH_LIMIT_MAX`.
 */
export const CONTACT_IDENTITY_SEARCH_LIMIT = 100;
export const CONTACT_IDENTITY_SEARCH_LIMIT_MAX = 200;

/** Escape LIKE metacharacters so a term like `50_off` matches literally. */
function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Contact ids whose alias value matches a free-text search term. Lets
 * search surfaces find a merged contact by a secondary phone/identifier
 * that is no longer in its primary column. Best effort: returns [] when
 * the alias table is unavailable (and counts the failure).
 *
 * Results are ordered by contact id so a truncated result set is stable
 * across requests; the returned ids are de-duplicated.
 */
export async function searchContactIdsByIdentity(
  db: SupabaseClient,
  accountId: string,
  rawSearch: string,
  limit = CONTACT_IDENTITY_SEARCH_LIMIT
): Promise<string[]> {
  const term = phoneSearchDigits(rawSearch) ?? sanitizeContactSearch(rawSearch);
  if (!term) return [];
  const capped = Math.min(
    Math.max(1, Math.trunc(limit) || CONTACT_IDENTITY_SEARCH_LIMIT),
    CONTACT_IDENTITY_SEARCH_LIMIT_MAX
  );
  try {
    const { data, error } = await db
      .from('contact_identities')
      .select('contact_id')
      .eq('account_id', accountId)
      .ilike('value', `%${escapeLikeTerm(term)}%`)
      .order('contact_id', { ascending: true })
      .limit(capped);
    if (error) {
      warnIdentityTableOnce('search', error);
      return [];
    }
    if (!Array.isArray(data)) return [];
    return [
      ...new Set(
        (data as { contact_id?: unknown }[])
          .map((row) => row.contact_id)
          .filter(
            (id): id is string =>
              typeof id === 'string' && UUID_PATTERN.test(id)
          )
      ),
    ];
  } catch (err) {
    warnIdentityTableOnce('search', err);
    return [];
  }
}

/** Append `id.in.(...)` for alias-matched contacts to a PostgREST or-filter. */
export function appendIdentityIdsToContactFilter(
  filter: string | null,
  contactIds: readonly string[]
): string | null {
  const ids = [
    ...new Set(contactIds.filter((id) => UUID_PATTERN.test(id))),
  ];
  if (ids.length === 0) return filter;
  const clause = `id.in.(${ids.join(',')})`;
  return filter ? `${filter},${clause}` : clause;
}

/**
 * Phone identity match with an `exact` flag for the contact form:
 * an alias hit is exact (same normalized digits), a legacy row is exact
 * only when its normalized phone equals the input digits.
 */
export async function findPhoneIdentityMatch(
  db: SupabaseClient,
  accountId: string,
  phone: string | null | undefined
): Promise<{ contact: IdentityContactRow; exact: boolean } | null> {
  const value = canonicalContactIdentity('phone', phone);
  if (!value) return null;
  const aliasId = await lookupContactIdByIdentity(db, accountId, {
    kind: 'phone',
    value,
  });
  if (aliasId) {
    const row = await getContactRow(db, accountId, aliasId);
    if (row) return { contact: row, exact: true };
  }
  const legacy = await findExistingContact(db, accountId, value);
  if (!legacy) return null;
  const row = legacy as IdentityContactRow;
  const exact = normalizePhone(row.phone ?? '') === value;
  return { contact: row, exact };
}

/** Phone-only convenience wrapper used by phone-based contact paths. */
export async function findContactByPhoneIdentity(
  db: SupabaseClient,
  accountId: string,
  phone: string | null | undefined
): Promise<IdentityContactRow | null> {
  const value = canonicalContactIdentity('phone', phone);
  if (!value) return null;
  const aliasId = await lookupContactIdByIdentity(db, accountId, {
    kind: 'phone',
    value,
  });
  if (aliasId) {
    const row = await getContactRow(db, accountId, aliasId);
    if (row) return row;
  }
  const legacy = await findExistingContact(db, accountId, value);
  return (legacy as IdentityContactRow | null) ?? null;
}

export { phonesMatch };
