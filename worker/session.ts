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
 * - Messages flow to the event sink (normalized, text only in Phase 2).
 */

import makeWASocket, {
  Browsers,
  DisconnectReason,
  type BaileysEventMap,
  type ConnectionState,
  type LoginFailure,
  type UserFacingSocketConfig,
  type WAMessageKey,
  type WASocket,
} from 'baileys'

import type {
  NormalizedInboundEvent,
  ProviderMessageKey,
} from '../src/lib/whatsapp/events'
import type {
  SessionStatus,
  WorkerSessionSnapshot,
  WorkerSendResult,
} from '../src/lib/whatsapp/worker-protocol'
import type { OpenedAuthState, WorkerAuthStore } from './auth-store'
import { WorkerError } from './errors'
import { normalizeMessagesUpsert } from './event-normalizer'
import { createBaileysLogger, type WorkerLogger } from './logger'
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
  publishEvents(events: NormalizedInboundEvent[]): void
  persistSession(patch: SessionPersistPatch): Promise<void>
  lookupMessageKey?(
    accountId: string,
    providerMessageId: string
  ): Promise<ProviderMessageKey | null>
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

const PN_SUFFIX = '@s.whatsapp.net'
const LID_SUFFIX = '@lid'

export function resolveRecipientJid(to: string): string {
  const trimmed = (to ?? '').trim()
  if (!trimmed) {
    throw new WorkerError('bad_request', 'Recipient is required')
  }
  if (trimmed.includes('@')) {
    const at = trimmed.indexOf('@')
    const user = trimmed.slice(0, at).split(':')[0]
    const server = trimmed.slice(at + 1)
    if (!user || !server) {
      throw new WorkerError('bad_request', 'Recipient JID is malformed')
    }
    if (server === 's.whatsapp.net' || server === 'lid') {
      return `${user}@${server}`
    }
    throw new WorkerError('bad_request', 'Unsupported recipient JID server')
  }
  const digits = trimmed.replace(/[^\d]/g, '')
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

export class BaileysSession {
  readonly accountId: string
  private readonly configOwnerUserId: string
  private readonly workerId: string
  private readonly authStore: WorkerAuthStore
  private readonly logger: WorkerLogger
  private readonly publishEvents: (events: NormalizedInboundEvent[]) => void
  private readonly persist: (patch: SessionPersistPatch) => Promise<void>
  private readonly lookupMessageKey?: BaileysSessionDeps['lookupMessageKey']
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

  constructor(deps: BaileysSessionDeps) {
    this.accountId = deps.accountId
    this.configOwnerUserId = deps.configOwnerUserId
    this.workerId = deps.workerId
    this.authStore = deps.authStore
    this.logger = deps.logger
    this.publishEvents = deps.publishEvents
    this.persist = deps.persistSession
    this.lookupMessageKey = deps.lookupMessageKey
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
      provider: 'baileys',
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
        getMessage: async () => undefined,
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

    try {
      await this.sock.connect()
    } catch (err) {
      // The connection.update 'close' handler owns reconnect/terminal
      // decisions; connect() rejecting is expected when the connection
      // closes before opening.
      this.logger.debug('socket connect promise rejected', {
        accountId: this.accountId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private attachListeners(sock: WASocket): void {
    const ev = sock.ev
    ev.on('connection.update', (update: Partial<ConnectionState>) => {
      void this.handleConnectionUpdate(update).catch((err) => {
        this.logger.error('connection.update handler failed', {
          accountId: this.accountId,
          error: err,
        })
      })
    })
    ev.on('creds.update', () => {
      void this.saveCreds()
    })
    ev.on('messages.upsert', (upsert: BaileysEventMap['messages.upsert']) => {
      this.handleMessagesUpsert(upsert)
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

  private handleMessagesUpsert(upsert: BaileysEventMap['messages.upsert']): void {
    try {
      const events = normalizeMessagesUpsert(upsert, {
        accountId: this.accountId,
        configOwnerUserId: this.configOwnerUserId,
        nowMs: this.now,
      })
      if (events.length > 0) {
        this.logger.info('inbound messages normalized', {
          accountId: this.accountId,
          count: events.length,
        })
        this.publishEvents(events)
      }
    } catch (err) {
      this.logger.error('messages.upsert normalization failed', {
        accountId: this.accountId,
        error: err,
      })
    }
  }

  private setStatus(status: SessionStatus): void {
    this.status = status
    this.updatedAt = new Date(this.now()).toISOString()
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
    await this.openSocketAndConnect()
    return this.snapshot()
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

  async sendText(input: {
    to: string
    text: string
    contextMessageId?: string
  }): Promise<WorkerSendResult> {
    const sock = this.requireConnected()
    if (!input.text) {
      throw new WorkerError('bad_request', 'Message text is required')
    }
    const jid = resolveRecipientJid(input.to)
    let sent
    try {
      sent = await sock.sendMessage(jid, { text: input.text })
    } catch (err) {
      throw new WorkerError(
        'send_failed',
        err instanceof Error ? err.message : 'Failed to send message'
      )
    }
    if (!sent?.key?.id) {
      throw new WorkerError('send_failed', 'WhatsApp returned no message key')
    }
    const key: WorkerSendResult['key'] = {
      remoteJid: sent.key.remoteJid ?? jid,
      id: sent.key.id,
      fromMe: Boolean(sent.key.fromMe),
    }
    if (sent.key.participant) key.participant = sent.key.participant
    const ts = Number(sent.messageTimestamp)
    return {
      providerMessageId: sent.key.id,
      key,
      timestamp: Number.isFinite(ts) && ts > 0 ? ts : Math.floor(this.now() / 1000),
    }
  }

  async sendReaction(input: {
    to: string
    targetMessageId: string
    emoji: string
  }): Promise<WorkerSendResult> {
    const sock = this.requireConnected()
    const jid = resolveRecipientJid(input.to)
    if (!input.targetMessageId) {
      throw new WorkerError('bad_request', 'Target message id is required')
    }
    let targetKey: ProviderMessageKey | null = null
    if (this.lookupMessageKey) {
      targetKey = await this.lookupMessageKey(this.accountId, input.targetMessageId)
    }
    const key: WAMessageKey = targetKey
      ? {
          remoteJid: targetKey.remoteJid,
          id: targetKey.id,
          fromMe: targetKey.fromMe,
          participant: targetKey.participant,
        }
      : { remoteJid: jid, id: input.targetMessageId, fromMe: false }
    let sent
    try {
      sent = await sock.sendMessage(jid, {
        react: { text: input.emoji, key },
      })
    } catch (err) {
      throw new WorkerError(
        'send_failed',
        err instanceof Error ? err.message : 'Failed to send reaction'
      )
    }
    const id = sent?.key?.id ?? ''
    return {
      providerMessageId: id,
      key: sent?.key?.id
        ? {
            remoteJid: sent.key.remoteJid ?? jid,
            id: sent.key.id,
            fromMe: Boolean(sent.key.fromMe),
          }
        : undefined,
      timestamp: Math.floor(this.now() / 1000),
    }
  }

  async sendTyping(input: { to: string }): Promise<void> {
    const sock = this.requireConnected()
    const jid = resolveRecipientJid(input.to)
    try {
      await sock.sendPresenceUpdate('composing', jid)
    } catch (err) {
      this.logger.debug('presence update failed', {
        accountId: this.accountId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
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

export { LID_SUFFIX, PN_SUFFIX }
