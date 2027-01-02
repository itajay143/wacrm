/**
 * Outbound WhatsApp transport.
 *
 * Every shared send path — the inbox composer, API v1, reactions,
 * broadcasts, automations, flows and AI auto-reply — goes through a
 * `WhatsAppTransport` resolved from the account's WhatsApp config.
 * WhatsApp Web (Baileys) is the only transport: the adapter talks to the
 * worker over its authenticated internal RPC.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { MessageTemplate } from '@/types'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { createBaileysTransport, resolveBaileysRecipient } from './transport-baileys'
import type { ProviderMessageKey } from './events'
import type { ProviderSendPartResult } from './send-result'
import type { InteractiveButton, InteractiveListSection } from './interactive'
import type { SendTimeParams } from './send-time-params'

export type { ProviderMessageKey } from './events'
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
export type WhatsAppConfigLike = Record<string, unknown>

export interface GetTransportOptions {
  /** The account's `whatsapp_config` row, if the caller already loaded
   *  it (avoids a second query). */
  config?: WhatsAppConfigLike | null
  /** Service-role client used to load the config when no config is supplied. */
  db?: SupabaseClient
}

async function assertWhatsAppConfigured(
  accountId: string,
  db?: SupabaseClient
): Promise<void> {
  const client = db ?? supabaseAdmin()
  const { data, error } = await client
    .from('whatsapp_config')
    .select('account_id')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error || !data) {
    throw new WhatsAppNotConfiguredError()
  }
}

/**
 * Resolve the account's outbound transport.
 *
 * Callers that already hold the config row can pass it in; otherwise
 * the row is loaded from `whatsapp_config` to confirm the account is
 * configured.
 */
export async function getTransport(
  accountId: string,
  options: GetTransportOptions = {}
): Promise<WhatsAppTransport> {
  if (!options.config) {
    await assertWhatsAppConfigured(accountId, options.db)
  }

  return createBaileysTransport({
    accountId,
    resolveRecipient: (to) =>
      resolveBaileysRecipient(options.db ?? supabaseAdmin(), accountId, to),
  })
}
