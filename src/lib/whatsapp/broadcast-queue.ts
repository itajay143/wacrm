// ============================================================
// Broadcast outbound queue (app side) — WhatsApp Web (Baileys).
//
// Browser-driven batches of 10 are fine for Meta's Cloud API but not
// for an unofficial WhatsApp Web session: sends must be paced by the
// worker (token bucket + jitter + backoff, stop on disconnect). For
// `provider = 'baileys'` accounts broadcasts therefore enqueue one row
// per recipient into `whatsapp_outbound_queue` (created by migration
// 078, owned by the Phase 2 worker) and the browser only polls status.
//
// This module owns the app-side half of that contract:
//   - `enqueueBroadcastRecipients` — idempotent insert / re-queue of
//     queue rows for a known recipient list (used by broadcast-core
//     `deliverBroadcast`, resume and the batch route).
//   - `enqueuePendingBroadcastRecipients` — load a broadcast's pending
//     recipients, stamp unsendable ones failed, enqueue the rest (used
//     by POST /api/whatsapp/broadcast/[id]/queue from the wizard).
//   - `getBroadcastQueueStatus` — poll view for the wizard hook and the
//     broadcast detail page.
//
// Queue row shape (agreed with Phase 2, migration 078):
//   id, account_id, kind, payload jsonb, idempotency_key unique,
//   status (queued|processing|sent|failed|cancelled), attempts,
//   next_attempt_at, lease_owner, lease_until, broadcast_id,
//   recipient_id, error, created_at, updated_at.
//
// Idempotency: one queue row per broadcast recipient, keyed
// `broadcast:<broadcastId>:<recipientId>`. Re-enqueueing a queued /
// processing / sent recipient is a no-op; a failed / cancelled row is
// reset to `queued` (retry) and its recipient row goes back to
// `pending` until the worker reports the outcome.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import type { MessageTemplate } from '@/types';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import { normalizeProvider } from '@/lib/whatsapp/transport';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import {
  isValidE164,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils';
import { resolveBaileysSendTarget } from '@/lib/whatsapp/wa-identity';
import { finalizeBroadcastStatus } from '@/lib/whatsapp/broadcast-status';
import { chunk, IN_CHUNK_SIZE } from '@/lib/supabase/paged-query';

export const OUTBOUND_QUEUE_TABLE = 'whatsapp_outbound_queue';
export const BROADCAST_QUEUE_KIND = 'template';

/** Rows inserted per upsert batch (PostgREST payload cap). */
export const ENQUEUE_BATCH_SIZE = 200;
/** Upper bound of pending recipients enqueued by one HTTP request. */
export const ENQUEUE_MAX_PER_REQUEST = 5000;
/** Recipients scanned per page while loading pending rows. */
export const ENQUEUE_SCAN_PAGE_SIZE = 500;

export const QUEUE_STATUSES = [
  'queued',
  'processing',
  'sent',
  'failed',
  'cancelled',
] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];

/**
 * Recipient statuses that already reached a terminal outcome for this
 * pass. A retry pass must never mint a fresh queue row for one of these
 * — the recipient would be messaged a second time.
 */
const FINISHED_RECIPIENT_STATUSES = new Set([
  'sent',
  'delivered',
  'read',
  'replied',
  'cancelled',
]);

/** Thrown by the queue helpers; routes map `code`/`status`. */
export class BroadcastQueueError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastQueueError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastTemplateQueuePayload {
  version: 1;
  accountId: string;
  broadcastId: string | null;
  recipientId: string | null;
  /** E.164 digits without the leading '+'. */
  to: string;
  templateName: string;
  templateLanguage: string;
  templateParams: string[];
  /** Snapshot of the local template row so the worker renders the same content. */
  template: MessageTemplate | null;
  messageParams?: SendTimeParams;
}

export interface EnqueueRecipient {
  recipientRowId: string;
  /** Sanitized E.164 digits (no leading '+'), or '' when `target` is set. */
  phone: string;
  /**
   * Explicit WhatsApp Web send target (JID) for a contact with no usable
   * phone number. Takes precedence over `phone` when building `payload.to`.
   */
  target?: string;
  params: string[];
  messageParams?: SendTimeParams;
}

export interface EnqueueBroadcastParams {
  accountId: string;
  broadcastId: string | null;
  templateName: string;
  templateLanguage: string;
  templateRow: MessageTemplate | null;
  recipients: EnqueueRecipient[];
  /**
   * Put re-queued (previously failed/cancelled) recipient rows back to
   * `pending` so counts reflect the retry while the worker works.
   */
  resetRecipientsToPending?: boolean;
}

export interface EnqueueResult {
  /** Brand-new queue rows. */
  enqueued: number;
  /** Previously failed/cancelled rows reset to queued. */
  requeued: number;
  /** Rows already queued / processing / sent — left untouched. */
  skipped: number;
}

export function broadcastQueueIdempotencyKey(
  broadcastId: string,
  recipientId: string,
): string {
  return `broadcast:${broadcastId}:${recipientId}`;
}

/**
 * Narrow untrusted request-body `messageParams` down to the send-time
 * template parameters the local renderer understands, dropping anything
 * else before it is stored in a queue payload.
 */
export function sanitizeTemplateMessageParams(
  value: unknown,
): SendTimeParams | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const out: SendTimeParams = {};
  if (Array.isArray(raw.body)) {
    const body = raw.body.filter((v): v is string => typeof v === 'string');
    if (body.length > 0) out.body = body;
  }
  if (typeof raw.headerText === 'string' && raw.headerText.trim()) {
    out.headerText = raw.headerText;
  }
  if (typeof raw.headerMediaUrl === 'string' && raw.headerMediaUrl.trim()) {
    out.headerMediaUrl = raw.headerMediaUrl.trim();
  }
  if (typeof raw.headerMediaId === 'string' && raw.headerMediaId.trim()) {
    out.headerMediaId = raw.headerMediaId.trim();
  }
  if (raw.buttonParams && typeof raw.buttonParams === 'object') {
    const params: Record<number, string> = {};
    for (const [key, v] of Object.entries(raw.buttonParams as Record<string, unknown>)) {
      const index = Number(key);
      if (Number.isInteger(index) && index >= 0 && typeof v === 'string') {
        params[index] = v;
      }
    }
    if (Object.keys(params).length > 0) out.buttonParams = params;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildBroadcastQueuePayload(input: {
  accountId: string;
  broadcastId: string | null;
  recipientId: string | null;
  to: string;
  templateName: string;
  templateLanguage: string;
  params: string[];
  templateRow: MessageTemplate | null;
  messageParams?: SendTimeParams;
}): BroadcastTemplateQueuePayload {
  return {
    version: 1,
    accountId: input.accountId,
    broadcastId: input.broadcastId,
    recipientId: input.recipientId,
    to: input.to,
    templateName: input.templateName,
    templateLanguage: input.templateLanguage,
    templateParams: input.params,
    template: input.templateRow,
    ...(input.messageParams ? { messageParams: input.messageParams } : {}),
  };
}

interface ExistingQueueRow {
  id: string;
  idempotency_key: string;
  status: QueueStatus;
}

/**
 * Idempotently enqueue queue rows for a known list of broadcast
 * recipients. New keys are inserted; failed/cancelled rows are reset to
 * `queued`; anything already in flight or delivered is skipped.
 */
export async function enqueueBroadcastRecipients(
  db: SupabaseClient,
  input: EnqueueBroadcastParams,
): Promise<EnqueueResult> {
  if (input.recipients.length === 0) {
    return { enqueued: 0, requeued: 0, skipped: 0 };
  }

  // A cancelled broadcast is terminal — never enqueue new rows for it
  // (a cancel can race a resume/queue request). The worker's claim RPC
  // also skips cancelled broadcasts as a database-level backstop.
  if (input.broadcastId) {
    const { data: broadcast, error: bcError } = await db
      .from('broadcasts')
      .select('status')
      .eq('id', input.broadcastId)
      .eq('account_id', input.accountId)
      .maybeSingle();
    if (bcError) {
      throw new BroadcastQueueError(
        'internal',
        `Failed to read broadcast: ${bcError.message}`,
        500,
      );
    }
    if ((broadcast as { status?: string } | null)?.status === 'cancelled') {
      throw new BroadcastQueueError(
        'broadcast_cancelled',
        'This broadcast was cancelled and cannot be queued',
        409,
      );
    }
  }

  const baseItems = input.recipients.map((recipient) => {
    const key =
      input.broadcastId && recipient.recipientRowId
        ? broadcastQueueIdempotencyKey(
            input.broadcastId,
            recipient.recipientRowId,
          )
        : `direct:${crypto.randomUUID()}`;
    return {
      key,
      recipient,
      row: {
        account_id: input.accountId,
        kind: BROADCAST_QUEUE_KIND,
        payload: buildBroadcastQueuePayload({
          accountId: input.accountId,
          broadcastId: input.broadcastId,
          recipientId: recipient.recipientRowId || null,
          to: recipient.target ?? recipient.phone,
          templateName: input.templateName,
          templateLanguage: input.templateLanguage,
          params: recipient.params,
          templateRow: input.templateRow,
          messageParams: recipient.messageParams,
        }),
        idempotency_key: key,
        status: 'queued',
        broadcast_id: input.broadcastId,
        recipient_id: recipient.recipientRowId || null,
      },
    };
  });

  // Look up which keys already exist (chunked so a 5k broadcast never
  // sends a giant `in()` filter). Scoped by account (and broadcast when
  // present) so a colliding key from another tenant can never be
  // requeued or overwritten.
  const existingByKey = new Map<string, ExistingQueueRow>();
  for (const keys of chunk(
    baseItems.map((i) => i.key),
    IN_CHUNK_SIZE,
  )) {
    let query = db
      .from(OUTBOUND_QUEUE_TABLE)
      .select('id, idempotency_key, status')
      .eq('account_id', input.accountId)
      .in('idempotency_key', keys);
    if (input.broadcastId) {
      query = query.eq('broadcast_id', input.broadcastId);
    }
    const { data, error } = await query;
    if (error) {
      throw new BroadcastQueueError(
        'internal',
        `Failed to read outbound queue: ${error.message}`,
        500,
      );
    }
    for (const row of (data ?? []) as ExistingQueueRow[]) {
      existingByKey.set(row.idempotency_key, row);
    }
  }

  // A pending recipient whose earlier queue row already finished
  // (`sent`) is a dead end: the worker's recipient update was lost, and
  // the idempotency key would skip it forever. Retry passes
  // (`resetRecipientsToPending`) get a fresh key so the row is actually
  // re-enqueued — unless the worker already finished the recipient
  // between planning and this call (in-flight row completed as `sent`).
  // Minting a fresh key for a sent/delivered/read/replied recipient
  // would message them twice.
  const finishedRecipientIds = new Set<string>();
  if (input.resetRecipientsToPending) {
    for (const item of baseItems) {
      if (
        existingByKey.get(item.key)?.status === 'sent' &&
        item.recipient.recipientRowId
      ) {
        finishedRecipientIds.add(item.recipient.recipientRowId);
      }
    }
  }
  const finishedRecipients = new Set<string>();
  if (finishedRecipientIds.size > 0) {
    for (const ids of chunk([...finishedRecipientIds], IN_CHUNK_SIZE)) {
      let recipientQuery = db
        .from('broadcast_recipients')
        .select('id, status')
        .in('id', ids);
      if (input.broadcastId) {
        recipientQuery = recipientQuery.eq('broadcast_id', input.broadcastId);
      }
      const { data, error } = await recipientQuery;
      if (error) {
        throw new BroadcastQueueError(
          'internal',
          `Failed to read broadcast recipients: ${error.message}`,
          500,
        );
      }
      for (const row of (data ?? []) as Array<{ id: string; status?: string }>) {
        if (row.status && FINISHED_RECIPIENT_STATUSES.has(row.status)) {
          finishedRecipients.add(row.id);
        }
      }
    }
  }
  const items = baseItems.map((item) => {
    const existing = existingByKey.get(item.key);
    if (existing?.status === 'sent' && input.resetRecipientsToPending) {
      const recipientId = item.recipient.recipientRowId;
      if (recipientId && finishedRecipients.has(recipientId)) {
        return item;
      }
      const freshKey = `${item.key}:retry:${crypto.randomUUID()}`;
      return {
        ...item,
        key: freshKey,
        row: { ...item.row, idempotency_key: freshKey },
      };
    }
    return item;
  });

  const toInsert = items.filter((i) => !existingByKey.has(i.key));
  const toRequeue = items.filter((i) => {
    const existing = existingByKey.get(i.key);
    return (
      existing &&
      (existing.status === 'failed' || existing.status === 'cancelled')
    );
  });
  const skipped = items.length - toInsert.length - toRequeue.length;

  for (const batch of chunk(
    toInsert.map((i) => i.row),
    ENQUEUE_BATCH_SIZE,
  )) {
    const { error } = await db
      .from(OUTBOUND_QUEUE_TABLE)
      .upsert(batch, { onConflict: 'idempotency_key', ignoreDuplicates: true });
    if (error) {
      throw new BroadcastQueueError(
        'internal',
        `Failed to enqueue broadcast recipients: ${error.message}`,
        500,
      );
    }
  }

  const nowIso = new Date().toISOString();
  const requeuedRecipientIds: string[] = [];
  for (const item of toRequeue) {
    const existing = existingByKey.get(item.key)!;
    let requeueQuery = db
      .from(OUTBOUND_QUEUE_TABLE)
      .update({
        status: 'queued',
        attempts: 0,
        next_attempt_at: nowIso,
        lease_owner: null,
        lease_until: null,
        error: null,
        payload: item.row.payload,
        updated_at: nowIso,
      })
      .eq('id', existing.id)
      .eq('account_id', input.accountId);
    if (input.broadcastId) {
      requeueQuery = requeueQuery.eq('broadcast_id', input.broadcastId);
    }
    const { error } = await requeueQuery;
    if (error) {
      throw new BroadcastQueueError(
        'internal',
        `Failed to re-queue broadcast recipient: ${error.message}`,
        500,
      );
    }
    if (item.recipient.recipientRowId) {
      requeuedRecipientIds.push(item.recipient.recipientRowId);
    }
  }

  if (input.resetRecipientsToPending && requeuedRecipientIds.length > 0) {
    for (const ids of chunk(requeuedRecipientIds, IN_CHUNK_SIZE)) {
      let resetQuery = db
        .from('broadcast_recipients')
        .update({ status: 'pending', error_message: null })
        .in('id', ids);
      if (input.broadcastId) {
        resetQuery = resetQuery.eq('broadcast_id', input.broadcastId);
      }
      const { error } = await resetQuery;
      if (error) {
        console.error(
          '[broadcast-queue] failed to reset requeued recipients:',
          error.message,
        );
      }
    }
  }

  return {
    enqueued: toInsert.length,
    requeued: toRequeue.length,
    skipped,
  };
}

export interface EnqueuePendingParams {
  accountId: string;
  broadcastId: string;
  messageParams?: SendTimeParams;
  maxPerRequest?: number;
}

export interface EnqueuePendingResult extends EnqueueResult {
  broadcastId: string;
  /** Pending recipients with no usable phone, stamped failed. */
  unsendable: number;
  /** Pending recipients left for the next call (over the cap). */
  remaining: number;
}

interface PendingContact {
  phone?: string | null;
  wa_jid?: string | null;
  wa_lid?: string | null;
}

interface PendingRecipientRow {
  id: string;
  template_params: unknown;
  contact: PendingContact | PendingContact[] | null;
}

/**
 * Resolve a recipient's send target: sanitized E.164 digits when the
 * contact has a valid phone, otherwise the contact's WhatsApp Web JID
 * (stored `wa_jid` / phone-derived / `wa_lid`) so LID-only contacts can
 * receive broadcasts too. Null when the contact has no address at all.
 */
function contactSendTarget(
  row: PendingRecipientRow,
): { phone: string; target?: string } | null {
  const c = Array.isArray(row.contact) ? row.contact[0] : row.contact;
  const sanitized = sanitizePhoneForMeta(c?.phone ?? '');
  if (isValidE164(sanitized)) return { phone: sanitized };
  const jidTarget = resolveBaileysSendTarget(c ?? null);
  if (jidTarget) return { phone: '', target: jidTarget.jid };
  return null;
}

/**
 * Load a broadcast's pending recipients and enqueue them for the worker.
 * Used by POST /api/whatsapp/broadcast/[id]/queue (wizard initial send).
 * Requires a Baileys account and a locally stored template row — the
 * worker renders the template with `template-render.ts`.
 */
export async function enqueuePendingBroadcastRecipients(
  db: SupabaseClient,
  params: EnqueuePendingParams,
): Promise<EnqueuePendingResult> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select('id, status, template_name, template_language')
    .eq('id', params.broadcastId)
    .eq('account_id', params.accountId)
    .maybeSingle();
  if (bcError || !broadcast) {
    throw new BroadcastQueueError('not_found', 'Broadcast not found', 404);
  }
  if ((broadcast as { status?: string }).status === 'cancelled') {
    throw new BroadcastQueueError(
      'broadcast_cancelled',
      'This broadcast was cancelled and cannot be queued',
      409,
    );
  }

  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('provider')
    .eq('account_id', params.accountId)
    .maybeSingle();
  if (configError || !config) {
    throw new BroadcastQueueError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400,
    );
  }
  if (normalizeProvider((config as { provider?: string | null }).provider) !== 'baileys') {
    throw new BroadcastQueueError(
      'not_baileys',
      'Queued broadcast sending is only used for WhatsApp Web (Baileys) accounts',
      400,
    );
  }

  const resolved = await resolveTemplateRow(
    db,
    params.accountId,
    broadcast.template_name,
    broadcast.template_language,
    'baileys'
  );
  if (resolved.malformed) {
    throw new BroadcastQueueError(
      'template_malformed',
      'Template row is malformed locally — edit it in Settings → Templates and try again.',
      500,
    );
  }
  if (!resolved.row) {
    throw new BroadcastQueueError(
      'template_not_found',
      'Template not found locally — create it in Settings → Templates before broadcasting.',
      400,
    );
  }

  const limit = params.maxPerRequest ?? ENQUEUE_MAX_PER_REQUEST;
  const sendable: EnqueueRecipient[] = [];
  const unsendable: string[] = [];
  let scanned = 0;
  let totalPending = 0;

  for (let page = 0; ; page++) {
    const from = page * ENQUEUE_SCAN_PAGE_SIZE;
    const { data: rawRows, count, error: recError } = await db
      .from('broadcast_recipients')
      .select('id, template_params, contact:contacts(phone, wa_jid, wa_lid)', {
        count: page === 0 ? 'exact' : undefined,
      })
      .eq('broadcast_id', params.broadcastId)
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + ENQUEUE_SCAN_PAGE_SIZE - 1);
    if (recError) {
      console.error('[broadcast-queue] pending recipient load failed:', recError.message);
      throw new BroadcastQueueError('internal', 'Failed to load recipients', 500);
    }
    if (page === 0) totalPending = count ?? 0;

    const rows = (rawRows ?? []) as PendingRecipientRow[];
    if (rows.length === 0) break;
    scanned += rows.length;

    for (const row of rows) {
      const target = contactSendTarget(row);
      if (!target) {
        unsendable.push(row.id);
        continue;
      }
      sendable.push({
        recipientRowId: row.id,
        phone: target.phone,
        ...(target.target ? { target: target.target } : {}),
        params: Array.isArray(row.template_params)
          ? row.template_params.filter(
              (p): p is string => typeof p === 'string',
            )
          : [],
        ...(params.messageParams ? { messageParams: params.messageParams } : {}),
      });
    }

    if (rows.length < ENQUEUE_SCAN_PAGE_SIZE) break;
    if (sendable.length >= limit) break;
    if (scanned >= totalPending && totalPending > 0) break;
  }

  for (const ids of chunk(unsendable, IN_CHUNK_SIZE)) {
    const { error } = await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: 'No valid phone number on contact',
      })
      .in('id', ids)
      .eq('broadcast_id', params.broadcastId);
    if (error) {
      throw new BroadcastQueueError(
        'internal',
        `Failed to stamp unsendable recipients: ${error.message}`,
        500,
      );
    }
  }

  const slice = sendable.slice(0, limit);
  const remaining =
    Math.max(0, totalPending - scanned) + Math.max(0, sendable.length - slice.length);

  // Nothing sendable left — stamping the unsendable rows failed may have
  // just drained the last pending recipients, and with no queue rows the
  // worker will never finalize this broadcast.
  if (slice.length === 0 && remaining === 0) {
    await finalizeBroadcastStatus(db, params.accountId, params.broadcastId);
    return {
      broadcastId: params.broadcastId,
      enqueued: 0,
      requeued: 0,
      skipped: 0,
      unsendable: unsendable.length,
      remaining: 0,
    };
  }

  const result = await enqueueBroadcastRecipients(db, {
    accountId: params.accountId,
    broadcastId: params.broadcastId,
    templateName: broadcast.template_name,
    templateLanguage: resolved.language,
    templateRow: resolved.row,
    recipients: slice,
    resetRecipientsToPending: false,
  });

  if (
    result.enqueued + result.requeued === 0 &&
    result.skipped === 0 &&
    remaining === 0
  ) {
    await finalizeBroadcastStatus(db, params.accountId, params.broadcastId);
  }

  return {
    ...result,
    broadcastId: params.broadcastId,
    unsendable: unsendable.length,
    remaining,
  };
}

export interface BroadcastQueueCounts {
  queued: number;
  processing: number;
  sent: number;
  failed: number;
  cancelled: number;
  total: number;
}

export interface BroadcastQueueStatus {
  provider: 'cloud_api' | 'baileys';
  broadcast: {
    id: string;
    status: string;
    total_recipients: number;
    sent_count: number;
    delivered_count: number;
    read_count: number;
    replied_count: number;
    failed_count: number;
  };
  queue: BroadcastQueueCounts;
  pending_recipients: number;
  /** True once no queued/processing rows remain for this broadcast. */
  done: boolean;
  /**
   * True when active queue rows look abandoned: a `processing` lease has
   * expired, or a `queued` row is overdue by more than the stale window
   * (worker down / disconnected). The UI offers a force-resume then.
   */
  stale: boolean;
}

interface BroadcastStatusRow {
  id: string;
  status: string;
  total_recipients: number;
  sent_count: number;
  delivered_count: number;
  read_count: number;
  replied_count: number;
  failed_count: number;
}

async function countRows(
  db: SupabaseClient,
  table: string,
  filters: [string, unknown][],
): Promise<number> {
  const { count, error } = await db
    .from(table)
    .select('id', { count: 'exact', head: true })
    .match(Object.fromEntries(filters));
  if (error) {
    throw new BroadcastQueueError(
      'internal',
      `Failed to count ${table}: ${error.message}`,
      500,
    );
  }
  return count ?? 0;
}

/**
 * Poll view for a broadcast: recipient aggregate counts plus queue depth
 * by status. Account-scoped and safe for the detail page's polling loop.
 */
export async function getBroadcastQueueStatus(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
): Promise<BroadcastQueueStatus> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select(
      'id, status, total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count',
    )
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (bcError || !broadcast) {
    throw new BroadcastQueueError('not_found', 'Broadcast not found', 404);
  }

  const { data: config } = await db
    .from('whatsapp_config')
    .select('provider')
    .eq('account_id', accountId)
    .maybeSingle();
  const provider = normalizeProvider(
    (config as { provider?: string | null } | null)?.provider,
  );

  const counts: Record<QueueStatus, number> = {
    queued: 0,
    processing: 0,
    sent: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const status of QUEUE_STATUSES) {
    counts[status] = await countRows(db, OUTBOUND_QUEUE_TABLE, [
      ['broadcast_id', broadcastId],
      ['status', status],
    ]);
  }
  const pendingRecipients = await countRows(db, 'broadcast_recipients', [
    ['broadcast_id', broadcastId],
    ['status', 'pending'],
  ]);

  const row = broadcast as BroadcastStatusRow;
  const cancelled = row.status === 'cancelled';
  let stale = false;
  if (!cancelled && counts.queued + counts.processing > 0) {
    const { data: activeRows } = await db
      .from(OUTBOUND_QUEUE_TABLE)
      .select('status, next_attempt_at, lease_until')
      .eq('broadcast_id', broadcastId)
      .in('status', ['queued', 'processing']);
    const now = Date.now();
    const staleWindowMs = 2 * 60 * 1000;
    stale = ((activeRows ?? []) as Array<{
      status?: string;
      next_attempt_at?: string | null;
      lease_until?: string | null;
    }>).some((active) => {
      if (active.status === 'processing') {
        if (!active.lease_until) return true;
        const lease = Date.parse(active.lease_until);
        return Number.isFinite(lease) && lease < now;
      }
      const next = active.next_attempt_at
        ? Date.parse(active.next_attempt_at)
        : NaN;
      return Number.isFinite(next) && next < now - staleWindowMs;
    });
  }

  return {
    provider,
    broadcast: {
      id: row.id,
      status: row.status,
      total_recipients: row.total_recipients,
      sent_count: row.sent_count,
      delivered_count: row.delivered_count,
      read_count: row.read_count,
      replied_count: row.replied_count,
      failed_count: row.failed_count,
    },
    queue: {
      ...counts,
      total: QUEUE_STATUSES.reduce((sum, s) => sum + counts[s], 0),
    },
    pending_recipients: pendingRecipients,
    done: cancelled || (counts.queued === 0 && counts.processing === 0),
    stale,
  };
}

/**
 * Cancel every queued queue row for one broadcast, scoped to the
 * account, so a force-resume can re-enqueue those recipients. Used when
 * the worker appears gone (stale rows) and the campaign would otherwise
 * be stuck forever.
 *
 * `processing` rows are deliberately left alone: a worker may still
 * have a send in flight for that row, and the completion RPC matches on
 * `lease_owner` (the same reason `cancel_broadcast` keeps it). Nulling
 * the lease would make the worker's successful send unrecordable while
 * the requeued row goes out again — a duplicate WhatsApp message. A
 * processing row whose worker really died is reclaimed by
 * `claim_whatsapp_outbound_queue` once its lease expires, and
 * `enqueueBroadcastRecipients` skips it until then.
 */
export async function cancelActiveBroadcastQueueRows(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
): Promise<number> {
  const { data: active, error: selectError } = await db
    .from(OUTBOUND_QUEUE_TABLE)
    .select('id')
    .eq('account_id', accountId)
    .eq('broadcast_id', broadcastId)
    .eq('status', 'queued');
  if (selectError) {
    throw new BroadcastQueueError(
      'internal',
      `Failed to read active queue rows: ${selectError.message}`,
      500,
    );
  }
  const ids = ((active ?? []) as Array<{ id: string }>).map((row) => row.id);
  if (ids.length === 0) return 0;

  const nowIso = new Date().toISOString();
  const { error } = await db
    .from(OUTBOUND_QUEUE_TABLE)
    .update({
      status: 'cancelled',
      lease_owner: null,
      lease_until: null,
      error: 'Cancelled for force resume',
      updated_at: nowIso,
    })
    .eq('account_id', accountId)
    .eq('broadcast_id', broadcastId)
    .in('id', ids);
  if (error) {
    throw new BroadcastQueueError(
      'internal',
      `Failed to cancel active queue rows: ${error.message}`,
      500,
    );
  }
  return ids.length;
}
