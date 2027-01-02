/**
 * Sender identity for inbound WhatsApp Web (Baileys) messages.
 *
 * A WhatsApp Web chat is addressed either by a phone-number JID
 * (`<digits>@s.whatsapp.net`) or by a privacy LID (`<digits>@lid`); the
 * message key may also carry the *other* address (`remoteJidAlt` /
 * `participantAlt`: the PN when the chat is a LID, or the LID when it
 * is a PN). Both are captured so the contact can be keyed by either and
 * backfilled with the other the moment WhatsApp discloses it. A profile
 * username (`wa_username`) is display/search metadata only — usernames
 * are user-changeable and must never key a contact.
 *
 * Legacy Meta BSUIDs are not part of this model: the Cloud API is gone
 * (migration 094) and a BSUID is not an addressable target on WhatsApp
 * Web (migration 097 removed the columns and alias kind).
 */

import {
  isValidE164,
  normalizePhone,
  phoneFromJid,
  phonesMatch,
  sanitizePhone,
} from './phone-utils'
import {
  normalizeJid,
  parseJid,
  resolveContactSendJid,
  type ContactJidTarget,
} from './jid'

export interface WaIdentity {
  /** Digits-only phone, or `''` when the delivery carried only a LID. */
  phone: string
  /** WhatsApp username (no `@`), or null. */
  waUsername: string | null
  /** Profile display name, or `''`. */
  name: string
  /** WhatsApp Web phone-number JID (`<digits>@s.whatsapp.net`), when known.
   *  Stored on `contacts.wa_jid` (migration 081). */
  jid?: string | null
  /** WhatsApp Web LID JID (`<digits>@lid`), when known. Stored on
   *  `contacts.wa_lid` (migration 081). */
  lid?: string | null
}

/** Drop a leading `@` if WhatsApp ever sends one. */
function cleanUsername(value: string | undefined): string | null {
  const trimmed = value?.trim().replace(/^@/, '')
  return trimmed ? trimmed : null
}

/**
 * False when the delivery carries neither a phone number nor a JID/LID —
 * there is no key to find or create a contact under, so the delivery is
 * dropped rather than turned into an anonymous row.
 */
export function hasUsableIdentity(identity: WaIdentity): boolean {
  return !!identity.phone || !!identity.jid || !!identity.lid
}

/**
 * Resolve the sender identity of a WhatsApp Web (Baileys) message or
 * reaction.
 *
 * In a group the sender is `participant`; groups themselves are
 * filtered out upstream (`isIgnoredInboundChatJid`).
 */
export interface BaileysIdentityInput {
  remoteJid?: string | null
  participant?: string | null
  /** `key.remoteJidAlt` — the other address of the chat. */
  remoteJidAlt?: string | null
  /** `key.participantAlt` — the other address of the group sender. */
  participantAlt?: string | null
  pushName?: string | null
  username?: string | null
}

export function resolveBaileysIdentity(input: BaileysIdentityInput): WaIdentity {
  const senderRaw = (input.participant || input.remoteJid || '').trim()
  const altRaw = (
    (input.participant ? input.participantAlt : input.remoteJidAlt) ??
    input.participantAlt ??
    input.remoteJidAlt ??
    ''
  ).trim()
  const sender = parseJid(senderRaw)
  const alt = parseJid(altRaw)

  let jid: string | null = null
  let lid: string | null = null
  let phone = ''

  if (sender?.kind === 'pn') {
    jid = normalizeJid(sender.raw)
    phone = phoneFromJid(jid)
    if (alt?.kind === 'lid') lid = normalizeJid(alt.raw)
  } else if (sender?.kind === 'lid') {
    lid = normalizeJid(sender.raw)
    if (alt?.kind === 'pn') {
      jid = normalizeJid(alt.raw)
      phone = phoneFromJid(jid)
    }
  } else if (alt?.kind === 'pn') {
    jid = normalizeJid(alt.raw)
    phone = phoneFromJid(jid)
  } else if (alt?.kind === 'lid') {
    lid = normalizeJid(alt.raw)
  }

  return {
    phone,
    waUsername: cleanUsername(input.username ?? undefined),
    name: input.pushName?.trim() ?? '',
    jid,
    lid,
  }
}

/**
 * Best available label for a contact row's `name`, which is what the
 * inbox and contact list render. Prefers the profile name, then the
 * username, then the phone. Raw WhatsApp Web addresses (LID / JID) are
 * never stored or shown as a name.
 */
export function identityDisplayName(identity: WaIdentity): string {
  if (identity.name) return identity.name
  if (identity.waUsername) return identity.waUsername
  if (identity.phone) return identity.phone
  return ''
}

const PHONE_CHARACTERS_ONLY = /^[+\d\s().-]+$/

export function isPlaceholderContactName(contact: {
  name?: string | null
  phone?: string | null
  wa_username?: string | null
  wa_jid?: string | null
  wa_lid?: string | null
}): boolean {
  const name = contact.name?.trim()
  if (!name) return true
  if (
    name === contact.wa_username ||
    name === contact.wa_jid ||
    name === contact.wa_lid
  ) {
    return true
  }
  const phone = normalizePhone(contact.phone ?? '')
  return !!phone && PHONE_CHARACTERS_ONLY.test(name) && phonesMatch(name, phone)
}

/**
 * What to render where a contact's phone number goes.
 *
 * A LID-only contact has `phone = ''`, so the inbox's phone row and the
 * contact detail's phone field fall back to `@username` when WhatsApp
 * supplied one. WhatsApp Web LID/JID routing addresses are never
 * returned — callers show their own translated fallback instead.
 */
export function contactHandle(contact: {
  phone?: string | null
  wa_username?: string | null
  wa_jid?: string | null
  wa_lid?: string | null
}): string {
  if (contact.phone?.trim()) return contact.phone
  if (contact.wa_username?.trim()) return `@${contact.wa_username.trim()}`
  return ''
}

export interface WaSendTarget {
  /** The value to hand the transport as `to` (phone digits or JID). */
  target: string
  /** True when `target` is a bare phone number. */
  isPhone: boolean
}

/**
 * How to address a WhatsApp Web send at a contact, or null when we can't.
 *
 * Every per-contact send path (the inbox composer, the Flows engine,
 * automations, reactions) used to demand a valid phone number and throw
 * otherwise, which made a LID-only customer unanswerable. Phone stays
 * preferred, then the stored WhatsApp Web JID/LID (migration 081).
 */
export function resolveContactSendTarget(contact: {
  phone?: string | null
  wa_jid?: string | null
  wa_lid?: string | null
} | null | undefined): WaSendTarget | null {
  const sanitized = sanitizePhone(contact?.phone ?? '')
  if (isValidE164(sanitized)) return { target: sanitized, isPhone: true }

  const jidTarget = resolveContactSendJid(contact)
  if (jidTarget) {
    return { target: jidTarget.jid, isPhone: false }
  }

  return null
}

/**
 * Resolve a contact to the WhatsApp Web JID a Baileys session should
 * send to (stored `wa_jid` → phone → stored `wa_lid`). Null when the
 * contact has no address a Baileys session can use.
 */
export function resolveBaileysSendTarget(
  contact: {
    phone?: string | null
    wa_jid?: string | null
    wa_lid?: string | null
  } | null | undefined
): ContactJidTarget | null {
  return resolveContactSendJid(contact)
}
