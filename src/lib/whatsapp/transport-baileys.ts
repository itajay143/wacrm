/**
 * WhatsApp Web (Baileys) adapter for `WhatsAppTransport`.
 *
 * Single sends are executed synchronously through the worker's
 * authenticated internal RPC (`POST /internal/send`), which calls
 * `sock.sendMessage` and returns the Baileys message key. The key is
 * persisted on the message row (`whatsapp_message_key`, migration 080)
 * by the shared send paths so later replies/reactions can address it.
 *
 * Phase 2 scope: text, reactions and typing. Media, templates and
 * interactive messages throw a typed `BaileysUnsupportedError` until
 * their phases land — never a silent fallback to the Meta Cloud API.
 */

import type { ProviderMessageKey } from './events'
import type {
  ProviderSendResult,
  SendReactionInput,
  SendTextInput,
  SendTypingInput,
  WhatsAppTransport,
} from './transport'
import { WorkerClientError, workerSend } from './worker-client'
import type { WorkerSendRequest } from './worker-protocol'

export class BaileysTransportError extends Error {
  readonly code: string
  readonly httpStatus: number

  constructor(code: string, message: string, httpStatus = 502) {
    super(message)
    this.name = 'BaileysTransportError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

export class BaileysUnsupportedError extends BaileysTransportError {
  constructor(feature: string) {
    super(
      'baileys_unsupported',
      `${feature} over WhatsApp Web is not available yet in this build — use the Cloud API provider or wait for the next phase`,
      501
    )
    this.name = 'BaileysUnsupportedError'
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
    throw new BaileysTransportError(err.code, err.message, status)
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
}

export function createBaileysTransport(
  options: BaileysTransportOptions
): WhatsAppTransport {
  const { accountId } = options
  const send = options.send ?? workerSend

  async function execute(request: WorkerSendRequest): Promise<ProviderSendResult> {
    try {
      const result = await send(request)
      const mapped: ProviderSendResult = {
        providerMessageId: result.providerMessageId,
      }
      if (result.key) {
        const key: ProviderMessageKey = {
          remoteJid: result.key.remoteJid,
          id: result.key.id,
          fromMe: result.key.fromMe,
        }
        if (result.key.participant) key.participant = result.key.participant
        mapped.key = key
      }
      if (typeof result.timestamp === 'number') mapped.timestamp = result.timestamp
      return mapped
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
      return execute(request)
    },

    async sendMedia(): Promise<ProviderSendResult> {
      throw new BaileysUnsupportedError('Media messages')
    },

    async sendTemplate(): Promise<ProviderSendResult> {
      throw new BaileysUnsupportedError('Template messages')
    },

    async sendInteractiveButtons(): Promise<ProviderSendResult> {
      throw new BaileysUnsupportedError('Interactive buttons')
    },

    async sendInteractiveList(): Promise<ProviderSendResult> {
      throw new BaileysUnsupportedError('Interactive lists')
    },

    async sendReaction(input: SendReactionInput) {
      return execute({
        accountId,
        kind: 'reaction',
        to: input.to,
        targetMessageId: input.targetMessageId,
        emoji: input.emoji,
      })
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
