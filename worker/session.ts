/**
 * One Baileys socket for one account.
 *
 * Owns the connection state machine
 *   disconnected → pairing → connecting → connected → reconnecting → connected
 * with terminal/attention states logged_out, banned, conflict and error.
 *
 * Design notes:
 * - `makeWASocket({ autoConnect: false, reconnect: false })` and an
 *   explicit reconnect loop with exponential backoff + jitter, so the
 *   disconnect-code matrix (401/403/411/440 terminal, 515 restart,
 *   408/428/500/503 transient) is enforced here instead of left to
 *   Baileys' defaults.
 * - The pairing QR lives only in `QrStore` (memory, short TTL). It is
 *   never logged and never written to the session row; snapshots include
 *   it only while the session is pairing.
 * - `creds.update` persists through the auth store's `saveCreds`.
 * - Inbound: `messages.upsert` (media persisted to `chat-media` first),
 *   `messages.reaction`, `messages.update` and `message-receipt.update`
 *   are normalized through the shared Phase 3 translation module and
 *   published to the app's shared inbound pipeline.
 * - Outbound: text (with quotes), media (bytes from storage / guarded
 *   URL fetch), templates (local render → parts), interactive
 *   buttons/lists (native + numbered fallback), reactions (target key)
 *   and typing presence, with Baileys errors mapped onto the stored
 *   `{ code, title, details }` failure shape.
 */

import makeWASocket, {
  Browsers,
  DisconnectReason,
  type AnyMessageContent,
  type BaileysEventMap,
  type ConnectionState,
  type DownloadMediaMessageContext,
  type LoginFailure,
  type UserFacingSocketConfig,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from 'baileys'

import type {
  NormalizedInboundEvent,
  ProviderMessageKey,
} from '../src/lib/whatsapp/events'
import type { InteractiveMessagePayload } from '../src/lib/whatsapp/interactive'
import type { MessageTemplate } from '../src/types'
import {
  isTerminalSessionStatus,
  type SessionStatus,
  type TemplateSendContent,
  type WorkerSessionSnapshot,
  type WorkerSendResult,
} from '../src/lib/whatsapp/worker-protocol'
import { explainDisconnectReason } from '../src/lib/whatsapp/baileys-errors'
import {
  buildBaileysInteractiveContent,
  buildNumberedInteractiveFallback,
  numberedOptionsForPayload,
} from '../src/lib/whatsapp/baileys-interactive'
import { isLidJid, isPnJid, normalizeJid, parseJid } from '../src/lib/whatsapp/jid'
import { normalizePhone } from '../src/lib/whatsapp/phone-utils'
import { normalizeProviderMessageKey } from '../src/lib/whatsapp/message-keys'
import {
  renderTemplate,
  TemplateRenderError,
  type RenderTemplateInput,
} from '../src/lib/whatsapp/template-render'
import type { OpenedAuthState, WorkerAuthStore } from './auth-store'
import { mapWithConcurrency } from './concurrency'
import { sendFailureError, WorkerError } from './errors'
import {
  normalizeMessagesUpsert,
  normalizeReactionEvents,
  normalizeStatusEvents,
  numericReplyCandidate,
} from './event-normalizer'
import { createBaileysLogger, type WorkerLogger } from './logger'
import {
  persistBaileysInboundMedia,
  type BaileysInboundMediaResult,
  type BaileysMediaStorage,
  type OutboundMediaKind,
  type OutboundMediaResult,
} from './media'
import type { WorkerMessageCache } from './message-cache'
import { DEFAULT_QR_TTL_MS, QrStore } from './qr'

export interface SessionPersistPatch {
  status?: SessionStatus
  me_jid?: string | null
  me_lid?: string | null
  phone_e164?: string | null
  push_name?: string | null
  device_info?: Record<string, unknown>
  last_connected_at?: string | null
  last_disconnect_code?: number | null
  last_error?: string | null
  reconnect_attempts?: number
}

export interface BaileysSessionDeps {
  accountId: string
  configOwnerUserId: string
  workerId: string
  authStore: WorkerAuthStore
  logger: WorkerLogger
  publishEvents(events: NormalizedInboundEvent[]): void | Promise<void>
  persistSession(patch: SessionPersistPatch): Promise<void>
  /** Persistent protocol-message cache used by getMessage after cache misses/restarts. */
  messageCache?: WorkerMessageCache | null
  /** In-memory getMessage cache entries per session (default 500). */
  messageCacheMemoryMax?: number
  /** Maximum concurrent inbound media downloads (clamped 1–4, default 3). */
  mediaConcurrency?: number
  /** Total inbound media download attempts including the first (default 2). */
  mediaDownloadAttempts?: number
  /** Per-attempt inbound media download timeout in ms (default 60s). */
  mediaDownloadTimeoutMs?: number
  /** Delay between inbound media download attempts in ms (default 500). */
  mediaDownloadRetryDelayMs?: number
  lookupMessageKey?(
    accountId: string,
    providerMessageId: string
  ): Promise<ProviderMessageKey | null>
  /** Storage used to persist inbound media to `chat-media`. */
  inboundMediaStorage?: BaileysMediaStorage | null
  /** Test seam: overrides Baileys' `downloadMediaMessage` for inbound media. */
  downloadInboundMedia?: (
    message: WAMessage,
    context: DownloadMediaMessageContext
  ) => Promise<Uint8Array | Buffer>
  /** Stored `interactive_payload` of a quoted message (numbered replies). */
  lookupQuotedInteractivePayload?(
    accountId: string,
    stanzaId: string
  ): Promise<InteractiveMessagePayload | null>
  /** Resolve outbound media links to bytes (storage download / SSRF-guarded fetch). */
  loadOutboundMedia?(args: {
    accountId: string
    link: string
    kind: OutboundMediaKind
  }): Promise<OutboundMediaResult>
  /** Reload a local template row when a send request carries no snapshot. */
  loadTemplate?(args: {
    accountId: string
    name: string
    language?: string
  }): Promise<MessageTemplate | null>
  /** Persist a newly learned LID ↔ PN mapping onto the contact row. */
  onLidMapping?(mapping: { lid: string; pn: string }): void | Promise<void>
  /** Look up the last outbound interactive prompt for a chat (DB fallback). */
  lookupLastInteractivePrompt?(
    accountId: string,
    chatJid: string
  ): Promise<InteractiveMessagePayload | null>
  /** Active window for unquoted numeric replies (default 24h). */
  promptTtlMs?: number
  /** Notify the manager when the session reaches a terminal status. */
  onTerminal?(): void | Promise<void>
  makeSocket?: (config: UserFacingSocketConfig) => WASocket
  now?: () => number
  random?: () => number
  qrTtlMs?: number
  maxReconnectAttempts?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

const DEFAULT_MAX_RECONNECT_ATTEMPTS = 8
const DEFAULT_BASE_DELAY_MS = 2_000
const DEFAULT_MAX_DELAY_MS = 60_000
const RESTART_REQUIRED_DELAY_MS = 1_000
const DEFAULT_MESSAGE_CACHE_MEMORY_MAX = 500
const DEFAULT_MEDIA_CONCURRENCY = 3
const MAX_MEDIA_CONCURRENCY = 4
const DEFAULT_MEDIA_DOWNLOAD_ATTEMPTS = 2
const DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000
const DEFAULT_MEDIA_DOWNLOAD_RETRY_DELAY_MS = 500

const PN_SUFFIX = '@s.whatsapp.net'

export function resolveRecipientJid(to: string): string {
  const trimmed = (to ?? '').trim()
  if (!trimmed) {
    throw new WorkerError('bad_request', 'Recipient is required')
  }
  if (trimmed.includes('@')) {
    const parsed = parseJid(trimmed)
    if (!parsed) {
      throw new WorkerError('bad_request', 'Recipient JID is malformed')
    }
    if (parsed.kind === 'pn' || parsed.kind === 'lid') {
      return normalizeJid(parsed.raw)
    }
    throw new WorkerError('bad_request', 'Unsupported recipient JID server')
  }
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) {
    throw new WorkerError('bad_request', 'Recipient phone number is invalid')
  }
  const digits = normalizePhone(trimmed)
  if (digits.length < 5 || digits.length > 20) {
    throw new WorkerError('bad_request', 'Recipient phone number is invalid')
  }
  return `${digits}${PN_SUFFIX}`
}

function phoneFromMeJid(jid: string | undefined | null): string | null {
  if (!jid) return null
  if (!jid.endsWith(PN_SUFFIX)) return null
  const user = jid.split('@')[0].split(':')[0]
  if (!/^\d{5,20}$/.test(user)) return null
  return `+${user}`
}

function disconnectStatusCode(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const boom = error as {
    output?: { statusCode?: unknown }
    statusCode?: unknown
  }
  const code = boom.output?.statusCode ?? boom.statusCode
  return typeof code === 'number' && Number.isFinite(code) ? code : null
}

function disconnectErrorMessage(error: unknown): string {
  if (!error) return 'Connection closed'
  if (error instanceof Error && error.message) return error.message
  return 'Connection closed'
}

function loginFailureMessage(failure: LoginFailure | null | undefined): string | null {
  if (!failure) return null
  const detail = failure.message || failure.noticeText || failure.noticeTitle
  switch (failure.kind) {
    case 'logged-out':
      return 'Logged out — the session was unlinked from the phone'
    case 'temporarily-banned':
      return detail
        ? `Account temporarily banned: ${detail}`
        : 'Account temporarily banned by WhatsApp'
    case 'banned':
      return detail ? `Account banned: ${detail}` : 'Account banned by WhatsApp'
    case 'locked':
      return 'Account locked by WhatsApp — unlock it on the phone and try again'
    case 'client-outdated':
      return 'WhatsApp client version is outdated — update Baileys/wacrm'
    case 'bad-client':
      return 'WhatsApp rejected the client description — update Baileys/wacrm'
    case 'server-error':
      return detail ? `WhatsApp server error: ${detail}` : 'WhatsApp server error'
    default:
      return detail ?? null
  }
}

const DEFAULT_PROMPT_TTL_MS = 24 * 60 * 60 * 1000

function chatPromptKeys(jid: string | null | undefined): string[] {
  const parsed = parseJid(jid)
  if (!parsed || (parsed.kind !== 'pn' && parsed.kind !== 'lid')) return []
  const normalized = normalizeJid(parsed.raw)
  const keys = new Set<string>()
  if (normalized) keys.add(normalized)
  keys.add(`${parsed.kind}:${parsed.user}`)
  if (parsed.user) keys.add(parsed.user)
  return [...keys]
}

interface TrackedPrompt {
  payload: InteractiveMessagePayload
  sentAt: number
}

export class BaileysSession {
  readonly accountId: string
  private readonly configOwnerUserId: string
  private readonly workerId: string
  private readonly authStore: WorkerAuthStore
  private readonly logger: WorkerLogger
  private readonly publishEvents: (
    events: NormalizedInboundEvent[]
  ) => void | Promise<void>
  private readonly persist: (patch: SessionPersistPatch) => Promise<void>
  private readonly persistedMessageCache: WorkerMessageCache | null
  private readonly mediaConcurrency: number
  private readonly mediaDownloadAttempts: number
  private readonly mediaDownloadTimeoutMs: number
  private readonly mediaDownloadRetryDelayMs: number
  private readonly lookupMessageKey?: BaileysSessionDeps['lookupMessageKey']
  private readonly inboundMediaStorage: BaileysMediaStorage | null
  private readonly downloadInboundMedia?: BaileysSessionDeps['downloadInboundMedia']
  private readonly lookupQuotedInteractivePayload?: BaileysSessionDeps['lookupQuotedInteractivePayload']
  private readonly loadOutboundMedia?: BaileysSessionDeps['loadOutboundMedia']
  private readonly loadTemplate?: BaileysSessionDeps['loadTemplate']
  private readonly onLidMapping?: BaileysSessionDeps['onLidMapping']
  private readonly onTerminal?: BaileysSessionDeps['onTerminal']
  private readonly lookupLastInteractivePrompt?: BaileysSessionDeps['lookupLastInteractivePrompt']
  private readonly promptTtlMs: number
  private readonly makeSocket: (config: UserFacingSocketConfig) => WASocket
  private readonly now: () => number
  private readonly random: () => number
  private readonly maxReconnectAttempts: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly qr: QrStore

  private sock: WASocket | null = null
  private authState: OpenedAuthState | null = null
  private status: SessionStatus = 'disconnected'
  private reconnectAttempts = 0
  private lastDisconnectCode: number | null = null
  private lastError: string | null = null
  private meJid: string | null = null
  private meLid: string | null = null
  private phoneE164: string | null = null
  private pushName: string | null = null
  private lastConnectedAt: string | null = null
  private deviceInfo: Record<string, unknown> = {}
  private updatedAt: string
  private stopping = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private started = false
  private loginFailure: LoginFailure | null = null
  private inboundChain: Promise<void> = Promise.resolve()
  private readonly messageCache = new Map<string, WAMessage>()
  private readonly messageCacheMemoryMax: number
  private memoryCacheHits = 0
  private memoryCacheMisses = 0
  private readonly promptByChat = new Map<string, TrackedPrompt>()
  private readonly promptByMessage = new Map<string, TrackedPrompt>()
  private terminalNotified = false

  constructor(deps: BaileysSessionDeps) {
    this.accountId = deps.accountId
    this.configOwnerUserId = deps.configOwnerUserId
    this.workerId = deps.workerId
    this.authStore = deps.authStore
    this.logger = deps.logger
    this.publishEvents = deps.publishEvents
    this.persist = deps.persistSession
    this.persistedMessageCache = deps.messageCache ?? null
    this.messageCacheMemoryMax = Math.max(
      1,
      Math.floor(deps.messageCacheMemoryMax ?? DEFAULT_MESSAGE_CACHE_MEMORY_MAX)
    )
    this.mediaConcurrency = Math.min(
      MAX_MEDIA_CONCURRENCY,
      Math.max(1, Math.floor(deps.mediaConcurrency ?? DEFAULT_MEDIA_CONCURRENCY))
    )
    this.mediaDownloadAttempts = Math.max(
      1,
      Math.floor(deps.mediaDownloadAttempts ?? DEFAULT_MEDIA_DOWNLOAD_ATTEMPTS)
    )
    this.mediaDownloadTimeoutMs = Math.max(
      0,
      Math.floor(deps.mediaDownloadTimeoutMs ?? DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_MS)
    )
    this.mediaDownloadRetryDelayMs = Math.max(
      0,
      Math.floor(
        deps.mediaDownloadRetryDelayMs ?? DEFAULT_MEDIA_DOWNLOAD_RETRY_DELAY_MS
      )
    )
    this.lookupMessageKey = deps.lookupMessageKey
    this.inboundMediaStorage = deps.inboundMediaStorage ?? null
    this.downloadInboundMedia = deps.downloadInboundMedia
    this.lookupQuotedInteractivePayload = deps.lookupQuotedInteractivePayload
    this.loadOutboundMedia = deps.loadOutboundMedia
    this.loadTemplate = deps.loadTemplate
    this.onLidMapping = deps.onLidMapping
    this.onTerminal = deps.onTerminal
    this.lookupLastInteractivePrompt = deps.lookupLastInteractivePrompt
    this.promptTtlMs = deps.promptTtlMs ?? DEFAULT_PROMPT_TTL_MS
    this.makeSocket = deps.makeSocket ?? ((config) => makeWASocket(config))
    this.now = deps.now ?? (() => Date.now())
    this.random = deps.random ?? (() => Math.random())
    this.maxReconnectAttempts =
      deps.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS
    this.reconnectBaseDelayMs = deps.reconnectBaseDelayMs ?? DEFAULT_BASE_DELAY_MS
    this.reconnectMaxDelayMs = deps.reconnectMaxDelayMs ?? DEFAULT_MAX_DELAY_MS
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms)
        if (typeof timer === 'object' && timer && 'unref' in timer) {
          timer.unref()
        }
        return timer
      })
    this.clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer))
    this.qr = new QrStore({ ttlMs: deps.qrTtlMs ?? DEFAULT_QR_TTL_MS, now: this.now })
    this.updatedAt = new Date(this.now()).toISOString()
  }

  snapshot(): WorkerSessionSnapshot {
    const qrSnapshot = this.status === 'pairing' ? this.qr.snapshot() : null
    return {
      accountId: this.accountId,
      status: this.status,
      qr: qrSnapshot,
      meJid: this.meJid,
      meLid: this.meLid,
      phoneE164: this.phoneE164,
      pushName: this.pushName,
      lastConnectedAt: this.lastConnectedAt,
      lastDisconnectCode: this.lastDisconnectCode,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      workerId: this.workerId,
      updatedAt: this.updatedAt,
    }
  }

  isConnected(): boolean {
    return this.status === 'connected'
  }

  getStatus(): SessionStatus {
    return this.status
  }

  /** Start (or resume) the session: open auth state, build socket, connect. */
  async start(): Promise<WorkerSessionSnapshot> {
    if (this.started && (this.status === 'connected' || this.status === 'connecting' || this.status === 'pairing' || this.status === 'reconnecting')) {
      return this.snapshot()
    }
    this.stopping = false
    this.started = true
    await this.openSocketAndConnect()
    return this.snapshot()
  }

  private async openSocketAndConnect(): Promise<void> {
    if (this.stopping) return
    if (!this.authState) {
      this.authState = await this.authStore.open(this.accountId)
    }
    if (!this.sock) {
      const socketConfig: UserFacingSocketConfig = {
        auth: this.authState.state,
        logger: createBaileysLogger(this.logger.child('baileys')) as never,
        autoConnect: false,
        reconnect: false,
        browser: Browsers.appropriate('Chrome'),
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        emitOwnEvents: false,
        printQRInTerminal: false,
        connectTimeoutMs: 30_000,
        defaultQueryTimeoutMs: 60_000,
        keepAliveIntervalMs: 30_000,
        getMessage: async (key) => {
          const id = key?.id
          if (!id) return undefined
          const cached = this.messageCache.get(id)
          if (cached?.message) {
            this.memoryCacheHits += 1
            return cached.message as never
          }
          this.memoryCacheMisses += 1
          const stored = await this.loadPersistedMessage(id, key)
          return (stored ?? undefined) as never
        },
      }
      const sock = this.makeSocket(socketConfig)
      this.sock = sock
      this.attachListeners(sock)
    }

    this.loginFailure = null
    this.setStatus('connecting')
    await this.persistPatch({
      status: 'connecting',
      last_error: null,
    })

    // Do not await sock.connect(): it resolves only after the connection
    // opens (or rejects when it closes), which for a new pairing means
    // waiting for a QR scan. The connect RPC returns once the socket is
    // started; QR/connected/error state flows through connection.update.
    void Promise.resolve(this.sock.connect()).catch((err) => {
      this.logger.debug('socket connect promise rejected', {
        accountId: this.accountId,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }

  private attachListeners(sock: WASocket): void {
    const ev = sock.ev
    // Events from a socket that was replaced (restart) or is being
    // closed must not drive the state machine of the current socket.
    const isCurrent = () => this.sock === sock
    ev.on('connection.update', (update: Partial<ConnectionState>) => {
      if (!isCurrent()) return
      void this.handleConnectionUpdate(update).catch((err) => {
        this.logger.error('connection.update handler failed', {
          accountId: this.accountId,
          error: err,
        })
      })
    })
    ev.on('creds.update', () => {
      if (!isCurrent()) return
      void this.saveCreds()
    })
    ev.on('messages.upsert', (upsert: BaileysEventMap['messages.upsert']) => {
      if (!isCurrent()) return
      this.enqueueInbound(() => this.handleMessagesUpsert(upsert))
    })
    ev.on('messages.reaction', (reactions: BaileysEventMap['messages.reaction']) => {
      if (!isCurrent()) return
      // Queue behind in-flight upserts so a reaction cannot overtake the
      // message it targets while that batch is still downloading media.
      this.enqueueInbound(async () => {
        this.handleReactions(reactions)
      })
    })
    ev.on('messages.update', (updates: BaileysEventMap['messages.update']) => {
      if (!isCurrent()) return
      this.enqueueInbound(async () => {
        this.handleStatusUpdates({ updates })
      })
    })
    ev.on(
      'message-receipt.update',
      (receipts: BaileysEventMap['message-receipt.update']) => {
        if (!isCurrent()) return
        this.enqueueInbound(async () => {
          this.handleStatusUpdates({ receipts })
        })
      }
    )
    ev.on(
      'lid-mapping.update',
      (mapping: BaileysEventMap['lid-mapping.update']) => {
        if (!isCurrent()) return
        this.handleLidMapping(mapping)
      }
    )
  }

  private rememberPrompt(
    payload: InteractiveMessagePayload,
    jid: string,
    messageId?: string | null
  ): void {
    if (numberedOptionsForPayload(payload).length === 0) return
    const entry: TrackedPrompt = { payload, sentAt: this.now() }
    for (const key of chatPromptKeys(jid)) {
      this.promptByChat.delete(key)
      this.promptByChat.set(key, entry)
    }
    if (messageId) {
      this.promptByMessage.delete(messageId)
      this.promptByMessage.set(messageId, entry)
    }
    while (this.promptByChat.size > 1000) {
      const oldest = this.promptByChat.keys().next().value
      if (oldest === undefined) break
      this.promptByChat.delete(oldest)
    }
    while (this.promptByMessage.size > 500) {
      const oldest = this.promptByMessage.keys().next().value
      if (oldest === undefined) break
      this.promptByMessage.delete(oldest)
    }
  }

  private findPromptForMessage(messageId: string): InteractiveMessagePayload | null {
    const entry = this.promptByMessage.get(messageId)
    if (!entry) return null
    if (this.now() - entry.sentAt > this.promptTtlMs) {
      this.promptByMessage.delete(messageId)
      return null
    }
    return entry.payload
  }

  private findPromptForChat(
    jids: Array<string | null | undefined>
  ): InteractiveMessagePayload | null {
    for (const jid of jids) {
      for (const key of chatPromptKeys(jid)) {
        const entry = this.promptByChat.get(key)
        if (!entry) continue
        if (this.now() - entry.sentAt > this.promptTtlMs) {
          this.promptByChat.delete(key)
          continue
        }
        return entry.payload
      }
    }
    return null
  }

  private clearPrompts(): void {
    this.promptByChat.clear()
    this.promptByMessage.clear()
  }

  private rememberMessage(message: WAMessage | null | undefined): void {
    const id = message?.key?.id
    if (!id || !message?.message) return
    if (this.messageCache.has(id)) this.messageCache.delete(id)
    this.messageCache.set(id, message)
    while (this.messageCache.size > this.messageCacheMemoryMax) {
      const oldest = this.messageCache.keys().next().value
      if (oldest === undefined) break
      this.messageCache.delete(oldest)
    }
  }

  private cacheMessage(message: WAMessage | null | undefined): void {
    const id = message?.key?.id
    if (!id || !message?.message) return
    this.rememberMessage(message)
    if (!this.persistedMessageCache) return
    void this.persistedMessageCache.put(this.accountId, message).catch((err) => {
      this.logger.warn('persisting cached message failed', {
        accountId: this.accountId,
        messageId: id,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }

  /** In-memory getMessage cache hit/miss counters (for /health). */
  cacheStats(): { memoryHits: number; memoryMisses: number } {
    return { memoryHits: this.memoryCacheHits, memoryMisses: this.memoryCacheMisses }
  }

  private async loadPersistedMessage(
    id: string,
    key?: WAMessageKey
  ): Promise<unknown | null> {
    if (!this.persistedMessageCache) return null
    try {
      const stored = await this.persistedMessageCache.get(this.accountId, id)
      if (!stored) return null
      // Rebuild the Baileys key from the stored metadata, falling back to
      // the request key only when the row predates migration 096.
      const participant = stored.participant ?? key?.participant ?? null
      this.rememberMessage({
        key: {
          remoteJid: stored.remoteJid ?? key?.remoteJid ?? undefined,
          id,
          fromMe: stored.fromMe ?? Boolean(key?.fromMe),
          ...(participant ? { participant } : {}),
        },
        message: stored.message as WAMessage['message'],
      } as WAMessage)
      return stored.message
    } catch (err) {
      this.logger.warn('persisted message lookup failed', {
        accountId: this.accountId,
        messageId: id,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  private clearPersistedMessages(): void {
    if (!this.persistedMessageCache) return
    void this.persistedMessageCache
      .clearAccount(this.accountId)
      .catch((err) => {
        this.logger.warn('clearing persisted message cache failed', {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  private handleLidMapping(
    mapping: { lid?: string | null; pn?: string | null } | null | undefined
  ): void {
    if (!mapping || !this.onLidMapping) return
    const lid = normalizeJid(mapping.lid ?? '')
    const pn = normalizeJid(mapping.pn ?? '')
    if (!isLidJid(lid) || !isPnJid(pn)) return
    const handler = this.onLidMapping
    void Promise.resolve()
      .then(() => handler({ lid, pn }))
      .catch((err) => {
        this.logger.warn('lid mapping handling failed', {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  private enqueueInbound(task: () => Promise<void>): void {
    this.inboundChain = this.inboundChain
      .then(task)
      .catch((err) => {
        this.logger.error('inbound event handling failed', {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  private async saveCreds(): Promise<void> {
    if (!this.authState) return
    try {
      await this.authState.saveCreds()
    } catch (err) {
      this.logger.error('saving auth credentials failed', {
        accountId: this.accountId,
        error: err,
      })
    }
  }

  private async handleMessagesUpsert(
    upsert: BaileysEventMap['messages.upsert']
  ): Promise<void> {
    try {
      // `notify` is the live delivery; `append` covers offline stanzas
      // replayed after reconnecting (`node.attrs.offline`) — real customer
      // messages sent while the worker was down. History sync arrives via
      // `messaging-history.set`, not here; own echoes are filtered by the
      // normalizer (fromMe) and protocol/history notifications by content.
      const upsertType = upsert?.type
      if (upsertType && upsertType !== 'notify' && upsertType !== 'append') return
      const includeAppend = upsertType === 'append'
      const mediaByMessageId: Record<string, BaileysInboundMediaResult> = {}
      const quotedInteractivePayloadByStanzaId: Record<
        string,
        InteractiveMessagePayload
      > = {}
      const interactivePayloadByMessageId: Record<
        string,
        InteractiveMessagePayload
      > = {}
      const messages = Array.isArray(upsert?.messages) ? upsert.messages : []
      const downloadContext: DownloadMediaMessageContext = {
        reuploadRequest: (message: WAMessage) =>
          this.sock
            ? this.sock.updateMediaMessage(message)
            : Promise.resolve(message),
        logger: createBaileysLogger(
          this.logger.child('media')
        ) as unknown as DownloadMediaMessageContext['logger'],
      }

      for (const message of messages) {
        this.cacheMessage(message)
      }

      const candidates = messages.filter((message) => {
        const key = message?.key
        return Boolean(key?.id && !key.fromMe)
      })

      // Media downloads run in parallel up to the configured concurrency
      // (default 3, capped at 4); results are merged in the original
      // message order so normalized event ordering is unchanged.
      const prepared = await mapWithConcurrency(
        candidates,
        this.mediaConcurrency,
        async (message) => {
          const key = message.key
          const id = key?.id as string
          let media: BaileysInboundMediaResult | null = null
          let quotedPayload: InteractiveMessagePayload | null = null
          let interactivePayload: InteractiveMessagePayload | null = null
          const candidate = numericReplyCandidate(message)
          try {
            if (this.inboundMediaStorage) {
              media = await persistBaileysInboundMedia({
                message,
                accountId: this.accountId,
                storage: this.inboundMediaStorage,
                download: this.downloadInboundMedia
                  ? (msg) => this.downloadInboundMedia!(msg, downloadContext)
                  : undefined,
                downloadContext,
                logger: this.logger,
                now: this.now,
                downloadAttempts: this.mediaDownloadAttempts,
                downloadTimeoutMs: this.mediaDownloadTimeoutMs,
                downloadRetryDelayMs: this.mediaDownloadRetryDelayMs,
              })
            }

            if (candidate?.stanzaId) {
              const cached = this.findPromptForMessage(candidate.stanzaId)
              if (cached) {
                quotedPayload = cached
              } else if (this.lookupQuotedInteractivePayload) {
                try {
                  const payload = await this.lookupQuotedInteractivePayload(
                    this.accountId,
                    candidate.stanzaId
                  )
                  if (payload) quotedPayload = payload
                } catch (err) {
                  this.logger.warn('quoted interactive payload lookup failed', {
                    accountId: this.accountId,
                    error: err instanceof Error ? err.message : String(err),
                  })
                }
              }
            } else if (candidate && id) {
              let payload = this.findPromptForChat([
                key.remoteJid,
                key.remoteJidAlt,
              ])
              if (!payload && this.lookupLastInteractivePrompt) {
                for (const jid of [key.remoteJid, key.remoteJidAlt]) {
                  if (!jid) continue
                  try {
                    payload = await this.lookupLastInteractivePrompt(
                      this.accountId,
                      jid
                    )
                  } catch (err) {
                    this.logger.warn('last interactive prompt lookup failed', {
                      accountId: this.accountId,
                      error: err instanceof Error ? err.message : String(err),
                    })
                  }
                  if (payload) break
                }
              }
              if (payload) interactivePayload = payload
            }
          } catch (err) {
            this.logger.warn('inbound message preparation failed', {
              accountId: this.accountId,
              messageId: id ?? null,
              error: err instanceof Error ? err.message : String(err),
            })
          }
          return {
            id,
            stanzaId: candidate?.stanzaId ?? null,
            media,
            quotedPayload,
            interactivePayload,
          }
        }
      )

      for (const item of prepared) {
        if (item.media) mediaByMessageId[item.id] = item.media
        if (item.quotedPayload && item.stanzaId) {
          quotedInteractivePayloadByStanzaId[item.stanzaId] = item.quotedPayload
        }
        if (item.interactivePayload) {
          interactivePayloadByMessageId[item.id] = item.interactivePayload
        }
      }

      const events = normalizeMessagesUpsert(upsert, {
        accountId: this.accountId,
        configOwnerUserId: this.configOwnerUserId,
        nowMs: this.now,
        mediaByMessageId,
        quotedInteractivePayloadByStanzaId,
        interactivePayloadByMessageId,
        includeAppend,
      })
      if (events.length > 0) {
        this.logger.info('inbound messages normalized', {
          accountId: this.accountId,
          count: events.length,
        })
        await Promise.resolve(this.publishEvents(events))
      }
    } catch (err) {
      this.logger.error('messages.upsert normalization failed', {
        accountId: this.accountId,
        error: err,
      })
    }
  }

  private async handleReactions(
    reactions: BaileysEventMap['messages.reaction']
  ): Promise<void> {
    try {
      const events = normalizeReactionEvents(reactions, {
        accountId: this.accountId,
        configOwnerUserId: this.configOwnerUserId,
        nowMs: this.now,
      })
      if (events.length > 0) {
        this.logger.info('inbound reactions normalized', {
          accountId: this.accountId,
          count: events.length,
        })
        await Promise.resolve(this.publishEvents(events))
      }
    } catch (err) {
      this.logger.error('messages.reaction normalization failed', {
        accountId: this.accountId,
        error: err,
      })
    }
  }

  private async handleStatusUpdates(
    args: Parameters<typeof normalizeStatusEvents>[0]
  ): Promise<void> {
    try {
      const events = normalizeStatusEvents(args, {
        accountId: this.accountId,
        configOwnerUserId: this.configOwnerUserId,
        nowMs: this.now,
      })
      if (events.length > 0) {
        this.logger.info('inbound status updates normalized', {
          accountId: this.accountId,
          count: events.length,
        })
        await Promise.resolve(this.publishEvents(events))
      }
    } catch (err) {
      this.logger.error('message status normalization failed', {
        accountId: this.accountId,
        error: err,
      })
    }
  }

  private setStatus(status: SessionStatus): void {
    this.status = status
    this.updatedAt = new Date(this.now()).toISOString()
    if (!isTerminalSessionStatus(status)) {
      this.terminalNotified = false
      return
    }
    if (this.stopping || this.terminalNotified) return
    this.terminalNotified = true
    const notify = this.onTerminal
    if (!notify) return
    void Promise.resolve()
      .then(() => notify())
      .catch((err) => {
        this.logger.warn('terminal session notification failed', {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  private async persistPatch(patch: SessionPersistPatch): Promise<void> {
    this.updatedAt = new Date(this.now()).toISOString()
    try {
      await this.persist(patch)
    } catch (err) {
      this.logger.error('persisting session state failed', {
        accountId: this.accountId,
        error: err,
      })
    }
  }

  private async handleConnectionUpdate(update: Partial<ConnectionState>): Promise<void> {
    if (update.passkeyRequired) {
      this.lastError =
        'WhatsApp requires passkey verification, which Baileys cannot complete yet — update Baileys/wacrm'
      this.setStatus('error')
      this.qr.clear()
      await this.stopSocketKeepCreds()
      await this.persistPatch({
        status: 'error',
        last_error: this.lastError,
        last_disconnect_code: this.lastDisconnectCode,
        reconnect_attempts: this.reconnectAttempts,
      })
      return
    }

    if (update.loginFailure) {
      this.loginFailure = update.loginFailure
      const message = loginFailureMessage(update.loginFailure)
      if (message) this.lastError = message
    }

    if (update.reachoutTimeLock) {
      this.deviceInfo = {
        ...this.deviceInfo,
        reachout_time_lock: {
          active: Boolean(update.reachoutTimeLock.isActive),
          endsAt: update.reachoutTimeLock.timeEnforcementEnds
            ? new Date(update.reachoutTimeLock.timeEnforcementEnds).toISOString()
            : null,
          enforcementType: update.reachoutTimeLock.enforcementType ?? null,
        },
      }
      await this.persistPatch({ device_info: this.deviceInfo })
    }

    if (update.qr) {
      const snapshot = this.qr.set(update.qr)
      this.setStatus('pairing')
      this.lastError = null
      this.lastDisconnectCode = null
      this.logger.info('pairing QR issued', {
        accountId: this.accountId,
        expiresAt: snapshot.expiresAt,
      })
      await this.persistPatch({
        status: 'pairing',
        last_error: null,
        last_disconnect_code: null,
      })
      return
    }

    if (update.connection === 'connecting') {
      if (this.status !== 'pairing') {
        this.setStatus('connecting')
        await this.persistPatch({ status: 'connecting' })
      }
      return
    }

    if (update.connection === 'open') {
      this.qr.clear()
      this.setStatus('connected')
      this.reconnectAttempts = 0
      this.lastDisconnectCode = null
      this.lastError = null
      this.loginFailure = null
      const me = this.sock?.user ?? this.authState?.state.creds.me
      this.meJid = me?.id ?? null
      this.meLid = me?.lid ?? null
      this.phoneE164 = phoneFromMeJid(me?.id)
      this.pushName = me?.name ?? null
      this.lastConnectedAt = new Date(this.now()).toISOString()
      this.deviceInfo = {
        ...this.deviceInfo,
        platform: this.authState?.state.creds.platform ?? null,
      }
      this.logger.info('session connected', {
        accountId: this.accountId,
        hasPhone: Boolean(this.phoneE164),
      })
      await this.persistPatch({
        status: 'connected',
        me_jid: this.meJid,
        me_lid: this.meLid,
        phone_e164: this.phoneE164,
        push_name: this.pushName,
        last_connected_at: this.lastConnectedAt,
        last_disconnect_code: null,
        last_error: null,
        reconnect_attempts: 0,
        device_info: this.deviceInfo,
      })
      return
    }

    if (update.connection === 'close') {
      if (this.stopping) return
      const error = update.lastDisconnect?.error
      const code = disconnectStatusCode(error)
      const message = disconnectErrorMessage(error)
      await this.handleDisconnect(code, message, update.loginFailure ?? this.loginFailure)
    }
  }

  private async handleDisconnect(
    code: number | null,
    message: string,
    loginFailure: LoginFailure | null
  ): Promise<void> {
    this.lastDisconnectCode = code
    const failureMessage = loginFailureMessage(loginFailure)
    const explained = explainDisconnectReason(code, message)
    this.deviceInfo = {
      ...this.deviceInfo,
      last_failure: {
        code: explained.code,
        title: explained.title,
        details: explained.details,
      },
    }

    // Terminal: unlinked / logged out → clear auth state, prompt new QR.
    if (
      code === DisconnectReason.loggedOut ||
      loginFailure?.kind === 'logged-out'
    ) {
      this.logger.warn('session logged out', { accountId: this.accountId, code })
      await this.stopSocketKeepCreds()
      try {
        await this.authStore.clear(this.accountId)
      } catch (err) {
        this.logger.error('clearing auth state after logout failed', {
          accountId: this.accountId,
          error: err,
        })
      }
      this.qr.clear()
      this.clearMe()
      this.setStatus('logged_out')
      this.lastError = failureMessage ?? 'Logged out — pair this number again'
      await this.persistPatch({
        status: 'logged_out',
        last_disconnect_code: code ?? 401,
        last_error: this.lastError,
        reconnect_attempts: this.reconnectAttempts,
        me_jid: null,
        me_lid: null,
        phone_e164: null,
        push_name: null,
        device_info: this.deviceInfo,
      })
      return
    }

    // Terminal: banned / forbidden → stop reconnecting.
    if (
      code === DisconnectReason.forbidden ||
      loginFailure?.kind === 'banned' ||
      loginFailure?.kind === 'temporarily-banned' ||
      loginFailure?.kind === 'locked'
    ) {
      this.logger.warn('session forbidden/banned', { accountId: this.accountId, code })
      await this.stopSocketKeepCreds()
      this.qr.clear()
      this.setStatus('banned')
      this.lastError = failureMessage ?? 'Account forbidden or banned by WhatsApp'
      await this.persistPatch({
        status: 'banned',
        last_disconnect_code: code ?? 403,
        last_error: this.lastError,
        reconnect_attempts: this.reconnectAttempts,
        device_info: this.deviceInfo,
      })
      return
    }

    // Terminal: multi-device protocol mismatch.
    if (code === DisconnectReason.multideviceMismatch) {
      this.logger.warn('session multidevice mismatch', { accountId: this.accountId, code })
      await this.stopSocketKeepCreds()
      this.qr.clear()
      this.setStatus('error')
      this.lastError =
        'Multi-device protocol mismatch — update the Baileys dependency/client version'
      await this.persistPatch({
        status: 'error',
        last_disconnect_code: code,
        last_error: this.lastError,
        reconnect_attempts: this.reconnectAttempts,
        device_info: this.deviceInfo,
      })
      return
    }

    // Terminal: another socket connected with the same credentials.
    if (code === DisconnectReason.connectionReplaced) {
      this.logger.warn('session connection replaced', { accountId: this.accountId, code })
      await this.stopSocketKeepCreds()
      this.qr.clear()
      this.setStatus('conflict')
      this.lastError =
        'Another session connected with the same credentials (conflict)'
      await this.persistPatch({
        status: 'conflict',
        last_disconnect_code: code,
        last_error: this.lastError,
        reconnect_attempts: this.reconnectAttempts,
        device_info: this.deviceInfo,
      })
      return
    }

    // Client outdated / bad client from login failure are terminal too.
    if (
      loginFailure?.kind === 'client-outdated' ||
      loginFailure?.kind === 'bad-client'
    ) {
      await this.stopSocketKeepCreds()
      this.qr.clear()
      this.setStatus('error')
      this.lastError = failureMessage ?? 'WhatsApp rejected the client'
      await this.persistPatch({
        status: 'error',
        last_disconnect_code: code,
        last_error: this.lastError,
        reconnect_attempts: this.reconnectAttempts,
        device_info: this.deviceInfo,
      })
      return
    }

    // 515 restartRequired: expected right after pairing; restart quickly.
    if (code === DisconnectReason.restartRequired) {
      this.logger.info('session restart required', { accountId: this.accountId, code })
      this.setStatus('reconnecting')
      this.lastError = null
      await this.persistPatch({
        status: 'reconnecting',
        last_disconnect_code: code,
        last_error: null,
        reconnect_attempts: this.reconnectAttempts,
        device_info: this.deviceInfo,
      })
      this.scheduleReconnect(RESTART_REQUIRED_DELAY_MS)
      return
    }

    // Transient disconnect: exponential backoff + jitter, capped attempts.
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.logger.error('reconnect attempts exhausted', {
        accountId: this.accountId,
        code,
        attempts: this.reconnectAttempts,
      })
      await this.stopSocketKeepCreds()
      this.qr.clear()
      this.setStatus('error')
      this.lastError = `Reconnect attempts exhausted (last close code ${code ?? 'unknown'}: ${message})`
      await this.persistPatch({
        status: 'error',
        last_disconnect_code: code,
        last_error: this.lastError,
        reconnect_attempts: this.reconnectAttempts,
        device_info: this.deviceInfo,
      })
      return
    }

    this.reconnectAttempts += 1
    const delay = this.computeBackoffMs(this.reconnectAttempts)
    this.setStatus('reconnecting')
    this.lastError = message
    this.logger.warn('session disconnected; scheduling reconnect', {
      accountId: this.accountId,
      code,
      attempt: this.reconnectAttempts,
      delayMs: delay,
    })
    await this.persistPatch({
      status: 'reconnecting',
      last_disconnect_code: code,
      last_error: message,
      reconnect_attempts: this.reconnectAttempts,
      device_info: this.deviceInfo,
    })
    this.scheduleReconnect(delay)
  }

  computeBackoffMs(attempt: number): number {
    const exp = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** Math.max(0, attempt - 1)
    )
    const jitter = 0.5 + this.random() * 0.5
    return Math.max(250, Math.round(exp * jitter))
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectTimer) this.clearTimer(this.reconnectTimer)
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null
      if (this.stopping) return
      void this.reconnectNow()
    }, delayMs)
  }

  private async reconnectNow(): Promise<void> {
    if (this.stopping) return
    this.logger.info('reconnecting session', {
      accountId: this.accountId,
      attempt: this.reconnectAttempts,
    })
    try {
      // A socket that was destroyed can't connect again — open a fresh
      // one from the still-open auth state.
      if (this.sock && this.sock.status === 'destroyed') {
        await this.stopSocketKeepCreds()
      }
      await this.openSocketAndConnect()
    } catch (err) {
      this.logger.error('reconnect failed', {
        accountId: this.accountId,
        error: err,
      })
      if (this.reconnectAttempts < this.maxReconnectAttempts) {
        this.reconnectAttempts += 1
        this.scheduleReconnect(this.computeBackoffMs(this.reconnectAttempts))
      } else {
        this.setStatus('error')
        this.lastError = 'Reconnect failed'
        await this.persistPatch({
          status: 'error',
          last_error: this.lastError,
          reconnect_attempts: this.reconnectAttempts,
        })
      }
    }
  }

  private clearMe(): void {
    this.meJid = null
    this.meLid = null
    this.phoneE164 = null
    this.pushName = null
    this.messageCache.clear()
    this.clearPrompts()
    this.clearPersistedMessages()
  }

  /** Ends the socket and closes the auth state without deleting creds. */
  private async stopSocketKeepCreds(): Promise<void> {
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const sock = this.sock
    const authState = this.authState
    this.sock = null
    this.authState = null
    if (sock) {
      try {
        await sock.end(undefined)
      } catch (err) {
        this.logger.debug('ending socket failed', {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (authState) {
      try {
        await authState.close()
      } catch (err) {
        this.logger.warn('closing auth state failed', {
          accountId: this.accountId,
          error: err,
        })
      }
    }
  }

  /** Manual disconnect: close the socket, keep credentials for reconnect. */
  async disconnect(): Promise<WorkerSessionSnapshot> {
    this.stopping = true
    this.started = false
    this.qr.clear()
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
    await this.stopSocketKeepCreds()
    this.reconnectAttempts = 0
    this.lastDisconnectCode = null
    this.lastError = null
    this.setStatus('disconnected')
    await this.persistPatch({
      status: 'disconnected',
      last_disconnect_code: null,
      last_error: null,
      reconnect_attempts: 0,
    })
    return this.snapshot()
  }

  /** Logout: unlink on WhatsApp, clear auth state, mark logged_out. */
  async logout(): Promise<WorkerSessionSnapshot> {
    this.stopping = true
    this.started = false
    this.qr.clear()
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const sock = this.sock
    if (sock) {
      try {
        await sock.logout()
      } catch (err) {
        this.logger.debug('socket logout failed; clearing local auth state anyway', {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    await this.stopSocketKeepCreds()
    await this.authStore.clear(this.accountId)
    this.clearMe()
    this.reconnectAttempts = 0
    this.lastDisconnectCode = null
    this.lastError = null
    this.setStatus('logged_out')
    await this.persistPatch({
      status: 'logged_out',
      last_disconnect_code: null,
      last_error: null,
      reconnect_attempts: 0,
      me_jid: null,
      me_lid: null,
      phone_e164: null,
      push_name: null,
    })
    return this.snapshot()
  }

  /** Restart the socket with the same credentials. */
  async restart(): Promise<WorkerSessionSnapshot> {
    this.stopping = true
    this.started = false
    this.qr.clear()
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
    await this.stopSocketKeepCreds()
    this.reconnectAttempts = 0
    this.lastDisconnectCode = null
    this.lastError = null
    this.stopping = false
    this.started = true
    try {
      await this.openSocketAndConnect()
    } catch (err) {
      this.lastError =
        err instanceof Error ? err.message : 'Failed to restart session'
      this.setStatus('error')
      await this.persistPatch({
        status: 'error',
        last_error: this.lastError,
      })
      throw err instanceof WorkerError
        ? err
        : new WorkerError('internal', this.lastError)
    }
    return this.snapshot()
  }

  private async drainInboundChain(timeoutMs: number): Promise<void> {
    const chain = this.inboundChain
    let timer: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<void>((resolve) => {
      timer = this.setTimer(resolve, timeoutMs)
    })
    try {
      await Promise.race([chain, deadline])
    } finally {
      if (timer) this.clearTimer(timer)
    }
  }

  /** Graceful worker shutdown: close the socket, keep creds + status. */
  async stop(): Promise<void> {
    this.stopping = true
    this.started = false
    this.qr.clear()
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer)
      this.reconnectTimer = null
    }
    await this.stopSocketKeepCreds()
    // Let in-flight inbound handling persist its events before the
    // runtime flushes and stops the event sink.
    await this.drainInboundChain(10_000)
    this.messageCache.clear()
    this.clearPrompts()
  }

  private requireConnected(): WASocket {
    if (!this.sock || this.status !== 'connected') {
      throw new WorkerError(
        'not_connected',
        `WhatsApp session is ${this.status}; connect the number first`
      )
    }
    return this.sock
  }

  private quoteContext(
    contextKey: ProviderMessageKey | undefined,
    contextMessageId: string | undefined,
    chatJid: string
  ): Record<string, unknown> | null {
    if (contextKey) {
      const key = normalizeProviderMessageKey(contextKey) ?? contextKey
      if (!key.id || !key.remoteJid) return null
      const chat = normalizeJid(chatJid) || chatJid
      const keyRemote = normalizeJid(key.remoteJid) || key.remoteJid
      const usesLid =
        keyRemote.endsWith('@lid') ||
        Boolean(key.participant?.endsWith('@lid')) ||
        chat.endsWith('@lid')
      let participant: string | undefined
      if (key.fromMe) {
        participant = usesLid
          ? (this.meLid ?? this.meJid ?? undefined)
          : (this.meJid ?? this.meLid ?? undefined)
      } else {
        participant = key.participant ?? key.remoteJid
      }
      const info: Record<string, unknown> = { stanzaId: key.id }
      if (participant) {
        info.participant = normalizeJid(participant) || participant
      }
      if (keyRemote && keyRemote !== chat) info.remoteJid = keyRemote
      return info
    }
    if (contextMessageId) {
      const chat = normalizeJid(chatJid) || chatJid
      return { stanzaId: contextMessageId, participant: chat }
    }
    return null
  }

  private attachContext<T extends Record<string, unknown>>(
    content: T,
    contextInfo: Record<string, unknown> | null
  ): T & { contextInfo?: Record<string, unknown> } {
    if (!contextInfo) return content
    return { ...content, contextInfo }
  }

  private resultFromSent(
    sent: WAMessage | undefined,
    jid: string
  ): WorkerSendResult {
    if (!sent?.key?.id) {
      throw new WorkerError('send_failed', 'WhatsApp returned no message key')
    }
    const key: NonNullable<WorkerSendResult['key']> = {
      remoteJid: sent.key.remoteJid ?? jid,
      id: sent.key.id,
      fromMe: Boolean(sent.key.fromMe),
    }
    if (sent.key.participant) key.participant = sent.key.participant
    const ts = Number(sent.messageTimestamp)
    return {
      providerMessageId: sent.key.id,
      key,
      timestamp:
        Number.isFinite(ts) && ts > 0 ? ts : Math.floor(this.now() / 1000),
    }
  }

  private async sendContent(
    jid: string,
    content: AnyMessageContent,
    kind: 'send' | 'media' = 'send'
  ): Promise<WorkerSendResult> {
    const sock = this.requireConnected()
    let sent: WAMessage | undefined
    try {
      sent = await sock.sendMessage(jid, content)
    } catch (err) {
      throw sendFailureError(err, 'Failed to send message', kind)
    }
    this.cacheMessage(sent)
    return this.resultFromSent(sent, jid)
  }

  async sendText(input: {
    to: string
    text: string
    contextMessageId?: string
    contextKey?: ProviderMessageKey
  }): Promise<WorkerSendResult> {
    this.requireConnected()
    if (!input.text) {
      throw new WorkerError('bad_request', 'Message text is required')
    }
    const jid = resolveRecipientJid(input.to)
    const contextInfo = this.quoteContext(
      input.contextKey,
      input.contextMessageId,
      jid
    )
    return this.sendContent(
      jid,
      this.attachContext({ text: input.text }, contextInfo) as AnyMessageContent,
      'send'
    )
  }

  async sendReaction(input: {
    to: string
    targetMessageId: string
    emoji: string
    targetKey?: ProviderMessageKey
  }): Promise<WorkerSendResult> {
    this.requireConnected()
    const jid = resolveRecipientJid(input.to)
    if (!input.targetMessageId) {
      throw new WorkerError('bad_request', 'Target message id is required')
    }
    const providedKey = input.targetKey
      ? (normalizeProviderMessageKey(input.targetKey) ?? input.targetKey)
      : null
    let storedKey: ProviderMessageKey | null = null
    if (!providedKey && this.lookupMessageKey) {
      storedKey = await this.lookupMessageKey(
        this.accountId,
        input.targetMessageId
      )
    }
    let key: WAMessageKey
    if (providedKey) {
      key = {
        remoteJid: providedKey.remoteJid,
        id: providedKey.id,
        fromMe: providedKey.fromMe,
        ...(providedKey.participant
          ? { participant: providedKey.participant }
          : {}),
      }
    } else if (storedKey) {
      key = {
        remoteJid: storedKey.remoteJid,
        id: storedKey.id,
        fromMe: storedKey.fromMe,
        participant: storedKey.participant,
      }
    } else {
      key = { remoteJid: jid, id: input.targetMessageId, fromMe: false }
    }
    const sock = this.requireConnected()
    let sent: WAMessage | undefined
    try {
      sent = await sock.sendMessage(jid, {
        react: { text: input.emoji, key },
      })
    } catch (err) {
      throw sendFailureError(err, 'Failed to send reaction', 'send')
    }
    if (!sent?.key?.id) {
      return {
        providerMessageId: '',
        timestamp: Math.floor(this.now() / 1000),
      }
    }
    this.cacheMessage(sent)
    return this.resultFromSent(sent, jid)
  }

  async sendTyping(input: { to: string; messageId?: string }): Promise<void> {
    const sock = this.requireConnected()
    const jid = resolveRecipientJid(input.to)
    if (input.messageId) {
      let key: WAMessageKey | null = null
      const stored = this.lookupMessageKey
        ? await this.lookupMessageKey(this.accountId, input.messageId)
        : null
      if (stored) {
        key = {
          remoteJid: stored.remoteJid,
          id: stored.id,
          fromMe: stored.fromMe,
          ...(stored.participant ? { participant: stored.participant } : {}),
        }
      } else {
        key = { remoteJid: jid, id: input.messageId, fromMe: false }
      }
      try {
        await sock.readMessages([key])
      } catch (err) {
        this.logger.debug('read receipt failed', {
          accountId: this.accountId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    try {
      await sock.sendPresenceUpdate('composing', jid)
    } catch (err) {
      this.logger.debug('presence update failed', {
        accountId: this.accountId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async resolveOutboundMedia(input: {
    link: string
    kind: OutboundMediaKind
  }): Promise<OutboundMediaResult> {
    if (!this.loadOutboundMedia) {
      throw new WorkerError(
        'internal',
        'Outbound media loader is not configured'
      )
    }
    return this.loadOutboundMedia({
      accountId: this.accountId,
      link: input.link,
      kind: input.kind,
    })
  }

  private async sendMediaContent(
    jid: string,
    media: OutboundMediaResult,
    kind: OutboundMediaKind,
    options: {
      caption?: string
      filename?: string
      contextInfo?: Record<string, unknown> | null
      voiceNote?: boolean
    } = {}
  ): Promise<WorkerSendResult> {
    const content: Record<string, unknown> = {}
    if (kind === 'document') {
      content.document = media.buffer
      content.mimetype = media.mimetype || 'application/octet-stream'
      const fileName = options.filename ?? media.fileName
      if (fileName) content.fileName = fileName
      if (options.caption) content.caption = options.caption
    } else if (kind === 'audio') {
      content.audio = media.buffer
      if (media.mimetype) content.mimetype = media.mimetype
      const ptt =
        options.voiceNote ??
        /^audio\/(ogg|opus)/i.test(media.mimetype ?? '')
      if (ptt) content.ptt = true
    } else {
      content[kind] = media.buffer
      if (media.mimetype) content.mimetype = media.mimetype
      if (options.caption) content.caption = options.caption
    }
    if (options.contextInfo) content.contextInfo = options.contextInfo
    return this.sendContent(
      jid,
      content as unknown as AnyMessageContent,
      'media'
    )
  }

  async sendMedia(input: {
    to: string
    kind: OutboundMediaKind
    link: string
    caption?: string
    filename?: string
    contextMessageId?: string
    contextKey?: ProviderMessageKey
  }): Promise<WorkerSendResult> {
    this.requireConnected()
    const jid = resolveRecipientJid(input.to)
    const contextInfo = this.quoteContext(
      input.contextKey,
      input.contextMessageId,
      jid
    )
    const media = await this.resolveOutboundMedia({
      link: input.link,
      kind: input.kind,
    })
    return this.sendMediaContent(jid, media, input.kind, {
      caption: input.caption,
      filename: input.filename,
      contextInfo,
    })
  }

  private canFallbackInteractive(err: unknown): boolean {
    if (err instanceof WorkerError) {
      if (err.code === 'not_connected') return false
      if (err.message === 'WhatsApp returned no message key') return false
    }
    return true
  }

  private async sendInteractivePayload(
    jid: string,
    payload: InteractiveMessagePayload,
    contextInfo: Record<string, unknown> | null
  ): Promise<WorkerSendResult> {
    const native = buildBaileysInteractiveContent(payload)
    const nativeContent = this.attachContext(
      native as unknown as Record<string, unknown>,
      contextInfo
    ) as unknown as AnyMessageContent
    let result: WorkerSendResult
    try {
      result = await this.sendContent(jid, nativeContent, 'send')
    } catch (err) {
      if (!this.canFallbackInteractive(err)) throw err
      this.logger.warn(
        'native interactive send failed; falling back to numbered text',
        {
          accountId: this.accountId,
          kind: payload.kind,
          failureCode: err instanceof WorkerError ? err.failure?.code ?? null : null,
          error: err instanceof Error ? err.message : String(err),
        }
      )
      const fallback = buildNumberedInteractiveFallback(payload)
      const fallbackContent = this.attachContext(
        { text: fallback.text },
        contextInfo
      ) as AnyMessageContent
      result = await this.sendContent(jid, fallbackContent, 'send')
    }
    this.rememberPrompt(payload, jid, result.key?.id)
    return result
  }

  async sendInteractive(input: {
    to: string
    payload: InteractiveMessagePayload
    contextMessageId?: string
    contextKey?: ProviderMessageKey
  }): Promise<WorkerSendResult> {
    this.requireConnected()
    const jid = resolveRecipientJid(input.to)
    const contextInfo = this.quoteContext(
      input.contextKey,
      input.contextMessageId,
      jid
    )
    return this.sendInteractivePayload(jid, input.payload, contextInfo)
  }

  async sendTemplate(input: {
    to: string
    templateName: string
    language?: string
    template: MessageTemplate | null
    params?: string[]
    messageParams?: RenderTemplateInput['messageParams']
    contextMessageId?: string
    contextKey?: ProviderMessageKey
  }): Promise<WorkerSendResult> {
    this.requireConnected()
    const jid = resolveRecipientJid(input.to)
    let template = input.template
    if (!template && this.loadTemplate) {
      template = await this.loadTemplate({
        accountId: this.accountId,
        name: input.templateName,
        language: input.language,
      })
    }
    if (!template) {
      throw new WorkerError(
        'bad_request',
        `Template "${input.templateName}" is not available locally`
      )
    }
    let rendered: ReturnType<typeof renderTemplate>
    try {
      rendered = renderTemplate({
        template,
        params: input.params,
        messageParams: input.messageParams,
      })
    } catch (err) {
      if (err instanceof TemplateRenderError) {
        throw new WorkerError('bad_request', err.message, 400, {
          reason: err.key,
          reasonValues: err.values,
        })
      }
      throw new WorkerError(
        'bad_request',
        err instanceof Error ? err.message : 'Template rendering failed'
      )
    }
    const header = rendered.header
    const headerText = header?.type === 'text' ? header.text : null
    const contentText = (rendered.body.trim() ? rendered.body : rendered.text) || null
    const templateContent: TemplateSendContent = {
      contentText,
      headerText,
      mediaUrl: header && header.type !== 'text' ? header.link : null,
      interactivePayload:
        rendered.quickReplies.length && contentText?.trim()
          ? {
              kind: 'buttons',
              body: rendered.body.trim() || rendered.text.trim(),
              ...(headerText ? { header: headerText } : {}),
              ...(rendered.footer ? { footer: rendered.footer } : {}),
              buttons: rendered.quickReplies,
            }
          : null,
    }
    let contextInfo = this.quoteContext(
      input.contextKey,
      input.contextMessageId,
      jid
    )
    const results: WorkerSendResult[] = []
    for (const part of rendered.parts) {
      let result: WorkerSendResult
      try {
        if (part.type === 'media') {
          const media = await this.resolveOutboundMedia({
            link: part.link,
            kind: part.kind,
          })
          result = await this.sendMediaContent(jid, media, part.kind, {
            caption: part.caption,
            filename: part.filename,
            contextInfo,
          })
        } else if (part.type === 'text') {
          result = await this.sendContent(
            jid,
            this.attachContext(
              { text: part.text },
              contextInfo
            ) as AnyMessageContent,
            'send'
          )
        } else {
          const payload: InteractiveMessagePayload = {
            kind: 'buttons',
            body: part.bodyText,
            ...(part.headerText ? { header: part.headerText } : {}),
            ...(part.footerText ? { footer: part.footerText } : {}),
            buttons: part.buttons,
          }
          result = await this.sendInteractivePayload(jid, payload, contextInfo)
        }
      } catch (err) {
        if (results.length === 0) throw err
        // Earlier parts already landed on WhatsApp. Mark this as a
        // partial, non-retryable failure so callers/queues do not retry
        // the whole template and duplicate the sent part(s).
        const cause = err instanceof WorkerError ? err : null
        const detail = err instanceof Error ? err.message : String(err)
        throw new WorkerError(
          'send_failed',
          `Template "${input.templateName}" partially sent: ${detail}`,
          502,
          {
            failure: cause?.failure ?? null,
            action: 'none',
            retryable: false,
          }
        )
      }
      if (
        rendered.numbered &&
        rendered.quickReplies.length > 0 &&
        part.type !== 'buttons'
      ) {
        this.rememberPrompt(
          {
            kind: 'buttons',
            body: rendered.body,
            buttons: rendered.quickReplies,
          },
          jid,
          result.key?.id
        )
      }
      contextInfo = null
      results.push(result)
    }
    if (results.length === 0) {
      throw new WorkerError('bad_request', 'Template rendered no message parts')
    }
    const firstResult = results[0]
    if (results.length === 1) return { ...firstResult, content: templateContent }
    const parts = results.map((result) => ({
      providerMessageId: result.providerMessageId,
      ...(result.key ? { key: result.key } : {}),
      ...(typeof result.timestamp === 'number'
        ? { timestamp: result.timestamp }
        : {}),
    }))
    return { ...firstResult, parts, content: templateContent }
  }
}

/** Look up a Baileys message key by its provider message id. */
export function parseStoredMessageKey(value: unknown): ProviderMessageKey | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (
    typeof record.remoteJid !== 'string' ||
    typeof record.id !== 'string' ||
    typeof record.fromMe !== 'boolean'
  ) {
    return null
  }
  const key: ProviderMessageKey = {
    remoteJid: record.remoteJid,
    id: record.id,
    fromMe: record.fromMe,
  }
  if (typeof record.participant === 'string') key.participant = record.participant
  return key
}
