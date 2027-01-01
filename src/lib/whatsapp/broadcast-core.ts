// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — enqueue each recipient's template into the
//                        worker's paced WhatsApp Web outbound queue.
//
// Recipient rows carry `whatsapp_message_id`, so inbound status events
// (which match on that column) update delivered/read for API
// broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  normalizeProvider,
  type WhatsAppProvider,
} from '@/lib/whatsapp/transport';
import {
  normalizePhone,
  parseInternationalPhone,
  phoneVariants,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import {
  enqueueBroadcastRecipients,
  type EnqueueResult,
} from '@/lib/whatsapp/broadcast-queue';
import { finalizeBroadcastStatus } from '@/lib/whatsapp/broadcast-status';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';
import { isUniqueViolation, normalizeKey, pickBestPhoneMatch } from '@/lib/contacts/dedupe';

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
}

interface PlannedRecipient {
  recipientRowId: string;
  /** Sanitized E.164 digits, or '' when `target` carries a WhatsApp Web JID. */
  phone: string;
  /** WhatsApp Web JID target for contacts without a phone number. */
  target?: string;
  params: string[];
}

export interface BroadcastPlan {
  broadcastId: string;
  accountId: string;
  provider: WhatsAppProvider;
  templateName: string;
  templateLanguage: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
}

export interface CreatedBroadcastPlan extends BroadcastPlan {
  duplicates: number;
}

const MAX_RECIPIENTS = 1000;
const CONTACT_LOOKUP_CHUNK = 100;

/**
 * Resolve broadcast recipients to contact ids in bulk. Keeps the same
 * fuzzy phone-variant matching as `findOrCreateContact` (and its
 * unique-violation race backstop) while avoiding one query per
 * recipient inside the request timeout.
 */
async function resolveBroadcastContacts(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  recipients: { phone: string; params: string[] }[]
): Promise<{ contactId: string; phone: string; params: string[] }[]> {
  const uniquePhones = [...new Set(recipients.map((r) => r.phone))];
  const candidates: { id: string; phone: string }[] = [];

  for (let i = 0; i < uniquePhones.length; i += CONTACT_LOOKUP_CHUNK) {
    const slice = uniquePhones.slice(i, i + CONTACT_LOOKUP_CHUNK);
    const variants = [
      ...new Set(slice.flatMap((phone) => phoneVariants(normalizePhone(phone)))),
    ];
    const { data, error } = await db
      .from('contacts')
      .select('id, phone')
      .eq('account_id', accountId)
      .in('phone_normalized', variants);
    if (error) {
      console.error('[broadcast-core] contact preload failed:', error.message);
      throw new BroadcastError('internal', 'Failed to resolve broadcast contacts', 500);
    }
    for (const row of (data ?? []) as { id: string; phone: string }[]) {
      candidates.push(row);
    }
  }

  // Alias matches cover secondary phones preserved from a merged duplicate
  // (best effort; older schemas / test doubles without contact_identities
  // simply fall through to the primary phone columns).
  const aliasMatches = new Map<string, string>();
  try {
    const allVariants = [
      ...new Set(
        uniquePhones.flatMap((phone) => phoneVariants(normalizePhone(phone)))
      ),
    ];
    for (let i = 0; i < allVariants.length; i += CONTACT_LOOKUP_CHUNK) {
      const slice = allVariants.slice(i, i + CONTACT_LOOKUP_CHUNK);
      const { data, error } = await db
        .from('contact_identities')
        .select('contact_id, value')
        .eq('account_id', accountId)
        .eq('kind', 'phone')
        .in('value', slice);
      if (!error && Array.isArray(data)) {
        for (const row of data as { contact_id?: unknown; value?: unknown }[]) {
          if (
            typeof row.contact_id === 'string' &&
            typeof row.value === 'string'
          ) {
            aliasMatches.set(row.value, row.contact_id);
          }
        }
      }
    }
  } catch {
    // best effort
  }

  const matched = new Map<string, string>();
  const missing: string[] = [];
  for (const phone of uniquePhones) {
    const best = pickBestPhoneMatch(candidates, phone);
    if (best) {
      matched.set(phone, best.id);
      continue;
    }
    const aliasId = phoneVariants(normalizePhone(phone))
      .map((variant) => aliasMatches.get(variant))
      .find((id): id is string => typeof id === 'string');
    if (aliasId) matched.set(phone, aliasId);
    else missing.push(phone);
  }

  if (missing.length > 0) {
    const { data: created, error } = await db
      .from('contacts')
      .insert(
        missing.map((phone) => ({
          account_id: accountId,
          user_id: auditUserId,
          phone,
          name: phone,
          email: null,
          company: null,
        }))
      )
      .select('id, phone');

    if (!error && Array.isArray(created)) {
      const createdByKey = new Map<string, string>();
      for (const row of created as { id: string; phone: string }[]) {
        createdByKey.set(normalizeKey(row.phone), row.id);
      }
      for (const phone of missing) {
        const id = createdByKey.get(normalizeKey(phone));
        if (id) matched.set(phone, id);
        else {
          const fallback = await findOrCreateContact(db, accountId, auditUserId, {
            phone: `+${phone}`,
          });
          matched.set(phone, fallback.id);
        }
      }
    } else if (error && isUniqueViolation(error)) {
      // Lost a race against a concurrent create — fall back to the
      // per-phone dedupe path, which re-resolves the winner.
      for (const phone of missing) {
        const fallback = await findOrCreateContact(db, accountId, auditUserId, {
          phone: `+${phone}`,
        });
        matched.set(phone, fallback.id);
      }
    } else {
      console.error('[broadcast-core] contact bulk insert failed:', error);
      throw new BroadcastError('internal', 'Failed to resolve broadcast contacts', 500);
    }
  }

  return recipients.map((r) => ({
    contactId: matched.get(r.phone)!,
    phone: r.phone,
    params: r.params,
  }));
}

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / a DB failure — nothing is sent in this phase.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<CreatedBroadcastPlan> {
  const { name, templateName, recipients } = params;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  // Config (fail fast + provides the audit trail owner already resolved
  // by the caller).
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const provider = normalizeProvider(config.provider);
  if (provider !== 'baileys') {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp Cloud API is no longer supported. Connect your WhatsApp number via WhatsApp Web in Settings → WhatsApp.',
      400
    );
  }

  // Template row (once) for local rendering; guard a malformed local
  // row rather than N identical opaque failures.
  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    templateName,
    params.templateLanguage
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — edit it in Settings → Templates and try again.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;
  // Templates render locally, so the row must exist before we persist a
  // broadcast and enqueue its recipients.
  if (!templateRow) {
    throw new BroadcastError(
      'template_not_found',
      'Template not found locally — create it in Settings → Templates before broadcasting.',
      400
    );
  }

  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  // `to` is raw integrator input, so the leading `+` is required — a
  // national-format number would otherwise be delivered to whichever
  // country its leading digits spell (issue #586).
  const validRecipients: { phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    validRecipients.push({
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Resolve every recipient to a contact in bulk (one preload query per
  // 100 phones + one insert for the new ones) instead of ~2 round trips
  // per recipient, which could exhaust maxDuration on a 1 000-recipient
  // broadcast before the broadcast row was even persisted.
  const resolved = await resolveBroadcastContacts(
    db,
    accountId,
    auditUserId,
    validRecipients
  );

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  if (deduped.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  // Insert the parent broadcast and its recipient rows in ONE transaction
  // (migration 037's create_broadcast_with_recipients). Previously these
  // were two separate inserts: if the recipient insert failed, the parent
  // was already persisted with status 'sending' and no recipients, leaving
  // an orphaned campaign that looked like it was sending but had no
  // delivery plan (issue #370). The function body is atomic, so a recipient
  // failure now rolls the parent back and nothing orphaned survives.
  const { data: createdRows, error: createErr } = await db.rpc(
    'create_broadcast_with_recipients',
    {
      p_account_id: accountId,
      p_user_id: auditUserId,
      p_name: name || `API broadcast (${templateName})`,
      p_template_name: templateName,
      p_template_language: resolvedTemplate.language,
      p_total_recipients: deduped.length,
      p_contact_ids: deduped.map((r) => r.contactId),
      // Frozen per-recipient params (migration 038) — without them a
      // resume of this broadcast has no way to reconstruct {{1}}.
      p_template_params: deduped.map((r) => r.params),
    }
  );
  if (createErr || !createdRows || createdRows.length === 0) {
    console.error('[broadcast-core] create broadcast error:', createErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  const broadcastId = createdRows[0].broadcast_id as string;

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(deduped.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = createdRows.map(
    (row: { recipient_id: string; contact_id: string }) => {
      const r = byContact.get(row.contact_id)!;
      return { recipientRowId: row.recipient_id, phone: r.phone, params: r.params };
    }
  );

  return {
    broadcastId,
    accountId,
    provider,
    templateName,
    templateLanguage: resolvedTemplate.language,
    templateRow,
    planned,
    rejected,
    duplicates: resolved.length - deduped.length,
  };
}

/**
 * Enqueue a {@link BroadcastPlan} for the Baileys worker instead of
 * sending inline. One queue row per recipient (idempotency key
 * `broadcast:<broadcastId>:<recipientId>`), carrying the template row
 * snapshot so the worker renders the same content.
 */
export async function enqueueBroadcastPlan(
  db: SupabaseClient,
  plan: BroadcastPlan
): Promise<EnqueueResult> {
  return enqueueBroadcastRecipients(db, {
    accountId: plan.accountId,
    broadcastId: plan.broadcastId,
    templateName: plan.templateName,
    templateLanguage: plan.templateLanguage,
    templateRow: plan.templateRow,
    recipients: plan.planned.map((recipient) => ({
      recipientRowId: recipient.recipientRowId,
      phone: recipient.phone,
      ...(recipient.target ? { target: recipient.target } : {}),
      params: recipient.params,
    })),
    // Retries (resume scope 'failed'/'all') put recipient rows back to
    // pending until the worker reports the new outcome.
    resetRecipientsToPending: true,
  });
}

/**
 * Fan out a {@link BroadcastPlan}: enqueue each recipient's template into
 * the worker's paced WhatsApp Web outbound queue. Designed to run inside
 * `after()`.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * advances them automatically, and later delivery/read status events
 * keep advancing them. We therefore never write those columns here —
 * only the terminal `status` (via {@link finalizeBroadcastStatus}).
 */
export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan
): Promise<void> {
  const result = await enqueueBroadcastPlan(db, plan);
  // Nothing queued and nothing already in flight — settle now so the
  // campaign does not sit in `sending` waiting for a worker row that
  // will never exist.
  if (result.enqueued + result.requeued === 0 && result.skipped === 0) {
    await finalizeBroadcastStatus(db, plan.accountId, plan.broadcastId);
  }
}

export { finalizeBroadcastStatus };
