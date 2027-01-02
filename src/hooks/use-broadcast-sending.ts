'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  BATCH_SEND_ATTEMPTS,
  batchRetryDelayMs,
} from '@/lib/broadcast-retry';
import {
  resolveAudienceContacts,
  type AudienceConfig,
} from '@/lib/broadcast-audience';
import { normalizeKey } from '@/lib/contacts/dedupe';
import { contactVariableValue } from '@/lib/broadcast-variables';
import { fetchAllInChunks } from '@/lib/supabase/paged-query';
import { Contact, MessageTemplate } from '@/types';
import { getT } from '@/lib/i18n/translate';

export type {
  AudienceConfig,
  CustomFieldFilter,
  CustomFieldOperator,
} from '@/lib/broadcast-audience';

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Passed through as
   * `messageParams.headerMediaUrl`; the worker falls back to the
   * template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
  /** Value for a TEXT header variable ({{1}}), when the template has one. */
  headerText?: string;
  /**
   * Per-button send-time values keyed by button index — URL-button
   * suffix values and COPY_CODE overrides. Passed through as
   * `messageParams.buttonParams`.
   */
  buttonParams?: Record<number, string>;
}

export type BroadcastSendInterruption = 'lease_lost' | 'lease_error' | 'cancelled';

export interface BroadcastSendOutcome {
  broadcastId: string;
  interruption: BroadcastSendInterruption | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (payload: BroadcastPayload) => Promise<BroadcastSendOutcome>;
  isProcessing: boolean;
  progress: number;
}

/** `broadcast_recipients` inserts are independent of the send rate. */
const INSERT_BATCH_SIZE = 200;

/** Baileys queue polling cadence while the wizard waits on progress. */
const QUEUE_POLL_INTERVAL_MS = 2000;
/**
 * How long the wizard tab watches the queue before handing over to the
 * broadcast detail page. The worker keeps sending regardless — the tab
 * closing no longer strands a campaign.
 */
const QUEUE_POLL_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Upper bound on enqueue pages (each POST queues at most 5,000 pending
 * recipients) — 200 pages covers 1,000,000 recipients.
 */
const ENQUEUE_MAX_PAGES = 200;
const QUEUE_POLL_MAX_ERRORS = 5;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface QueueStatusResponse {
  broadcast: {
    status: string;
    total_recipients: number;
    sent_count: number;
    delivered_count: number;
    read_count: number;
    replied_count: number;
    failed_count: number;
  };
  queue: { queued: number; processing: number; total: number };
  pending_recipients: number;
  done: boolean;
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of custom-field placeholders. Static and
 * built-in-field mappings resolve synchronously; custom fields read
 * from a pre-built index to avoid N+1 queries during the send loop.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;

    if (v.type === 'field') return contactVariableValue(contact, v.value) ?? '';

    // custom_field
    return customValues?.get(v.value) ?? '';
  });
}

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[],
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  const rows = await fetchAllInChunks<
    { contact_id: string; custom_field_id: string; value: string | null },
    string
  >(contactIds, (slice, from, to) =>
    supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice)
      .order('id')
      .range(from, to),
  );

  for (const row of rows) {
    const bucket = index.get(row.contact_id) ?? new Map<string, string>();
    bucket.set(row.custom_field_id, row.value ?? '');
    index.set(row.contact_id, bucket);
  }
  return index;
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const t = getT('Broadcasts.sending');
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  async function resolveAudience(audience: AudienceConfig): Promise<Contact[]> {
    const supabase = createClient();
    return resolveAudienceContacts(supabase, audience, (rows) =>
      upsertCsvContacts(supabase, rows),
    );
  }

  /**
   * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
   * can insert broadcast_recipients (whose contact_id FKs contacts.id),
   * we need real contacts.id UUIDs. So: look up each CSV phone in the
   * caller's contacts table; insert any that don't exist; return the
   * resolved set.
   *
   * Pre-existing implementation synthesized `csv-N` strings as
   * contact_id, which failed the UUID cast on insert — every CSV
   * broadcast silently created zero recipients.
   *
   * Matching is on the normalized number throughout, so it agrees with
   * the account-wide unique index rather than colliding with it.
   */
  async function upsertCsvContacts(
    supabase: ReturnType<typeof createClient>,
    csvRows: { phone: string; name?: string }[],
  ): Promise<Contact[]> {
    if (csvRows.length === 0) return [];

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      throw new Error(t('notSignedIn'));
    }
    if (!accountId) {
      throw new Error(t('notLinkedToAccount'));
    }

    // De-duplicate within the CSV on the NORMALIZED number — the same
    // key the DB's UNIQUE (account_id, phone_normalized) index uses
    // (migration 022). Keyed on the raw string instead, "+1 555-0100"
    // and "15550100" survived as two rows and the insert below died on
    // a 23505, failing the whole broadcast.
    const uniqueByKey = new Map<string, { phone: string; name?: string }>();
    for (const row of csvRows) {
      const key = normalizeKey(row.phone);
      if (key && !uniqueByKey.has(key)) uniqueByKey.set(key, row);
    }
    const keys = [...uniqueByKey.keys()];

    // Single round-trip lookup of the contacts already in this ACCOUNT.
    // Scoping to `user_id` missed rows a teammate created on a shared
    // account, so those numbers looked new and their inserts collided
    // with the account-wide unique index.
    let existing: Contact[];
    try {
      existing = await fetchAllInChunks<Contact, string>(
        keys,
        (slice, from, to) =>
          supabase
            .from('contacts')
            .select('*')
            .eq('account_id', accountId)
            .in('phone_normalized', slice)
            .order('id')
            .range(from, to),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(t('lookupCsvContactsFailed', { error: message }));
    }

    const byKey = new Map<string, Contact>();
    for (const c of existing) {
      const key = normalizeKey(c.phone ?? '');
      if (key) byKey.set(key, c);
    }

    // Insert only missing contacts, in one batch per 200 rows (PostgREST
    // has a default payload cap — 200 keeps individual requests small).
    const missing = keys
      .filter((k) => !byKey.has(k))
      .map((k) => uniqueByKey.get(k)!)
      .map((row) => ({
        user_id: user.id,
        account_id: accountId,
        phone: row.phone,
        name: row.name ?? null,
      }));

    const INSERT_CHUNK = 200;
    for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
      const chunk = missing.slice(i, i + INSERT_CHUNK);
      const { data: inserted, error: insertErr } = await supabase
        .from('contacts')
        .insert(chunk)
        .select();
      if (insertErr) {
        throw new Error(t('createCsvContactsFailed', { error: insertErr.message }));
      }
      for (const c of (inserted ?? []) as Contact[]) {
        const key = normalizeKey(c.phone ?? '');
        if (key) byKey.set(key, c);
      }
    }

    // Preserve input order so analytics roughly matches the CSV order.
    return keys
      .map((k) => byKey.get(k))
      .filter((c): c is Contact => Boolean(c));
  }

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<BroadcastSendOutcome> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    try {
      // ── Step 0: Resolve current user ──────────────────────────────
      // broadcasts.user_id is NOT NULL + guarded by RLS
      // (auth.uid() = user_id). Without this, the INSERT below was
      // silently failing with 23502 / 42501 — the wizard would
      // no-op with no feedback.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error(t('notSignedIn'));
      }
      if (!accountId) {
        throw new Error(t('notLinkedToAccount'));
      }

      // Hand fan-out to the worker queue: paced sends that survive the
      // tab closing.
      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const contacts = await resolveAudience(payload.audience);

      if (contacts.length === 0) {
        throw new Error(t('noContactsForAudience'));
      }

      // ── Step 2: Create broadcast row ──────────────────────────────
      setProgress(10);
      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert({
          user_id: user.id,
          account_id: accountId,
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
            countryCode: payload.audience.countryCode,
          },
          status: 'sending',
          total_recipients: contacts.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(
          t('createBroadcastFailed', {
            error: broadcastError?.message ?? t('unknownErrorLower'),
          }),
        );
      }

      // ── Step 3: Insert recipient rows ─────────────────────────────
      // Custom values are fetched BEFORE the insert so each row can
      // carry its resolved template params. Those params are what makes
      // the campaign resumable server-side (issue #472): if the tab goes
      // away, the only record of what {{1}} should be for each contact
      // is this column.
      setProgress(20);
      const customValueIndex = await fetchCustomValueIndex(
        supabase,
        contacts.map((c) => c.id),
      );
      const paramsByContact = new Map(
        contacts.map((contact) => [
          contact.id,
          resolveVariables(
            payload.variables,
            contact,
            customValueIndex.get(contact.id),
          ),
        ]),
      );
      const recipientRows = contacts.map((contact) => ({
        broadcast_id: broadcast.id,
        contact_id: contact.id,
        status: 'pending' as const,
        template_params: paramsByContact.get(contact.id) ?? [],
      }));

      for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
        const batch = recipientRows.slice(i, i + INSERT_BATCH_SIZE);
        const { error: recipientError } = await supabase
          .from('broadcast_recipients')
          .insert(batch);
        if (recipientError) {
          // Previous impl logged and marched on — the broadcast then ran
          // with an incomplete recipient set, so status updates couldn't
          // find some rows and the aggregate counts drifted. Flip the
          // broadcast to failed so the user sees the problem immediately,
          // then throw to abort the send loop.
          await supabase
            .from('broadcasts')
            .update({
              status: 'failed',
              failed_count: contacts.length,
              delivery_lease_until: null,
            })
            .eq('id', broadcast.id);
          throw new Error(
            t('insertRecipientBatchFailed', {
              batch: i / INSERT_BATCH_SIZE + 1,
              error: recipientError.message,
            }),
          );
        }
      }

      // Media-header templates (image/video/document) require a media
      // URL on every send. Collected in the personalize step and applied
      // to all recipients; falls back to the template's stored URL on the
      // server when omitted.
      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const headerText = payload.headerText?.trim();
      const buttonParams: Record<number, string> = {};
      for (const [key, value] of Object.entries(payload.buttonParams ?? {})) {
        const index = Number(key);
        const trimmed = typeof value === 'string' ? value.trim() : '';
        if (Number.isInteger(index) && index >= 0 && trimmed) {
          buttonParams[index] = trimmed;
        }
      }
      const messageParams = {
        ...(isMediaHeader && headerMediaUrl ? { headerMediaUrl } : {}),
        ...(headerType === 'text' && headerText ? { headerText } : {}),
        ...(Object.keys(buttonParams).length > 0 ? { buttonParams } : {}),
      };
      const sendMessageParams =
        Object.keys(messageParams).length > 0 ? messageParams : undefined;

      // ── Step 4: Enqueue on the server and poll status ─────────────
      setProgress(30);
      // The queue endpoint is idempotent (one queue row per recipient),
      // so retrying a 429 is safe.
      let enqueueData: {
        error?: string;
        queued?: number;
        remaining?: number;
      } = {};
      for (let attempt = 1; ; attempt++) {
        const res = await fetch(
          `/api/whatsapp/broadcast/${broadcast.id}/queue`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(
              sendMessageParams ? { messageParams: sendMessageParams } : {},
            ),
          },
        );
        enqueueData = await res.json().catch(() => ({}));
        if (res.ok) break;
        const retryIn =
          attempt < BATCH_SEND_ATTEMPTS
            ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
            : null;
        if (retryIn === null) {
          throw new Error(enqueueData.error || t('apiRequestFailed'));
        }
        await sleep(retryIn);
      }
      // One POST enqueues at most ENQUEUE_MAX_PER_REQUEST pending
      // recipients; keep paging (the endpoint is idempotent, one queue row
      // per recipient) until every pending recipient has a queue row.
      let remaining =
        typeof enqueueData.remaining === 'number' ? enqueueData.remaining : 0;
      for (
        let page = 1;
        remaining > 0 && page < ENQUEUE_MAX_PAGES;
        page++
      ) {
        const res = await fetch(
          `/api/whatsapp/broadcast/${broadcast.id}/queue`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(
              sendMessageParams ? { messageParams: sendMessageParams } : {},
            ),
          },
        );
        const pageData = await res.json().catch(() => ({}));
        if (!res.ok) break;
        const nextRemaining =
          typeof pageData.remaining === 'number' ? pageData.remaining : 0;
        if (nextRemaining >= remaining) break;
        remaining = nextRemaining;
      }

      const totalRecipients = contacts.length;
      const deadline = Date.now() + QUEUE_POLL_TIMEOUT_MS;
      let consecutiveErrors = 0;
      let cancelled = false;

      while (Date.now() < deadline) {
        await sleep(QUEUE_POLL_INTERVAL_MS);
        try {
          const res = await fetch(
            `/api/whatsapp/broadcast/${broadcast.id}/queue`,
            { cache: 'no-store' },
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const status = (await res.json()) as QueueStatusResponse;
          consecutiveErrors = 0;

          if (status.broadcast.status === 'cancelled') {
            cancelled = true;
            break;
          }

          const processed =
            status.broadcast.sent_count +
            status.broadcast.delivered_count +
            status.broadcast.read_count +
            status.broadcast.replied_count +
            status.broadcast.failed_count;
          const total = Math.max(
            1,
            status.broadcast.total_recipients || totalRecipients,
          );
          setProgress(
            Math.min(95, 30 + Math.round((processed / total) * 65)),
          );

          const queueDrained =
            status.done &&
            (status.queue.total > 0 || status.pending_recipients === 0);
          if (status.broadcast.status !== 'sending' || queueDrained) break;
        } catch (err) {
          consecutiveErrors++;
          console.error(
            '[broadcast] queue status poll failed:',
            err instanceof Error ? err.message : err,
          );
          if (consecutiveErrors >= QUEUE_POLL_MAX_ERRORS) {
            // The queue keeps running server-side; the detail page
            // shows live progress and Resume if anything is left.
            break;
          }
        }
      }

      setProgress(100);
      return {
        broadcastId: broadcast.id,
        interruption: cancelled ? 'cancelled' : null,
      };
    } finally {
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress };
}
