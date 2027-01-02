/**
 * SessionManager — registry of per-account Baileys sessions.
 *
 * - one session per account, guarded by a DB lease in `whatsapp_sessions`
 *   (claim / renew / release RPCs from migration 076) in addition to the
 *   official Postgres auth store's own account claim
 * - connect / disconnect / logout / restart / send / status
 * - auto-resume of accounts that were connected/reconnecting on boot
 * - heartbeat that renews held leases and stops sessions whose lease was
 *   lost to another worker
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import { findExistingContact } from '../src/lib/contacts/dedupe'
import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import type { InteractiveMessagePayload } from '../src/lib/whatsapp/interactive'
import type { MessageTemplate } from '../src/types'
import type {
  SessionStatus,
  WorkerSendRequest,
  WorkerSendResult,
  WorkerSessionSnapshot,
  WorkerSessionSummary,
} from '../src/lib/whatsapp/worker-protocol'
import {
  isSessionStatus,
  isTerminalSessionStatus,
} from '../src/lib/whatsapp/worker-protocol'
import { isLidJid, isPnJid, normalizeJid, parseJid } from '../src/lib/whatsapp/jid'
import {
  messagePartForProviderId,
  storedInteractivePayload,
} from '../src/lib/whatsapp/message-keys'
import { normalizePhone, phoneFromJid } from '../src/lib/whatsapp/phone-utils'
import { resolveTemplateRow } from '../src/lib/whatsapp/template-body'
import { resolveBaileysSendTarget } from '../src/lib/whatsapp/wa-identity'
import type { WorkerAuthStore } from './auth-store'
import type { WorkerConfig } from './config'
import { WorkerError } from './errors'
import type { WorkerLogger } from './logger'
import {
  loadOutboundMedia,
  type BaileysMediaStorage,
  type OutboundMediaResult,
  type OutboundMediaStorage,
} from './media'
import {
  createMessageCacheStore,
  type WorkerMessageCache,
} from './message-cache'
import {
  BaileysSession,
  parseStoredMessageKey,
  type BaileysSessionDeps,
} from './session'

export interface SessionRow {
  account_id: string
  status?: string | null
  me_jid?: string | null
  me_lid?: string | null
  phone_e164?: string | null
  push_name?: string | null
  device_info?: Record<string, unknown> | null
  last_connected_at?: string | null
  last_disconnect_code?: number | null
  last_error?: string | null
  reconnect_attempts?: number | null
  lock_owner?: string | null
  locked_until?: string | null
  updated_at?: string | null
}

export interface SessionManagerDeps {
  config: WorkerConfig
  supabase: SupabaseClient
  authStore: WorkerAuthStore
  logger: WorkerLogger
  publishEvents(events: NormalizedInboundEvent[]): void
  makeSocket?: BaileysSessionDeps['makeSocket']
  now?: () => number
  random?: () => number
  leaseSeconds?: number
  heartbeatIntervalMs?: number
  /** How often to re-check DB sessions that are not held locally. */
  reconcileIntervalMs?: number
  sessionFactory?: (args: BaileysSessionDeps) => BaileysSession
  /** Test seams for media/template wiring. */
  inboundMediaStorage?: BaileysMediaStorage | null
  downloadInboundMedia?: BaileysSessionDeps['downloadInboundMedia']
  loadOutboundMedia?: BaileysSessionDeps['loadOutboundMedia']
  loadTemplate?: BaileysSessionDeps['loadTemplate']
  lookupQuotedInteractivePayload?: BaileysSessionDeps['lookupQuotedInteractivePayload']
  lookupLastInteractivePrompt?: BaileysSessionDeps['lookupLastInteractivePrompt']
  lookupMessageKey?: BaileysSessionDeps['lookupMessageKey']
  /** Persistent protocol-message cache (undefined = default Supabase store, null = disabled). */
  messageCache?: WorkerMessageCache | null
  mediaConcurrency?: BaileysSessionDeps['mediaConcurrency']
  mediaDownloadAttempts?: BaileysSessionDeps['mediaDownloadAttempts']
  mediaDownloadTimeoutMs?: BaileysSessionDeps['mediaDownloadTimeoutMs']
  mediaDownloadRetryDelayMs?: BaileysSessionDeps['mediaDownloadRetryDelayMs']
}

export function snapshotFromRow(row: SessionRow | null, nowMs: number): WorkerSessionSnapshot {
  const status: SessionStatus =
    row && isSessionStatus(row.status) ? row.status : 'disconnected'
  return {
    accountId: row?.account_id ?? '',
    status,
    qr: null,
    meJid: row?.me_jid ?? null,
    meLid: row?.me_lid ?? null,
    phoneE164: row?.phone_e164 ?? null,
    pushName: row?.push_name ?? null,
    lastConnectedAt: row?.last_connected_at ?? null,
    lastDisconnectCode: row?.last_disconnect_code ?? null,
    lastError: row?.last_error ?? null,
    reconnectAttempts: row?.reconnect_attempts ?? 0,
    workerId: row?.lock_owner ?? null,
    updatedAt: row?.updated_at ?? new Date(nowMs).toISOString(),
  }
}

const ACTIVE_STATUSES: SessionStatus[] = [
  'pairing',
  'connecting',
  'connected',
  'reconnecting',
]

const RESUMABLE_STATUSES = ['connected', 'reconnecting', 'connecting', 'pairing']

const DEFAULT_RECONCILE_INTERVAL_MS = 15_000

interface ContactJidRow {
  id: string
  phone?: string | null
  wa_jid?: string | null
  wa_lid?: string | null
  created_at?: string | null
}

export class SessionManager {
  private readonly config: WorkerConfig
  private readonly supabase: SupabaseClient
  private readonly authStore: WorkerAuthStore
  private readonly logger: WorkerLogger
  private readonly publishEvents: (events: NormalizedInboundEvent[]) => void
  private readonly makeSocket?: BaileysSessionDeps['makeSocket']
  private readonly now: () => number
  private readonly random?: () => number
  private readonly leaseSeconds: number
  private readonly heartbeatIntervalMs: number
  private readonly reconcileIntervalMs: number
  private readonly sessionFactory: (args: BaileysSessionDeps) => BaileysSession
  private readonly inboundMediaStorageOverride?: BaileysMediaStorage | null
  private readonly inboundMediaDownloadOverride?: BaileysSessionDeps['downloadInboundMedia']
  private readonly outboundMediaOverride?: BaileysSessionDeps['loadOutboundMedia']
  private readonly templateLoaderOverride?: BaileysSessionDeps['loadTemplate']
  private readonly quotedPayloadLookupOverride?: BaileysSessionDeps['lookupQuotedInteractivePayload']
  private readonly lastPromptLookupOverride?: BaileysSessionDeps['lookupLastInteractivePrompt']
  private readonly messageKeyLookupOverride?: BaileysSessionDeps['lookupMessageKey']
  private readonly messageCacheOverride?: WorkerMessageCache | null
  private readonly defaultMessageCache: WorkerMessageCache
  private readonly mediaConcurrencyOverride?: BaileysSessionDeps['mediaConcurrency']
  private readonly mediaDownloadAttemptsOverride?: BaileysSessionDeps['mediaDownloadAttempts']
  private readonly mediaDownloadTimeoutMsOverride?: BaileysSessionDeps['mediaDownloadTimeoutMs']
  private readonly mediaDownloadRetryDelayMsOverride?: BaileysSessionDeps['mediaDownloadRetryDelayMs']

  private readonly sessions = new Map<string, BaileysSession>()
  private readonly ownedLeases = new Set<string>()
  private readonly locks = new Map<string, Promise<void>>()
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private reconcileTimer: ReturnType<typeof setInterval> | null = null
  private reconciling = false
  private renewing = false
  private shuttingDown = false

  constructor(deps: SessionManagerDeps) {
    this.config = deps.config
    this.supabase = deps.supabase
    this.authStore = deps.authStore
    this.logger = deps.logger
    this.publishEvents = deps.publishEvents
    this.makeSocket = deps.makeSocket
    this.now = deps.now ?? (() => Date.now())
    this.random = deps.random
    this.leaseSeconds = deps.leaseSeconds ?? deps.config.leaseSeconds
    this.heartbeatIntervalMs =
      deps.heartbeatIntervalMs ?? deps.config.heartbeatIntervalMs
    this.reconcileIntervalMs =
      deps.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS
    this.sessionFactory =
      deps.sessionFactory ?? ((args) => new BaileysSession(args))
    this.inboundMediaStorageOverride = deps.inboundMediaStorage
    this.inboundMediaDownloadOverride = deps.downloadInboundMedia
    this.outboundMediaOverride = deps.loadOutboundMedia
    this.templateLoaderOverride = deps.loadTemplate
    this.quotedPayloadLookupOverride = deps.lookupQuotedInteractivePayload
    this.lastPromptLookupOverride = deps.lookupLastInteractivePrompt
    this.messageKeyLookupOverride = deps.lookupMessageKey
    this.messageCacheOverride = deps.messageCache
    this.mediaConcurrencyOverride = deps.mediaConcurrency
    this.mediaDownloadAttemptsOverride = deps.mediaDownloadAttempts
    this.mediaDownloadTimeoutMsOverride = deps.mediaDownloadTimeoutMs
    this.mediaDownloadRetryDelayMsOverride = deps.mediaDownloadRetryDelayMs
    this.defaultMessageCache = createMessageCacheStore({
      supabase: this.supabase,
      logger: this.logger.child('message-cache'),
      now: this.now,
      ttlMs: this.config.messageCacheTtlMs,
      maxRowsPerAccount: this.config.messageCacheMaxRows,
      maxBytesPerAccount: this.config.messageCacheMaxBytes,
    })
  }

  private supabaseStorage(): BaileysMediaStorage | null {
    const storage = (
      this.supabase as unknown as {
        storage?: { from?: unknown }
      }
    ).storage
    if (!storage || typeof storage.from !== 'function') return null
    return storage as unknown as BaileysMediaStorage
  }

  private supabaseOutboundStorage(): OutboundMediaStorage | null {
    const storage = (
      this.supabase as unknown as {
        storage?: { from?: unknown }
      }
    ).storage
    if (!storage || typeof storage.from !== 'function') return null
    return storage as unknown as OutboundMediaStorage
  }

  private async lookupAccountForUser(userId: string): Promise<string | null> {
    const { data, error } = await this.supabase
      .from('profiles')
      .select('account_id')
      .eq('user_id', userId)
      .maybeSingle()
    if (error || !data) return null
    const accountId = (data as { account_id?: unknown }).account_id
    return typeof accountId === 'string' && accountId ? accountId : null
  }

  private async defaultLoadOutboundMedia(args: {
    accountId: string
    link: string
    kind: Parameters<typeof loadOutboundMedia>[0]['kind']
  }): Promise<OutboundMediaResult> {
    return loadOutboundMedia({
      ...args,
      storage: this.supabaseOutboundStorage(),
      lookupAccountForUser: (userId) => this.lookupAccountForUser(userId),
    })
  }

  private async defaultLoadTemplate(args: {
    accountId: string
    name: string
    language?: string
  }): Promise<MessageTemplate | null> {
    const resolved = await resolveTemplateRow(
      this.supabase,
      args.accountId,
      args.name,
      args.language
    )
    return resolved.row
  }

  private async lookupQuotedInteractivePayload(
    accountId: string,
    stanzaId: string
  ): Promise<InteractiveMessagePayload | null> {
    const providerId = stanzaId.trim()
    if (!providerId) return null
    const select = 'interactive_payload, conversations!inner(account_id)'
    const byId = await this.supabase
      .from('messages')
      .select(select)
      .eq('message_id', providerId)
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()
    if (!byId.error && byId.data) {
      return storedInteractivePayload(
        byId.data as { interactive_payload?: unknown }
      )
    }
    const byKey = await this.supabase
      .from('messages')
      .select(select)
      .eq('whatsapp_message_key->>id', providerId)
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()
    if (byKey.error) return null
    if (byKey.data) {
      return storedInteractivePayload(
        byKey.data as { interactive_payload?: unknown }
      )
    }
    const byPart = await this.supabase
      .from('messages')
      .select(select)
      .contains('whatsapp_message_parts', [{ providerMessageId: providerId }])
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()
    if (byPart.error || !byPart.data) return null
    return storedInteractivePayload(
      byPart.data as { interactive_payload?: unknown }
    )
  }

  private async lookupLastInteractivePrompt(
    accountId: string,
    chatJid: string
  ): Promise<InteractiveMessagePayload | null> {
    const parsed = parseJid(chatJid)
    if (!parsed || (parsed.kind !== 'pn' && parsed.kind !== 'lid')) return null
    const normalized = normalizeJid(parsed.raw)
    const candidates: Array<[string, string]> = []
    if (parsed.kind === 'pn') {
      candidates.push(['wa_jid', normalized])
      const phone = phoneFromJid(normalized)
      if (phone) candidates.push(['phone', phone])
    } else {
      candidates.push(['wa_lid', normalized])
    }
    let contactId: string | null = null
    for (const [column, value] of candidates) {
      const { data, error } = await this.supabase
        .from('contacts')
        .select('id')
        .eq('account_id', accountId)
        .eq(column, value)
        .limit(1)
        .maybeSingle()
      if (!error && data && typeof data.id === 'string') {
        contactId = data.id
        break
      }
    }
    if (!contactId) return null
    const { data: conversation, error: convError } = await this.supabase
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .limit(1)
      .maybeSingle()
    if (convError || !conversation || typeof conversation.id !== 'string') {
      return null
    }
    const cutoff = new Date(this.now() - 24 * 60 * 60 * 1000).toISOString()
    const { data, error } = await this.supabase
      .from('messages')
      .select('interactive_payload')
      .eq('conversation_id', conversation.id)
      .not('interactive_payload', 'is', null)
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error || !data) return null
    return storedInteractivePayload(
      data as { interactive_payload?: unknown }
    )
  }

  sessionCount(): number {
    return this.sessions.size
  }

  /** In-memory message-cache hit/miss counters across live sessions. */
  memoryCacheStats(): { memoryHits: number; memoryMisses: number } {
    const total = { memoryHits: 0, memoryMisses: 0 }
    for (const session of this.sessions.values()) {
      const stats = session.cacheStats()
      total.memoryHits += stats.memoryHits
      total.memoryMisses += stats.memoryMisses
    }
    return total
  }

  /** Per-account summaries of the sessions held in memory (for /health). */
  sessionSummaries(): WorkerSessionSummary[] {
    return [...this.sessions.values()]
      .map((session) => session.snapshot())
      .map((snapshot) => ({
        accountId: snapshot.accountId,
        status: snapshot.status,
        phoneE164: snapshot.phoneE164,
        pushName: snapshot.pushName,
        lastDisconnectCode: snapshot.lastDisconnectCode,
        lastError: snapshot.lastError,
      }))
      .sort((a, b) => a.accountId.localeCompare(b.accountId))
  }

  getWorkerId(): string {
    return this.config.workerId
  }

  private async loadAccountConfig(accountId: string): Promise<{
    ownerUserId: string
  }> {
    const { data, error } = await this.supabase
      .from('whatsapp_config')
      .select('user_id')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      throw new WorkerError('internal', `Failed to load WhatsApp config: ${error.message}`)
    }
    if (!data) {
      throw new WorkerError('not_configured', 'WhatsApp is not configured for this account')
    }
    return {
      ownerUserId: data.user_id as string,
    }
  }

  private async claimLease(accountId: string): Promise<boolean> {
    const { data, error } = await this.supabase.rpc('claim_whatsapp_session', {
      p_account_id: accountId,
      p_owner: this.config.workerId,
      p_lease_seconds: this.leaseSeconds,
    })
    if (error) {
      throw new WorkerError('internal', `Failed to claim session lease: ${error.message}`)
    }
    if (data === true) {
      this.ownedLeases.add(accountId)
      return true
    }
    return false
  }

  private async releaseLease(accountId: string): Promise<void> {
    this.ownedLeases.delete(accountId)
    try {
      const { error } = await this.supabase.rpc('release_whatsapp_session_lock', {
        p_account_id: accountId,
        p_owner: this.config.workerId,
      })
      if (error) {
        this.logger.warn('releasing session lease failed', {
          accountId,
          error: error.message,
        })
      }
    } catch (err) {
      this.logger.warn('releasing session lease threw', { accountId, error: err })
    }
  }

  private async persistSession(
    accountId: string,
    patch: Record<string, unknown>
  ): Promise<void> {
    const payload = { account_id: accountId, ...patch }
    const { error } = await this.supabase
      .from('whatsapp_sessions')
      .upsert(payload, { onConflict: 'account_id' })
    if (error) {
      this.logger.error('persisting session row failed', {
        accountId,
        error: error.message,
      })
    }
    if (typeof patch.status === 'string') {
      const configStatus = patch.status === 'connected' ? 'connected' : 'disconnected'
      const { error: configError } = await this.supabase
        .from('whatsapp_config')
        .update({ status: configStatus })
        .eq('account_id', accountId)
      if (configError) {
        this.logger.warn('mirroring whatsapp_config.status failed', {
          accountId,
          error: configError.message,
        })
      }
    }
  }

  /** Updates only the session row (never mirrors onto whatsapp_config). */
  private async updateSessionRow(
    accountId: string,
    patch: Record<string, unknown>
  ): Promise<void> {
    const { error } = await this.supabase
      .from('whatsapp_sessions')
      .update({ ...patch, updated_at: new Date(this.now()).toISOString() })
      .eq('account_id', accountId)
    if (error) {
      this.logger.warn('updating session row failed', {
        accountId,
        error: error.message,
      })
    }
  }

  private async runExclusive<T>(
    accountId: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = this.locks.get(accountId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.catch(() => undefined).then(() => gate)
    this.locks.set(accountId, tail)
    await previous.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
      if (this.locks.get(accountId) === tail) this.locks.delete(accountId)
    }
  }

  private lidBackfillPatch(
    contact: ContactJidRow,
    fields: { lid?: string; pn?: string; phone?: string }
  ): Record<string, unknown> | null {
    const patch: Record<string, unknown> = {}
    if (fields.lid && contact.wa_lid !== fields.lid) patch.wa_lid = fields.lid
    if (fields.pn && contact.wa_jid !== fields.pn) patch.wa_jid = fields.pn
    if (fields.phone && !normalizePhone(String(contact.phone ?? ''))) {
      patch.phone = fields.phone
    }
    if (Object.keys(patch).length === 0) return null
    patch.updated_at = new Date(this.now()).toISOString()
    return patch
  }

  /**
   * Persist a LID ↔ PN mapping learned from Baileys `lid-mapping.update`
   * and reconcile the contact rows it links.
   *
   * - The mapping is always persisted first (`record_contact_lid_mapping`
   *   RPC), even when no contact exists yet, so the app can resolve future
   *   LID-only/PN-only deliveries.
   * - Matches a contact by LID, then PN JID, then phone. When two distinct
   *   contacts match (a legacy phone/Meta contact and a Baileys LID
   *   contact), they are merged transactionally through `merge_contacts`
   *   (oldest survives; conversations/messages/deals/etc. preserved).
   * - Otherwise fills only the missing/outdated address fields so an
   *   operator-edited name or number is never overwritten.
   */
  async applyLidMapping(
    accountId: string,
    mapping: { lid: string; pn: string }
  ): Promise<void> {
    const lid = normalizeJid(mapping.lid)
    const pn = normalizeJid(mapping.pn)
    if (!isLidJid(lid) || !isPnJid(pn)) return
    const phone = phoneFromJid(pn)

    const { error: mappingError } = await this.supabase.rpc(
      'record_contact_lid_mapping',
      { p_account_id: accountId, p_lid: lid, p_pn: pn }
    )
    if (mappingError) {
      this.logger.warn('persisting lid mapping failed', {
        accountId,
        error: mappingError.message,
      })
    }

    const applyPatch = async (
      contactId: string,
      patch: Record<string, unknown> | null
    ) => {
      if (!patch) return
      const { error } = await this.supabase
        .from('contacts')
        .update(patch)
        .eq('id', contactId)
        .eq('account_id', accountId)
      if (error) {
        this.logger.warn('backfilling contact from lid mapping failed', {
          accountId,
          error: error.message,
        })
      }
    }

    const matches: ContactJidRow[] = []
    const add = (row: ContactJidRow | null | undefined) => {
      if (!row || typeof row.id !== 'string') return
      if (!matches.some((m) => m.id === row.id)) matches.push(row)
    }

    const { data: byLid, error: lidError } = await this.supabase
      .from('contacts')
      .select('id, phone, wa_jid, wa_lid, created_at')
      .eq('account_id', accountId)
      .eq('wa_lid', lid)
      .maybeSingle()
    if (lidError) {
      this.logger.warn('looking up contact by lid failed', {
        accountId,
        error: lidError.message,
      })
      return
    }
    add(byLid as ContactJidRow | null)

    const { data: byJid, error: jidError } = await this.supabase
      .from('contacts')
      .select('id, phone, wa_jid, wa_lid, created_at')
      .eq('account_id', accountId)
      .eq('wa_jid', pn)
      .maybeSingle()
    if (jidError) {
      this.logger.warn('looking up contact by jid failed', {
        accountId,
        error: jidError.message,
      })
      return
    }
    add(byJid as ContactJidRow | null)

    if (phone) {
      const byPhone = await findExistingContact(
        this.supabase,
        accountId,
        phone
      )
      add(byPhone as unknown as ContactJidRow | null)
    }

    if (matches.length === 0) return

    if (matches.length > 1) {
      const ordered = [...matches].sort((a, b) => {
        const at = a.created_at ?? ''
        const bt = b.created_at ?? ''
        if (at !== bt) return at < bt ? -1 : 1
        return String(a.id).localeCompare(String(b.id))
      })
      const survivor = ordered[0]
      for (const loser of ordered.slice(1)) {
        const { error } = await this.supabase.rpc('merge_contacts', {
          p_account_id: accountId,
          p_survivor_id: survivor.id,
          p_loser_id: loser.id,
        })
        if (error) {
          this.logger.warn('merging contacts from lid mapping failed', {
            accountId,
            error: error.message,
          })
        }
      }
      // The RPC merges missing fields itself; keep the backfill as a
      // fallback when the merge could not run.
      await applyPatch(
        survivor.id,
        this.lidBackfillPatch(survivor, { lid, pn, phone })
      )
      return
    }

    const contact = matches[0]
    await applyPatch(
      contact.id,
      this.lidBackfillPatch(contact, { lid, pn, phone })
    )
  }

  private async clearMessageCache(accountId: string): Promise<void> {
    const cache =
      this.messageCacheOverride !== undefined
        ? this.messageCacheOverride
        : this.defaultMessageCache
    if (!cache) return
    try {
      await cache.clearAccount(accountId)
    } catch (err) {
      this.logger.warn('clearing message cache on logout failed', {
        accountId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async lookupMessageKey(
    accountId: string,
    providerMessageId: string
  ) {
    const select =
      'whatsapp_message_key, whatsapp_message_parts, conversations!inner(account_id)'
    const { data, error } = await this.supabase
      .from('messages')
      .select(select)
      .eq('message_id', providerMessageId)
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()
    if (!error && data) {
      const row = data as {
        whatsapp_message_key?: unknown
        whatsapp_message_parts?: unknown
      }
      const parsed = parseStoredMessageKey(row.whatsapp_message_key)
      if (parsed) return parsed
      const part = messagePartForProviderId(
        row.whatsapp_message_parts,
        providerMessageId
      )
      if (part?.key) return part.key
    }
    const byKey = await this.supabase
      .from('messages')
      .select(select)
      .eq('whatsapp_message_key->>id', providerMessageId)
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()
    if (!byKey.error && byKey.data) {
      const parsed = parseStoredMessageKey(
        (byKey.data as { whatsapp_message_key?: unknown }).whatsapp_message_key
      )
      if (parsed) return parsed
    }
    const byPart = await this.supabase
      .from('messages')
      .select(select)
      .contains('whatsapp_message_parts', [{ providerMessageId }])
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()
    if (byPart.error || !byPart.data) return null
    const row = byPart.data as {
      whatsapp_message_key?: unknown
      whatsapp_message_parts?: unknown
    }
    return (
      messagePartForProviderId(row.whatsapp_message_parts, providerMessageId)?.key ??
      parseStoredMessageKey(row.whatsapp_message_key)
    )
  }

  private async handleTerminalSession(
    accountId: string,
    session: BaileysSession
  ): Promise<void> {
    if (this.sessions.get(accountId) !== session) return
    this.sessions.delete(accountId)
    await session.stop().catch(() => undefined)
    await this.releaseLease(accountId)
    this.logger.info('terminal session removed and lease released', {
      accountId,
      status: session.getStatus(),
    })
  }

  private createSession(accountId: string, ownerUserId: string): BaileysSession {
    let session: BaileysSession | null = null
    session = this.sessionFactory({
      accountId,
      configOwnerUserId: ownerUserId,
      workerId: this.config.workerId,
      authStore: this.authStore,
      logger: this.logger.child('session'),
      publishEvents: this.publishEvents,
      persistSession: (patch) => this.persistSession(accountId, { ...patch }),
      onTerminal: () => {
        if (session) return this.handleTerminalSession(accountId, session)
      },
      lookupMessageKey:
        this.messageKeyLookupOverride ??
        ((acct, id) => this.lookupMessageKey(acct, id)),
      messageCache:
        this.messageCacheOverride !== undefined
          ? this.messageCacheOverride
          : this.defaultMessageCache,
      messageCacheMemoryMax: this.config.messageCacheMemoryMax,
      mediaConcurrency:
        this.mediaConcurrencyOverride ?? this.config.mediaConcurrency,
      mediaDownloadAttempts: this.mediaDownloadAttemptsOverride,
      mediaDownloadTimeoutMs: this.mediaDownloadTimeoutMsOverride,
      mediaDownloadRetryDelayMs: this.mediaDownloadRetryDelayMsOverride,
      onLidMapping: (mapping) => this.applyLidMapping(accountId, mapping),
      inboundMediaStorage:
        this.inboundMediaStorageOverride !== undefined
          ? this.inboundMediaStorageOverride
          : this.supabaseStorage(),
      downloadInboundMedia: this.inboundMediaDownloadOverride,
      lookupQuotedInteractivePayload:
        this.quotedPayloadLookupOverride ??
        ((acct, stanzaId) => this.lookupQuotedInteractivePayload(acct, stanzaId)),
      lookupLastInteractivePrompt:
        this.lastPromptLookupOverride ??
        ((acct, jid) => this.lookupLastInteractivePrompt(acct, jid)),
      loadOutboundMedia:
        this.outboundMediaOverride ??
        ((args) => this.defaultLoadOutboundMedia(args)),
      loadTemplate:
        this.templateLoaderOverride ?? ((args) => this.defaultLoadTemplate(args)),
      makeSocket: this.makeSocket,
      now: this.now,
      random: this.random,
    })
    return session
  }

  async connect(accountId: string): Promise<WorkerSessionSnapshot> {
    return this.runExclusive(accountId, () => this.connectInternal(accountId))
  }

  private async connectInternal(
    accountId: string
  ): Promise<WorkerSessionSnapshot> {
    if (this.shuttingDown) {
      throw new WorkerError('worker_unavailable', 'Worker is shutting down')
    }
    const account = await this.loadAccountConfig(accountId)

    const existing = this.sessions.get(accountId)
    if (existing && ACTIVE_STATUSES.includes(existing.getStatus())) {
      return existing.snapshot()
    }
    if (existing) {
      this.sessions.delete(accountId)
      await existing.stop().catch(() => undefined)
    }

    let claimed: boolean
    try {
      claimed = await this.claimLease(accountId)
    } catch (err) {
      if (this.ownedLeases.has(accountId)) {
        await this.releaseLease(accountId)
      }
      throw err
    }
    if (!claimed) {
      throw new WorkerError(
        'locked',
        'Another worker instance holds this session lease'
      )
    }

    const session = this.createSession(accountId, account.ownerUserId)
    this.sessions.set(accountId, session)
    try {
      return await session.start()
    } catch (err) {
      this.sessions.delete(accountId)
      await session.stop().catch(() => undefined)
      await this.releaseLease(accountId)
      if (err instanceof WorkerError) throw err
      throw new WorkerError(
        'internal',
        err instanceof Error ? err.message : 'Failed to start session'
      )
    }
  }

  async disconnect(accountId: string): Promise<WorkerSessionSnapshot> {
    return this.runExclusive(accountId, () => this.disconnectInternal(accountId))
  }

  private async disconnectInternal(
    accountId: string
  ): Promise<WorkerSessionSnapshot> {
    const session = this.sessions.get(accountId)
    if (session) {
      try {
        const snapshot = await session.disconnect()
        this.sessions.delete(accountId)
        await this.releaseLease(accountId)
        return snapshot
      } catch (err) {
        this.sessions.delete(accountId)
        await session.stop().catch(() => undefined)
        await this.releaseLease(accountId)
        throw err instanceof WorkerError
          ? err
          : new WorkerError('internal', 'Failed to disconnect session')
      }
    }
    await this.releaseLease(accountId)
    await this.persistSession(accountId, {
      status: 'disconnected',
      last_disconnect_code: null,
      last_error: null,
      reconnect_attempts: 0,
    })
    return this.status(accountId)
  }

  async logout(accountId: string): Promise<WorkerSessionSnapshot> {
    return this.runExclusive(accountId, () => this.logoutInternal(accountId))
  }

  private async logoutInternal(
    accountId: string
  ): Promise<WorkerSessionSnapshot> {
    const session = this.sessions.get(accountId)
    if (session) {
      try {
        const snapshot = await session.logout()
        this.sessions.delete(accountId)
        await this.releaseLease(accountId)
        return snapshot
      } catch (err) {
        this.sessions.delete(accountId)
        await session.stop().catch(() => undefined)
        await this.releaseLease(accountId)
        throw err instanceof WorkerError
          ? err
          : new WorkerError(
              'internal',
              err instanceof Error ? err.message : 'Failed to log out session'
            )
      }
    }
    try {
      await this.authStore.clear(accountId)
    } catch (err) {
      throw new WorkerError(
        'internal',
        err instanceof Error ? err.message : 'Failed to clear auth state'
      )
    }
    await this.releaseLease(accountId)
    await this.clearMessageCache(accountId)
    await this.persistSession(accountId, {
      status: 'logged_out',
      last_disconnect_code: null,
      last_error: null,
      reconnect_attempts: 0,
      me_jid: null,
      me_lid: null,
      phone_e164: null,
      push_name: null,
    })
    return this.status(accountId)
  }

  async restart(accountId: string): Promise<WorkerSessionSnapshot> {
    return this.runExclusive(accountId, () => this.restartInternal(accountId))
  }

  private async restartInternal(
    accountId: string
  ): Promise<WorkerSessionSnapshot> {
    if (this.shuttingDown) {
      throw new WorkerError('worker_unavailable', 'Worker is shutting down')
    }
    const session = this.sessions.get(accountId)
    if (session) {
      try {
        return await session.restart()
      } catch (err) {
        this.sessions.delete(accountId)
        await session.stop().catch(() => undefined)
        await this.releaseLease(accountId)
        throw err instanceof WorkerError
          ? err
          : new WorkerError(
              'internal',
              err instanceof Error ? err.message : 'Failed to restart session'
            )
      }
    }
    return this.connectInternal(accountId)
  }

  async send(
    accountId: string,
    request: WorkerSendRequest
  ): Promise<WorkerSendResult> {
    const session = this.sessions.get(accountId)
    if (!session || !session.isConnected()) {
      const status = session ? session.getStatus() : (await this.status(accountId)).status
      throw new WorkerError(
        'not_connected',
        `WhatsApp session is ${status}; connect the number first`
      )
    }

    if (request.kind === 'text') {
      return session.sendText({
        to: request.to,
        text: request.text,
        contextMessageId: request.contextMessageId,
        ...(request.contextKey ? { contextKey: request.contextKey } : {}),
      })
    }
    if (request.kind === 'reaction') {
      return session.sendReaction({
        to: request.to,
        targetMessageId: request.targetMessageId,
        emoji: request.emoji,
        ...(request.targetKey ? { targetKey: request.targetKey } : {}),
      })
    }
    if (request.kind === 'typing') {
      const to = await this.resolveTypingTarget(accountId, request.messageId)
      if (to) {
        await session.sendTyping({ to, messageId: request.messageId })
      }
      return { providerMessageId: '' }
    }
    if (request.kind === 'media') {
      return session.sendMedia({
        to: request.to,
        kind: request.mediaKind,
        link: request.link,
        caption: request.caption,
        filename: request.filename,
        contextMessageId: request.contextMessageId,
        ...(request.contextKey ? { contextKey: request.contextKey } : {}),
      })
    }
    if (request.kind === 'template') {
      return session.sendTemplate({
        to: request.to,
        templateName: request.templateName,
        language: request.language,
        template: request.template,
        params: request.params,
        messageParams: request.messageParams,
        contextMessageId: request.contextMessageId,
        ...(request.contextKey ? { contextKey: request.contextKey } : {}),
      })
    }
    if (request.kind === 'interactive') {
      return session.sendInteractive({
        to: request.to,
        payload: request.payload,
        contextMessageId: request.contextMessageId,
        ...(request.contextKey ? { contextKey: request.contextKey } : {}),
      })
    }
    throw new WorkerError('bad_request', 'Unsupported send request')
  }

  private async resolveTypingTarget(
    accountId: string,
    providerMessageId: string
  ): Promise<string | null> {
    if (!providerMessageId) return null
    const { data: messageRow, error: msgError } = await this.supabase
      .from('messages')
      .select('conversation_id, conversations!inner(account_id)')
      .eq('message_id', providerMessageId)
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle()
    if (msgError || !messageRow) return null
    const conversationId = (messageRow as { conversation_id?: string }).conversation_id
    if (!conversationId) return null
    const { data: conversation, error: convError } = await this.supabase
      .from('conversations')
      .select('contact:contacts(phone, wa_jid, wa_lid)')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convError || !conversation) return null
    type ContactTarget = {
      phone?: string | null
      wa_jid?: string | null
      wa_lid?: string | null
    }
    const rawContact = (conversation as { contact?: unknown }).contact
    const contact: ContactTarget | null = Array.isArray(rawContact)
      ? ((rawContact[0] as ContactTarget | undefined) ?? null)
      : ((rawContact as ContactTarget | null) ?? null)
    const phone = contact?.phone?.replace(/[^\d]/g, '')
    if (phone && phone.length >= 5) return phone
    const resolved = resolveBaileysSendTarget(contact)
    return resolved ? resolved.jid : null
  }

  async status(accountId: string): Promise<WorkerSessionSnapshot> {
    const session = this.sessions.get(accountId)
    if (session) return session.snapshot()

    const { data, error } = await this.supabase
      .from('whatsapp_sessions')
      .select(
        'account_id, status, me_jid, me_lid, phone_e164, push_name, last_connected_at, last_disconnect_code, last_error, reconnect_attempts, lock_owner, locked_until, updated_at'
      )
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      throw new WorkerError('internal', `Failed to load session state: ${error.message}`)
    }
    if (data) return snapshotFromRow(data as SessionRow, this.now())
    return {
      accountId,
      status: 'disconnected',
      qr: null,
      meJid: null,
      meLid: null,
      phoneE164: null,
      pushName: null,
      lastConnectedAt: null,
      lastDisconnectCode: null,
      lastError: null,
      reconnectAttempts: 0,
      workerId: null,
      updatedAt: new Date(this.now()).toISOString(),
    }
  }

  /**
   * Resume accounts that were connected/reconnecting/connecting before
   * a restart, plus sessions that were mid-pairing (their QR lives only
   * in memory, so a fresh one is generated).
   */
  async resumeAll(): Promise<number> {
    const { data, error } = await this.supabase
      .from('whatsapp_sessions')
      .select('account_id, status')
      .in('status', RESUMABLE_STATUSES)
    if (error) {
      this.logger.error('loading resumable sessions failed', { error: error.message })
      return 0
    }
    let resumed = 0
    for (const row of (data ?? []) as Array<{ account_id: string; status?: string }>) {
      const accountId = row.account_id
      try {
        await this.loadAccountConfig(accountId)
        const isPairing = row.status === 'pairing'
        const hasAuth = isPairing ? true : await this.authStore.has(accountId)
        if (!hasAuth) {
          this.logger.warn('session auth state missing; marking logged_out', {
            accountId,
          })
          await this.persistSession(accountId, {
            status: 'logged_out',
            last_error: 'Auth state is missing — pair this number again',
          })
          continue
        }
        const snapshot = await this.connect(accountId)
        this.logger.info('session resumed', {
          accountId,
          status: snapshot.status,
        })
        resumed += 1
      } catch (err) {
        this.logger.warn('session resume skipped', {
          accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return resumed
  }

  /**
   * Reconcile the DB session state with the sessions held locally.
   *
   * - stops a local session whose account config was removed
   * - resumes a resumable DB session that is not held locally — in
   *   particular a session skipped at boot because another worker still
   *   held an unexpired lease after a crash; once that lease expires the
   *   next tick claims it and resumes without manual intervention
   * - marks sessions whose auth state vanished as logged_out
   */
  async reconcile(): Promise<number> {
    if (this.reconciling || this.shuttingDown) return 0
    this.reconciling = true
    let resumed = 0
    try {
      for (const [accountId, session] of [...this.sessions.entries()]) {
        if (isTerminalSessionStatus(session.getStatus())) continue
        let configured = true
        try {
          await this.loadAccountConfig(accountId)
        } catch (err) {
          if (err instanceof WorkerError && err.code === 'not_configured') {
            configured = false
          } else {
            this.logger.warn('session reconcile: loading config failed', {
              accountId,
              error: err instanceof Error ? err.message : String(err),
            })
            continue
          }
        }
        if (!configured) {
          this.logger.warn(
            'account is no longer configured; stopping local session',
            { accountId }
          )
          this.sessions.delete(accountId)
          await session.stop().catch(() => undefined)
          await this.releaseLease(accountId)
          await this.updateSessionRow(accountId, {
            status: 'disconnected',
            last_error: null,
            reconnect_attempts: 0,
          })
        }
      }

      const { data, error } = await this.supabase
        .from('whatsapp_sessions')
        .select('account_id, status')
        .in('status', RESUMABLE_STATUSES)
      if (error) {
        this.logger.warn('session reconcile query failed', { error: error.message })
        return resumed
      }
      for (const row of (data ?? []) as Array<{ account_id: string; status?: string }>) {
        if (this.shuttingDown) break
        const accountId = row.account_id
        if (this.sessions.has(accountId)) continue
        try {
          try {
            await this.loadAccountConfig(accountId)
          } catch (err) {
            if (err instanceof WorkerError && err.code === 'not_configured') {
              await this.updateSessionRow(accountId, {
                status: 'disconnected',
                last_error: null,
                reconnect_attempts: 0,
              })
              continue
            }
            throw err
          }
          if (row.status !== 'pairing') {
            const hasAuth = await this.authStore.has(accountId)
            if (!hasAuth) {
              this.logger.warn('session auth state missing; marking logged_out', {
                accountId,
              })
              await this.persistSession(accountId, {
                status: 'logged_out',
                last_error: 'Auth state is missing — pair this number again',
              })
              continue
            }
          }
          const snapshot = await this.connect(accountId)
          this.logger.info('session reconciled', {
            accountId,
            status: snapshot.status,
          })
          resumed += 1
        } catch (err) {
          if (err instanceof WorkerError && err.code === 'locked') {
            this.logger.debug('session reconcile waiting for lease', { accountId })
          } else {
            this.logger.warn('session reconcile skipped', {
              accountId,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
      }
    } finally {
      this.reconciling = false
    }
    return resumed
  }

  startHeartbeat(): void {
    if (this.heartbeat) return
    this.shuttingDown = false
    this.heartbeat = setInterval(() => {
      void this.renewLeases()
    }, this.heartbeatIntervalMs)
    if (typeof this.heartbeat === 'object' && 'unref' in this.heartbeat) {
      this.heartbeat.unref()
    }
    this.reconcileTimer = setInterval(() => {
      void this.reconcile()
    }, this.reconcileIntervalMs)
    if (
      typeof this.reconcileTimer === 'object' &&
      this.reconcileTimer &&
      'unref' in this.reconcileTimer
    ) {
      this.reconcileTimer.unref()
    }
  }

  private async renewLeases(): Promise<void> {
    // A slow renewal RPC must never stack behind the heartbeat interval:
    // two concurrent passes would race the same lease rows and double the
    // per-account query load.
    if (this.renewing || this.shuttingDown) return
    this.renewing = true
    try {
      for (const accountId of [...this.ownedLeases]) {
        try {
          const session = this.sessions.get(accountId)
          if (session && isTerminalSessionStatus(session.getStatus())) {
            this.logger.info('releasing lease for terminal session', {
              accountId,
              status: session.getStatus(),
            })
            this.sessions.delete(accountId)
            await session.stop().catch(() => undefined)
            await this.releaseLease(accountId)
            continue
          }
          const { data, error } = await this.supabase.rpc(
            'renew_whatsapp_session_lease',
            {
              p_account_id: accountId,
              p_owner: this.config.workerId,
              p_lease_seconds: this.leaseSeconds,
            }
          )
          if (error) {
            this.logger.warn('renewing session lease failed', {
              accountId,
              error: error.message,
            })
            continue
          }
          if (data === false) {
            this.logger.warn('session lease lost to another worker; stopping local session', {
              accountId,
            })
            this.ownedLeases.delete(accountId)
            const lostSession = this.sessions.get(accountId)
            if (lostSession) {
              this.sessions.delete(accountId)
              await lostSession.stop().catch(() => undefined)
            }
          }
        } catch (err) {
          this.logger.warn('renewing session lease threw', { accountId, error: err })
        }
      }
    } finally {
      this.renewing = false
    }
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = null
    }
    await Promise.allSettled([...this.locks.values()])
    const entries = [...this.sessions.entries()]
    this.sessions.clear()
    // Stop every session in parallel: each stop drains its inbound
    // chain and event sink for up to ~10 s, so sequential stops would
    // exceed Compose's 30 s grace period with more than a couple of
    // accounts.
    await Promise.allSettled(
      entries.map(([accountId, session]) =>
        session.stop().catch((err) =>
          this.logger.warn('stopping session failed', { accountId, error: err })
        )
      )
    )
    const leased = new Set<string>([
      ...this.ownedLeases,
      ...entries.map(([accountId]) => accountId),
    ])
    await Promise.all([...leased].map((accountId) => this.releaseLease(accountId)))
  }
}
