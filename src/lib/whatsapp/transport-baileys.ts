/**
 * WhatsApp Web (Baileys) adapter for `WhatsAppTransport`.
 *
 * Sends are executed synchronously through the worker's authenticated
 * internal RPC (`POST /internal/send`), which resolves the recipient
 * JID/LID, renders templates/interactive content and calls
 * `sock.sendMessage`, returning the Baileys message key. The key is
 * persisted on the message row (`whatsapp_message_key`, migration 080)
 * by the shared send paths so later replies/reactions can address it.
 * Multi-part template sends also return every part's result in `parts`,
 * persisted in `messages.whatsapp_message_parts` (migration 089).
 *
 * Covers text (quoted contextKey), media (stored bytes / guarded URL
 * fetch in the worker), templates (local `renderTemplate` parts),
 * interactive buttons/lists (native payloads with numbered fallback),
 * reactions (targetKey) and typing presence. Worker failures arrive as
 * `BaileysTransportError` with the mapped `{ code, title, details }`
 * failure (`baileys-errors.ts`), action and retryability attached.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { ProviderMessageKey } from './events'
import type { InteractiveMessagePayload } from './interactive'
import type {
  ProviderSendPartResult,
  ProviderSendResult,
  SendInteractiveButtonsInput,
  SendInteractiveListInput,
  SendMediaInput,
  SendReactionInput,
  SendTemplateInput,
  SendTextInput,
  SendTypingInput,
  WhatsAppTransport,
} from './transport'
import { WorkerClientError, workerSend } from './worker-client'
import { isBusinessScopedUserId, resolveBaileysSendTarget } from './wa-identity'
import {
  getContactRow,
  lookupContactIdByIdentity,
} from '@/lib/contacts/identity'
import type {
  WorkerFailure,
  WorkerSendRequest,
  WorkerSendResult,
} from './worker-protocol'

export interface BaileysTransportErrorOptions {
  failure?: WorkerFailure | null
  action?: string | null
  retryable?: boolean | null
  reason?: string | null
  reasonValues?: Record<string, string | number> | null
}

export class BaileysTransportError extends Error {
  readonly code: string
  readonly httpStatus: number
  readonly failure: WorkerFailure | null
  readonly action: string | null
  readonly retryable: boolean | null
  readonly reason: string | null
  readonly reasonValues: Record<string, string | number> | null

  constructor(
    code: string,
    message: string,
    httpStatus = 502,
    options: BaileysTransportErrorOptions = {}
  ) {
    super(message)
    this.name = 'BaileysTransportError'
    this.code = code
    this.httpStatus = httpStatus
    this.failure = options.failure ?? null
    this.action = options.action ?? null
    this.retryable = options.retryable ?? null
    this.reason = options.reason ?? null
    this.reasonValues = options.reasonValues ?? null
  }

  /** Provider failure code (`messages.error_code` / broadcast error shape). */
  get errorCode(): number | null {
    return this.failure?.code ?? null
  }

  get errorTitle(): string | null {
    return this.failure?.title ?? null
  }

  get errorDetails(): string | null {
    return this.failure?.details ?? null
  }
}

function mapWorkerError(err: unknown): never {
  if (err instanceof BaileysTransportError) throw err
  if (err instanceof WorkerClientError) {
    let status = 502
    if (err.code === 'worker_unavailable' || err.code === 'not_connected') status = 503
    else if (err.code === 'bad_request' || err.code === 'not_configured') status = 400
    else if (err.code === 'locked') status = 409
    else if (err.code === 'unsupported') status = 501
    const code = err.code === 'unsupported' ? 'baileys_unsupported' : err.code
    throw new BaileysTransportError(code, err.message, status, {
      failure: err.failure,
      action: err.action,
      retryable: err.retryable,
      reason: err.reason,
      reasonValues: err.reasonValues,
    })
  }
  throw new BaileysTransportError(
    'baileys_error',
    err instanceof Error ? err.message : 'WhatsApp Web send failed',
    502
  )
}

export interface BaileysTransportOptions {
  accountId: string
  /** Test seam: replaces the worker RPC call. */
  send?: typeof workerSend
  /**
   * Map a Meta BSUID to a WhatsApp Web JID for this account. Meta
   * withholds phone numbers for username-only contacts, so a migrated
   * contact can carry a BSUID alongside its Baileys LID/PN JID; the
   * worker only understands phone numbers and JIDs.
   */
  resolveRecipient?: (to: string) => Promise<string | null>
}

/**
 * Resolve a send recipient for the Baileys worker.
 *
 * Phone numbers and JIDs pass through unchanged. A BSUID is looked up
 * on the account's contacts row and mapped to its stored WhatsApp Web
 * JID; a BSUID-only contact has no WhatsApp Web address until it is re-keyed.
 */
export async function resolveBaileysRecipient(
  db: SupabaseClient,
  accountId: string,
  to: string
): Promise<string | null> {
  if (!isBusinessScopedUserId(to)) return to
  const bsuid = to.trim()
  const { data, error } = await db
    .from('contacts')
    .select('phone, wa_user_id, wa_jid, wa_lid')
    .eq('account_id', accountId)
    .eq('wa_user_id', bsuid)
    .limit(1)
    .maybeSingle()
  if (!error && data) {
    return resolveBaileysSendTarget(data)?.jid ?? null
  }
  // A merged duplicate's BSUID may live only in contact_identities.
  const aliasId = await lookupContactIdByIdentity(db, accountId, {
    kind: 'bsuid',
    value: bsuid,
  })
  if (!aliasId) return null
  const contact = await getContactRow(db, accountId, aliasId)
  return resolveBaileysSendTarget(contact)?.jid ?? null
}

function buttonsPayload(input: SendInteractiveButtonsInput): InteractiveMessagePayload {
  return {
    kind: 'buttons',
    body: input.bodyText,
    ...(input.headerText ? { header: input.headerText } : {}),
    ...(input.footerText ? { footer: input.footerText } : {}),
    buttons: input.buttons,
  }
}

function listPayload(input: SendInteractiveListInput): InteractiveMessagePayload {
  return {
    kind: 'list',
    body: input.bodyText,
    button_label: input.buttonLabel,
    ...(input.headerText ? { header: input.headerText } : {}),
    ...(input.footerText ? { footer: input.footerText } : {}),
    sections: input.sections,
  }
}

export function createBaileysTransport(
  options: BaileysTransportOptions
): WhatsAppTransport {
  const { accountId } = options
  const send = options.send ?? workerSend

  async function resolveRecipient(to: string): Promise<string> {
    if (!isBusinessScopedUserId(to)) return to
    const resolved = options.resolveRecipient ? await options.resolveRecipient(to) : null
    if (!resolved) {
      throw new BaileysTransportError(
        'bad_request',
        'This contact has no WhatsApp Web address yet — ask them to message you first or add their phone number',
        400
      )
    }
    return resolved
  }

  function mapKey(
    key: NonNullable<WorkerSendResult['key']>
  ): ProviderMessageKey {
    const mapped: ProviderMessageKey = {
      remoteJid: key.remoteJid,
      id: key.id,
      fromMe: key.fromMe,
    }
    if (key.participant) mapped.participant = key.participant
    return mapped
  }

  function mapPart(part: WorkerSendResult): ProviderSendPartResult {
    const mapped: ProviderSendPartResult = {
      providerMessageId: part.providerMessageId,
    }
    if (part.key) mapped.key = mapKey(part.key)
    if (typeof part.timestamp === 'number') mapped.timestamp = part.timestamp
    return mapped
  }

  function mapResult(result: WorkerSendResult): ProviderSendResult {
    const mapped: ProviderSendResult = mapPart(result)
    if (Array.isArray(result.parts) && result.parts.length > 0) {
      mapped.parts = result.parts.map(mapPart)
    }
    return mapped
  }

  async function execute(request: WorkerSendRequest): Promise<ProviderSendResult> {
    try {
      const prepared =
        'to' in request
          ? { ...request, to: await resolveRecipient(request.to) }
          : request
      return mapResult(await send(prepared))
    } catch (err) {
      mapWorkerError(err)
    }
  }

  return {
    provider: 'baileys',

    async sendText(input: SendTextInput) {
      const request: WorkerSendRequest = {
        accountId,
        kind: 'text',
        to: input.to,
        text: input.text,
      }
      if (input.contextMessageId) request.contextMessageId = input.contextMessageId
      if (input.contextKey) request.contextKey = input.contextKey
      return execute(request)
    },

    async sendMedia(input: SendMediaInput) {
      const request: WorkerSendRequest = {
        accountId,
        kind: 'media',
        to: input.to,
        mediaKind: input.kind,
        link: input.link,
      }
      if (input.caption) request.caption = input.caption
      if (input.filename) request.filename = input.filename
      if (input.contextMessageId) request.contextMessageId = input.contextMessageId
      if (input.contextKey) request.contextKey = input.contextKey
      return execute(request)
    },

    async sendTemplate(input: SendTemplateInput) {
      const request: WorkerSendRequest = {
        accountId,
        kind: 'template',
        to: input.to,
        templateName: input.templateName,
        template: input.template ?? null,
      }
      if (input.language) request.language = input.language
      if (input.params) request.params = input.params
      if (input.messageParams) request.messageParams = input.messageParams
      if (input.contextMessageId) request.contextMessageId = input.contextMessageId
      if (input.contextKey) request.contextKey = input.contextKey
      return execute(request)
    },

    async sendInteractiveButtons(input: SendInteractiveButtonsInput) {
      const request: WorkerSendRequest = {
        accountId,
        kind: 'interactive',
        to: input.to,
        payload: buttonsPayload(input),
      }
      if (input.contextMessageId) request.contextMessageId = input.contextMessageId
      if (input.contextKey) request.contextKey = input.contextKey
      return execute(request)
    },

    async sendInteractiveList(input: SendInteractiveListInput) {
      const request: WorkerSendRequest = {
        accountId,
        kind: 'interactive',
        to: input.to,
        payload: listPayload(input),
      }
      if (input.contextMessageId) request.contextMessageId = input.contextMessageId
      if (input.contextKey) request.contextKey = input.contextKey
      return execute(request)
    },

    async sendReaction(input: SendReactionInput) {
      const request: WorkerSendRequest = {
        accountId,
        kind: 'reaction',
        to: input.to,
        targetMessageId: input.targetMessageId,
        emoji: input.emoji,
      }
      if (input.targetKey) request.targetKey = input.targetKey
      return execute(request)
    },

    async sendTyping(input: SendTypingInput): Promise<void> {
      try {
        await send({ accountId, kind: 'typing', messageId: input.messageId })
      } catch (err) {
        mapWorkerError(err)
      }
    },
  }
}
