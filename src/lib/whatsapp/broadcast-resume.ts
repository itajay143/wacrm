// ============================================================
// Broadcast resume / retry (issue #472).
//
// The dashboard wizard drives its own send loop from the browser tab
// that started the campaign, so closing the tab abandons the campaign
// mid-flight: the remaining recipients stay 'pending' and the
// broadcast sits in 'sending' forever. This module is the recovery —
// and the same machinery answers the reporter's other two asks,
// "reprocess pending" and "reprocess failed".
//
// It deliberately reuses `deliverBroadcast` rather than growing a
// second fan-out loop: same phone-variant retry, same per-recipient
// stamping, same trigger-owned counts.
//
// What it does NOT do is move the *initial* send server-side. The
// wizard still owns that; this makes an abandoned one recoverable.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError, type BroadcastPlan } from '@/lib/whatsapp/broadcast-core';
import { finalizeBroadcastStatus } from '@/lib/whatsapp/broadcast-status';
import {
  normalizeProvider,
  type WhatsAppProvider,
} from '@/lib/whatsapp/transport';
import { DELIVERY_LOCK_STALE_MS } from '@/lib/whatsapp/broadcast-delivery-lease';
import { chunk } from '@/lib/supabase/paged-query';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils';
import { resolveBaileysSendTarget } from '@/lib/whatsapp/wa-identity';

/** Which recipients a resume pass picks up. */
export type ResumeScope = 'pending' | 'failed' | 'all';

export const RESUME_SCOPES: readonly ResumeScope[] = [
  'pending',
  'failed',
  'all',
];

/**
 * Recipients delivered per resume request. One pass runs inside
 * `after()`, so it is bounded by the host's function timeout — the cap
 * keeps a 5 000-recipient backlog from being one un-completable unit
 * of work. Whatever is left stays 'pending' and the caller is told how
 * many, so the UI can offer Resume again. Matches the public API's
 * per-request recipient cap.
 */
export const RESUME_MAX_PER_REQUEST = 1000;

export const RESUME_MAX_SCAN_PAGES = 25;

/**
 * Normalize an untrusted `scope` input. Missing means 'pending'; any
 * other unknown value (including 'cancelled' — a broadcast status, not
 * a resume scope) is rejected so a stale client cannot re-send pending
 * recipients.
 */
export function parseResumeScope(raw: unknown): ResumeScope | null {
  if (raw === undefined || raw === null) return 'pending';
  return RESUME_SCOPES.includes(raw as ResumeScope) ? (raw as ResumeScope) : null;
}

function scopeStatuses(scope: ResumeScope): string[] {
  if (scope === 'pending') return ['pending'];
  if (scope === 'failed') return ['failed'];
  return ['pending', 'failed'];
}

/**
 * Take the delivery lock for a broadcast.
 *
 * One conditional UPDATE, so the claim is atomic: a concurrent caller's
 * WHERE no longer matches and it gets `false`. Returns false when the
 * broadcast doesn't exist on this account, too — the caller treats both
 * as "not yours to run".
 */
export async function claimBroadcastDelivery(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  now: Date = new Date()
): Promise<boolean> {
  const staleCutoff = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS
  ).toISOString();

  const { data, error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: now.toISOString(), delivery_lease_until: null })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .or(
      `and(or(delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}),or(delivery_lease_until.is.null,delivery_lease_until.lt.${now.toISOString()}))`
    )
    .select('id');

  if (error) {
    console.error('[broadcast-resume] claim failed:', error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

/** Release the delivery lock. Best-effort; a stale lock self-expires. */
export async function releaseBroadcastDelivery(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  const { error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: null })
    .eq('id', broadcastId);
  if (error) {
    console.error('[broadcast-resume] release failed:', error.message);
  }
}

export interface ResumePlan {
  plan: BroadcastPlan;
  /** In-scope recipients left over after the per-request cap. */
  remaining: number;
  /**
   * In-scope rows that can never send because their contact has no
   * usable phone. Stamped 'failed' by {@link planBroadcastResume} so
   * they stop blocking the broadcast's terminal status.
   */
  unsendable: number;
}

interface RecipientContact {
  phone?: string | null;
  wa_jid?: string | null;
  wa_lid?: string | null;
}

interface RecipientRow {
  id: string;
  template_params: unknown;
  contact: RecipientContact | RecipientContact[] | null;
}

/** Supabase renders an embedded to-one join as an object or a 1-array. */
function contactOf(row: RecipientRow): RecipientContact | null {
  const c = Array.isArray(row.contact) ? row.contact[0] : row.contact;
  return c ?? null;
}

interface RecipientTarget {
  phone: string;
  target?: string;
}

/**
 * Resolve a recipient's send target. Cloud API accounts can only send
 * to a phone number; WhatsApp Web (Baileys) accounts fall back to the
 * contact's JID/LID when no usable phone number is on file, so a
 * LID-only contact is still reachable.
 */
function contactSendTarget(
  row: RecipientRow,
  provider: WhatsAppProvider,
): RecipientTarget | null {
  const contact = contactOf(row);
  const sanitized = sanitizePhoneForMeta(contact?.phone ?? '');
  if (isValidE164(sanitized)) return { phone: sanitized };
  if (provider === 'baileys') {
    const jidTarget = resolveBaileysSendTarget(contact);
    if (jidTarget) return { phone: '', target: jidTarget.jid };
  }
  return null;
}

/**
 * Build a {@link BroadcastPlan} for the recipients of an existing
 * broadcast that still need sending.
 *
 * Params come off the recipient rows (frozen at plan time by migration
 * 038) rather than being re-resolved from contact data, so a resume
 * sends what the original pass would have sent even if the contact has
 * been edited since.
 *
 * Throws {@link BroadcastError}; the route maps it.
 */
export async function planBroadcastResume(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  scope: ResumeScope
): Promise<ResumePlan> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select('id, status, template_name, template_language')
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (bcError || !broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }
  // Cancelled is terminal: resuming (including force-resume) would
  // message recipients the user explicitly cancelled.
  if ((broadcast as { status?: string }).status === 'cancelled') {
    throw new BroadcastError(
      'broadcast_cancelled',
      'This broadcast was cancelled and cannot be resumed',
      409
    );
  }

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

  const statuses = scopeStatuses(scope);
  const sendable: { row: RecipientRow; target: RecipientTarget }[] = [];
  const unsendable: string[] = [];
  let inScopeCount: number | null = null;
  let scanned = 0;

  for (
    let page = 0;
    page < RESUME_MAX_SCAN_PAGES && sendable.length < RESUME_MAX_PER_REQUEST;
    page++
  ) {
    const from = page * RESUME_MAX_PER_REQUEST;
    const {
      data: rawRows,
      count,
      error: recError,
    } = await db
      .from('broadcast_recipients')
      .select('id, template_params, contact:contacts(phone, wa_jid, wa_lid)', {
        count: 'exact',
      })
      .eq('broadcast_id', broadcastId)
      .in('status', statuses)
      // Oldest first, so repeated capped passes chew through the backlog
      // in a stable order instead of re-picking the same slice.
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + RESUME_MAX_PER_REQUEST - 1);

    if (recError) {
      console.error('[broadcast-resume] recipient load failed:', recError.message);
      throw new BroadcastError('internal', 'Failed to load recipients', 500);
    }

    const rows = (rawRows ?? []) as RecipientRow[];
    if (page === 0) inScopeCount = count ?? null;
    scanned += rows.length;

    // A recipient whose contact has no usable phone (or, on WhatsApp
    // Web, no JID/LID either) can never send. Stamp it failed now:
    // leaving it 'pending' would keep the broadcast in 'sending'
    // forever, which is the very symptom being fixed.
    for (const row of rows) {
      const target = contactSendTarget(row, provider);
      if (target) sendable.push({ row, target });
      else unsendable.push(row.id);
    }

    if (rows.length < RESUME_MAX_PER_REQUEST) break;
  }

  const unsendableMessage =
    provider === 'baileys'
      ? 'No phone or WhatsApp address on contact'
      : 'No valid phone number on contact';
  for (const ids of chunk(unsendable)) {
    const { error: unsendableErr } = await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: unsendableMessage,
      })
      .in('id', ids)
      .eq('broadcast_id', broadcastId);
    if (unsendableErr) {
      throw new BroadcastError(
        'internal',
        `Failed to mark unsendable recipients: ${unsendableErr.message}`,
        500
      );
    }
  }

  const slice = sendable.slice(0, RESUME_MAX_PER_REQUEST);
  const unloaded = Math.max(0, (inScopeCount ?? scanned) - scanned);
  const remaining = sendable.length - slice.length + unloaded;

  if (slice.length === 0 && remaining === 0) {
    // Every in-scope row was unsendable and just stamped failed; settle
    // the broadcast instead of leaving it in `sending` forever.
    await finalizeBroadcastStatus(db, accountId, broadcastId);
    throw new BroadcastError(
      'nothing_to_resume',
      scope === 'failed'
        ? 'This broadcast has no failed recipients to retry'
        : 'This broadcast has no recipients left to send',
      400
    );
  }

  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    broadcast.template_name,
    broadcast.template_language,
    provider
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      provider === 'baileys'
        ? 'Template row is malformed locally — edit it in Settings → Templates and try again.'
        : 'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before resuming.',
      500
    );
  }
  if (provider === 'baileys' && !resolvedTemplate.row) {
    throw new BroadcastError(
      'template_not_found',
      'Template not found locally — create it in Settings → Templates before resuming.',
      400
    );
  }

  const plan: BroadcastPlan = {
    broadcastId,
    accountId,
    provider,
    templateName: broadcast.template_name,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    // Only Cloud API sends use the Meta token; a Baileys account keeps
    // sending even if the retained token cannot be decrypted.
    accessToken:
      provider === 'cloud_api' && config.access_token
        ? decrypt(config.access_token)
        : '',
    templateRow: resolvedTemplate.row,
    planned: slice.map(({ row, target }) => ({
      recipientRowId: row.id,
      phone: target.phone,
      ...(target.target ? { target: target.target } : {}),
      params: Array.isArray(row.template_params)
        ? row.template_params.filter((p): p is string => typeof p === 'string')
        : [],
    })),
    rejected: 0,
  };

  return { plan, remaining, unsendable: unsendable.length };
}

/**
 * Put the broadcast back into `sending` for the duration of the pass,
 * so the detail page reads as in-flight rather than as a finished
 * campaign that is quietly still working.
 */
export async function markBroadcastSending(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  // Never revive a cancelled broadcast (a cancel can race the resume).
  await db
    .from('broadcasts')
    .update({ status: 'sending', updated_at: new Date().toISOString() })
    .eq('id', broadcastId)
    .in('status', ['draft', 'scheduled', 'sending', 'sent', 'failed']);
}
