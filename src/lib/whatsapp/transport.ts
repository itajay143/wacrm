/**
 * Provider-neutral outbound WhatsApp transport.
 *
 * Every shared send path — the inbox composer, API v1, reactions,
 * broadcasts, automations, flows and AI auto-reply — goes through a
 * `WhatsAppTransport` resolved from the account's WhatsApp config.
 * WhatsApp Web (Baileys) is the only transport since the Cloud API was
 * removed: the adapter talks to the worker over its authenticated
 * internal RPC.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { MessageTemplate } from '@/types'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { createBaileysTransport, resolveBaileysRecipient } from './transport-baileys'
import { normalizeProvider } from './provider'
import type { ProviderMessageKey, WhatsAppProvider } from './events'
import type { ProviderSendPartResult } from './send-result'
import type { InteractiveButton, InteractiveListSection } from './interactive'
import type { SendTimeParams } from './send-time-params'

export type { ProviderMessageKey, WhatsAppProvider } from './events'
export { normalizeProvider } from './provider'
export type { ProviderSendPartResult } from './send-result'

export type TransportMediaKind = 'image' | 'video' | 'document' | 'audio'

export interface ProviderSendResult extends ProviderSendPartResult {
  /**
   * Every rendered part's result, in send order, when a template send
   * produced more than one WhatsApp message. Top-level providerMessageId
   * and key keep the first part for single-part compatibility.
   */
  parts?: ProviderSendPartResult[]
}

export interface SendTextInput {
  to: string
  text: string
  /** Provider id of the message being replied to. */
  contextMessageId?: string
  /** Baileys key of the message being replied to (quote preview). */
  contextKey?: ProviderMessageKey
}

export interface SendMediaInput {
  to: string
  accountId: string
  kind: TransportMediaKind
  link: string
  caption?: string
  filename?: string
  contextMessageId?: string
  contextKey?: ProviderMessageKey
}

export interface SendTemplateInput {
  to: string
  accountId: string
  templateName: string
  language?: string
  template?: MessageTemplate
  messageParams?: SendTimeParams
  params?: string[]
  contextMessageId?: string
  contextKey?: ProviderMessageKey
}

export interface SendInteractiveButtonsInput {
  to: string
  bodyText: string
  headerText?: string
  footerText?: string
  buttons: InteractiveButton[]
  contextMessageId?: string
  contextKey?: ProviderMessageKey
}

export interface SendInteractiveListInput {
  to: string
  bodyText: string
  buttonLabel: string
  headerText?: string
  footerText?: string
  sections: InteractiveListSection[]
  contextMessageId?: string
  contextKey?: ProviderMessageKey
}

export interface SendReactionInput {
  to: string
  /** Provider id of the message being reacted to. */
  targetMessageId: string
  /** Single emoji, or '' to remove the reaction. */
  emoji: string
  /** Baileys key of the target message (remoteJid/id/fromMe). */
  targetKey?: ProviderMessageKey
}

export interface SendTypingInput {
  /** Provider id of the inbound message we're about to answer. */
  messageId: string
}

export interface WhatsAppTransport {
  readonly provider: WhatsAppProvider
  sendText(input: SendTextInput): Promise<ProviderSendResult>
  sendMedia(input: SendMediaInput): Promise<ProviderSendResult>
  sendTemplate(input: SendTemplateInput): Promise<ProviderSendResult>
  sendInteractiveButtons(input: SendInteractiveButtonsInput): Promise<ProviderSendResult>
  sendInteractiveList(input: SendInteractiveListInput): Promise<ProviderSendResult>
  sendReaction(input: SendReactionInput): Promise<ProviderSendResult>
  sendTyping(input: SendTypingInput): Promise<void>
}

/** Thrown when an account has no usable provider configuration. */
export class WhatsAppNotConfiguredError extends Error {
  constructor(
    message = 'WhatsApp not configured. Please set up your WhatsApp integration first.'
  ) {
    super(message)
    this.name = 'WhatsAppNotConfiguredError'
  }
}

/** The subset of a `whatsapp_config` row the transport needs. */
export interface WhatsAppConfigLike {
  provider?: string | null
}

export interface GetTransportOptions {
  /** The account's `whatsapp_config` row, if the caller already loaded
   *  it (avoids a second query). */
  config?: WhatsAppConfigLike | null
  /** Service-role client used to load the config when no config is supplied. */
  db?: SupabaseClient
}

async function loadWhatsAppConfig(
  accountId: string,
  db?: SupabaseClient
): Promise<WhatsAppConfigLike> {
  const client = db ?? supabaseAdmin()
  const { data, error } = await client
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single()
  if (error || !data) {
    throw new WhatsAppNotConfiguredError()
  }
  return data as WhatsAppConfigLike
}

/**
 * Resolve the account's outbound transport.
 *
 * Provider comes from `whatsapp_config.provider` (default `baileys`).
 * Callers that already hold the config row can pass it in; otherwise
 * the row is loaded from `whatsapp_config`.
 */
export async function getTransport(
  accountId: string,
  options: GetTransportOptions = {}
): Promise<WhatsAppTransport> {
  const config = options.config ?? (await loadWhatsAppConfig(accountId, options.db))
  const provider = normalizeProvider(config?.provider)

  if (provider !== 'baileys') {
    // A row still marked `cloud_api` is an unmigrated account: Cloud API
    // was removed, so fail closed with an actionable message instead of
    // silently routing through WhatsApp Web.
    throw new WhatsAppNotConfiguredError(
      'WhatsApp Cloud API is no longer supported. Connect your WhatsApp number via WhatsApp Web in Settings → WhatsApp.'
    )
  }

  return createBaileysTransport({
    accountId,
    resolveRecipient: (to) =>
      resolveBaileysRecipient(options.db ?? supabaseAdmin(), accountId, to),
  })
}
