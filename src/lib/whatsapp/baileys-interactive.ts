/**
 * WhatsApp Web (Baileys) interactive messages: outbound content builder,
 * numbered-text fallback, and inbound response normalization.
 *
 * The persisted product shape (`InteractiveMessagePayload` in
 * `interactive.ts`) and its limits (`INTERACTIVE_LIMITS`) are
 * provider-neutral and unchanged. This module translates that shape to
 * what Baileys 7.4.0 sends natively:
 *
 *   reply buttons → `replyButtons` (rendered as an interactive message
 *                   with quick replies; recipients answer with a
 *                   `templateButtonReplyMessage`)
 *   list          → `list` (`listMessage`; recipients answer with a
 *                   `listResponseMessage`)
 *
 * When a client cannot render the native form, the transport can send
 * `buildNumberedInteractiveFallback` as plain text instead; a numeric
 * reply ("2") to that text is mapped back to the original option with
 * `parseNumberedInteractiveReply`, so Flows `collect_input` and
 * automation `wait_for_reply` receive the same id/title as a native tap.
 *
 * Inbound `buttonsResponseMessage` / `listResponseMessage` /
 * `templateButtonReplyMessage` / `interactiveResponseMessage` are
 * normalized into the exact envelope Meta's webhook sends
 * (`{ type: 'button_reply' | 'list_reply', button_reply/list_reply }`)
 * plus the display text, which the inbound pipeline stores as
 * `interactive_reply_id` + `content_text` — so every downstream consumer
 * (flows, automations, inbox) works unchanged.
 */

import type {
  InteractiveButton,
  InteractiveListSection,
  InteractiveMessagePayload,
} from './interactive'
import { unwrapBaileysContent } from './baileys-media'

// ============================================================
// Outbound: native Baileys content
// ============================================================

export interface BaileysReplyButtonsContent {
  replyButtons: {
    body: string
    footer?: string
    header?: { title: string }
    buttons: { id: string; text: string }[]
  }
}

export interface BaileysListContent {
  list: {
    body: string
    buttonText: string
    title?: string
    footer?: string
    sections: {
      title?: string
      rows: { id: string; title: string; description?: string }[]
    }[]
  }
}

export type BaileysInteractiveContent =
  | BaileysReplyButtonsContent
  | BaileysListContent

/**
 * Build the `AnyMessageContent` Baileys' `sendMessage(jid, content)`
 * expects for a stored interactive payload. Assumes the payload has
 * already passed `validateInteractivePayload` (same limits as Meta).
 */
export function buildBaileysInteractiveContent(
  payload: InteractiveMessagePayload
): BaileysInteractiveContent {
  if (payload.kind === 'buttons') {
    return {
      replyButtons: {
        body: payload.body,
        ...(payload.footer ? { footer: payload.footer } : {}),
        ...(payload.header ? { header: { title: payload.header } } : {}),
        buttons: payload.buttons.map((b: InteractiveButton) => ({
          id: b.id,
          text: b.title,
        })),
      },
    }
  }

  return {
    list: {
      body: payload.body,
      buttonText: payload.button_label,
      ...(payload.header ? { title: payload.header } : {}),
      ...(payload.footer ? { footer: payload.footer } : {}),
      sections: payload.sections.map((section: InteractiveListSection) => ({
        ...(section.title ? { title: section.title } : {}),
        rows: section.rows.map((row) => ({
          id: row.id,
          title: row.title,
          ...(row.description ? { description: row.description } : {}),
        })),
      })),
    },
  }
}

// ============================================================
// Outbound: numbered-text fallback
// ============================================================

export interface NumberedInteractiveOption {
  /** 1-based number the customer replies with. */
  index: number
  id: string
  title: string
  description?: string
  section?: string
}

export interface NumberedInteractiveFallback {
  /** Plain-text body to send when the native interactive message fails. */
  text: string
  /** Ordered options the numbers map to. */
  options: NumberedInteractiveOption[]
}

export const NUMBERED_REPLY_INSTRUCTION = 'Reply with a number to choose.'

/** Ordered options of a payload, numbered 1..n (sections flattened for lists). */
export function numberedOptionsForPayload(
  payload: InteractiveMessagePayload
): NumberedInteractiveOption[] {
  if (payload.kind === 'buttons') {
    return payload.buttons.map((button, i) => ({
      index: i + 1,
      id: button.id,
      title: button.title,
    }))
  }
  const options: NumberedInteractiveOption[] = []
  for (const section of payload.sections) {
    for (const row of section.rows) {
      options.push({
        index: options.length + 1,
        id: row.id,
        title: row.title,
        ...(row.description ? { description: row.description } : {}),
        ...(section.title ? { section: section.title } : {}),
      })
    }
  }
  return options
}

/**
 * Render an interactive payload as a readable numbered text message.
 * The body/header/footer are kept verbatim; each option gets a number
 * the customer can reply with.
 */
export function buildNumberedInteractiveFallback(
  payload: InteractiveMessagePayload
): NumberedInteractiveFallback {
  const options = numberedOptionsForPayload(payload)
  const lines: string[] = []
  if (payload.header) {
    lines.push(payload.header, '')
  }
  lines.push(payload.body, '')

  let lastSection: string | undefined
  for (const option of options) {
    if (option.section && option.section !== lastSection) {
      lines.push(`${option.section}:`)
      lastSection = option.section
    }
    const suffix = option.description ? ` — ${option.description}` : ''
    lines.push(`${option.index}. ${option.title}${suffix}`)
  }

  if (payload.footer) {
    lines.push('', payload.footer)
  }
  lines.push('', NUMBERED_REPLY_INSTRUCTION)
  return { text: lines.join('\n'), options }
}

/**
 * Parse a numeric reply ("2", "#2", "2.", " 02 ") against an ordered
 * option list. Returns the option's id + title, or null when the text
 * is not a valid option number.
 */
export function parseNumberedReplyFromOptions(
  text: string | null | undefined,
  options: readonly Pick<NumberedInteractiveOption, 'index' | 'id' | 'title'>[]
): { id: string; title: string } | null {
  if (!text) return null
  const match = /^#?\s*(\d{1,3})\s*[.)]?$/.exec(text.trim())
  if (!match) return null
  const index = Number.parseInt(match[1], 10)
  const option = options.find((o) => o.index === index)
  if (!option) return null
  return { id: option.id, title: option.title }
}

/**
 * Map a numeric reply to the original interactive payload (used when
 * the quoted message was sent as the numbered-text fallback).
 */
export function parseNumberedInteractiveReply(
  text: string | null | undefined,
  payload: InteractiveMessagePayload | null | undefined
): { id: string; title: string } | null {
  if (!payload) return null
  return parseNumberedReplyFromOptions(text, numberedOptionsForPayload(payload))
}

// ============================================================
// Inbound: normalized responses
// ============================================================

/**
 * The `interactive` envelope Meta's Cloud API webhook carries for a
 * button/list tap — the shape the inbound pipeline already understands.
 */
export interface MetaInteractiveReplyEnvelope {
  type: 'button_reply' | 'list_reply'
  button_reply?: { id: string; title: string }
  list_reply?: { id: string; title: string; description?: string }
}

export interface NormalizedBaileysInteractiveResponse {
  /** `button_reply` (buttons, template quick replies, quick-reply flows) or `list_reply`. */
  type: 'button_reply' | 'list_reply'
  /** Stable option id — becomes `messages.interactive_reply_id`. */
  id: string
  /** Display label — becomes `messages.content_text`. */
  title: string
  description?: string
  /** Meta-compatible envelope for parity with Cloud API payloads. */
  interactive: MetaInteractiveReplyEnvelope
  /** Convenience alias of `title` for callers that store display text. */
  text: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function buttonReply(id: string, title: string): NormalizedBaileysInteractiveResponse {
  return {
    type: 'button_reply',
    id,
    title,
    interactive: { type: 'button_reply', button_reply: { id, title } },
    text: title,
  }
}

function listReply(
  id: string,
  title: string,
  description?: string
): NormalizedBaileysInteractiveResponse {
  return {
    type: 'list_reply',
    id,
    title,
    ...(description ? { description } : {}),
    interactive: {
      type: 'list_reply',
      list_reply: { id, title, ...(description ? { description } : {}) },
    },
    text: title,
  }
}

function parseParamsJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    return asRecord(JSON.parse(value))
  } catch {
    return null
  }
}

/**
 * Normalize an inbound Baileys interactive response into the same
 * `button_reply` / `list_reply` envelope Meta sends. Accepts raw message
 * content (wrappers are unwrapped) or an already-unwrapped content
 * object. Returns null when the content is not an interactive response.
 */
export function normalizeBaileysInteractiveResponse(
  content: unknown
): NormalizedBaileysInteractiveResponse | null {
  const unwrapped = unwrapBaileysContent(content)
  if (!unwrapped) return null

  const buttons = asRecord(unwrapped.buttonsResponseMessage)
  if (buttons) {
    const id = trimmed(buttons.selectedButtonId)
    const title = trimmed(buttons.selectedDisplayText)
    if (!id && !title) return null
    return buttonReply(id || title, title || id)
  }

  const templateButton = asRecord(unwrapped.templateButtonReplyMessage)
  if (templateButton) {
    const id = trimmed(templateButton.selectedId)
    const title = trimmed(templateButton.selectedDisplayText)
    if (!id && !title) return null
    return buttonReply(id || title, title || id)
  }

  const list = asRecord(unwrapped.listResponseMessage)
  if (list) {
    const reply = asRecord(list.singleSelectReply)
    const id = trimmed(reply?.selectedRowId)
    const title = trimmed(list.title)
    const description = trimmed(list.description)
    if (!id && !title) return null
    return listReply(id || title, title || id, description || undefined)
  }

  const nativeFlow = asRecord(unwrapped.interactiveResponseMessage)
  if (nativeFlow) {
    const flow = asRecord(nativeFlow.nativeFlowResponseMessage)
    const body = asRecord(nativeFlow.body)
    const params = parseParamsJson(flow?.paramsJson)
    const id = trimmed(params?.id) || trimmed(params?.selectedRowId) || trimmed(params?.selectedId)
    const title = trimmed(body?.text) || trimmed(params?.title) || trimmed(params?.text)
    if (!id && !title) return null
    const isList = !!params && !!params.selectedRowId && !params.id
    return isList
      ? listReply(id || title, title || id)
      : buttonReply(id || title, title || id)
  }

  return null
}
