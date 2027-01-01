/**
 * WhatsApp Web (Baileys) JID / LID / phone helpers.
 *
 * Baileys addresses a person by one of two JIDs:
 *
 *   phone number (PN):  15551230000@s.whatsapp.net   (legacy: @c.us)
 *   LID (privacy id):   123456789012345@lid
 *
 * A LID hides the phone number and is what WhatsApp increasingly uses
 * for chats; a PN JID carries the phone number. They are different
 * identifiers for the same person and only the session's LID↔PN mapping
 * knows they belong together — `areJidsSameUser` does not guess that.
 *
 * Group (`@g.us`), status/broadcast (`@broadcast`), newsletter
 * (`@newsletter`) and bot (`@bot`) addresses are not customer chats:
 * the product scope has no groups/newsletters, so inbound events from
 * them are filtered out (`isIgnoredInboundChatJid`).
 *
 * Pure — no Baileys import, safe in server, worker and test code.
 */

import { isValidE164, normalizePhone, phoneFromJid } from './phone-utils'

export { phoneFromJid } from './phone-utils'

export type JidKind =
  | 'pn'
  | 'lid'
  | 'group'
  | 'broadcast'
  | 'newsletter'
  | 'bot'
  | 'unknown'

export interface ParsedJid {
  /** The JID exactly as supplied, trimmed. */
  raw: string
  /** User part (phone digits, LID digits, group id, …). */
  user: string
  /** Lower-cased server part (`s.whatsapp.net`, `lid`, `g.us`, …). */
  server: string
  /** Device number from `user:device@server`, or null. */
  device: number | null
  /** Legacy agent/domain suffix from `user_agent@server`, or null. */
  agent: number | null
  kind: JidKind
}

const PN_SERVERS = new Set(['s.whatsapp.net', 'c.us', 'hosted'])
const LID_SERVERS = new Set(['lid', 'hosted.lid'])

function nextPart(text: string, separator: string, index: number): string {
  const end = text.indexOf(separator, index + 1)
  return text.slice(index + 1, end < 0 ? undefined : end)
}

function kindForServer(server: string): JidKind {
  if (PN_SERVERS.has(server)) return 'pn'
  if (LID_SERVERS.has(server)) return 'lid'
  if (server === 'g.us') return 'group'
  if (server === 'broadcast') return 'broadcast'
  if (server === 'newsletter') return 'newsletter'
  if (server === 'bot') return 'bot'
  return 'unknown'
}

/**
 * Split a JID into its parts, mirroring Baileys' `jidDecode`: the local
 * part may carry a legacy `_agent` suffix and a `:device` suffix, both
 * of which are stripped from `user`.
 */
export function parseJid(jid: string | null | undefined): ParsedJid | null {
  if (typeof jid !== 'string') return null
  const raw = jid.trim()
  const sepIdx = raw.indexOf('@')
  if (sepIdx <= 0) return null
  const server = raw.slice(sepIdx + 1).toLowerCase()
  if (!server) return null
  const local = raw.slice(0, sepIdx)
  const colon = local.indexOf(':')
  const userAgent = colon < 0 ? local : local.slice(0, colon)
  const underscore = userAgent.indexOf('_')
  const user = underscore < 0 ? userAgent : userAgent.slice(0, underscore)
  if (!user) return null
  const deviceText = colon < 0 ? '' : nextPart(local, ':', colon)
  const agentText = underscore < 0 ? '' : nextPart(userAgent, '_', underscore)
  const device = /^\d+$/.test(deviceText) ? Number(deviceText) : null
  const agent = /^\d+$/.test(agentText) ? Number(agentText) : null
  return {
    raw,
    user,
    server,
    device,
    agent,
    kind: kindForServer(server),
  }
}

/**
 * Canonical form of a JID: `user@server` with device/agent stripped,
 * server lower-cased and the legacy `@c.us` phone domain folded into
 * `@s.whatsapp.net`. Returns `''` for anything that is not a JID.
 */
export function normalizeJid(jid: string | null | undefined): string {
  const parsed = parseJid(jid)
  if (!parsed) return ''
  const server = parsed.server === 'c.us' ? 's.whatsapp.net' : parsed.server
  return `${parsed.user}@${server}`
}

export function jidKind(jid: string | null | undefined): JidKind | null {
  return parseJid(jid)?.kind ?? null
}

export function isPnJid(jid: string | null | undefined): boolean {
  return jidKind(jid) === 'pn'
}

export function isLidJid(jid: string | null | undefined): boolean {
  return jidKind(jid) === 'lid'
}

export function isGroupJid(jid: string | null | undefined): boolean {
  return jidKind(jid) === 'group'
}

export function isBroadcastJid(jid: string | null | undefined): boolean {
  return jidKind(jid) === 'broadcast'
}

export function isStatusBroadcastJid(jid: string | null | undefined): boolean {
  return normalizeJid(jid) === 'status@broadcast'
}

export function isNewsletterJid(jid: string | null | undefined): boolean {
  return jidKind(jid) === 'newsletter'
}

/**
 * True for chats the CRM must not ingest: groups, status/broadcast
 * lists, newsletters, bots and any non-person address. Preserves the
 * Cloud API scope (which never handled groups either).
 */
export function isIgnoredInboundChatJid(jid: string | null | undefined): boolean {
  const kind = jidKind(jid)
  return kind !== 'pn' && kind !== 'lid'
}

/**
 * Whether two JIDs address the same user, ignoring the device suffix.
 *
 * Phone-number JIDs compare equal across the legacy `@c.us` / `@s.whatsapp.net`
 * spellings; LID JIDs compare equal to LIDs. A phone number and a LID
 * with the same digits are NOT considered the same user — they are
 * different namespaces, and only the session's LID↔PN mapping can tie
 * them together.
 */
export function areJidsSameUser(
  jid1: string | null | undefined,
  jid2: string | null | undefined
): boolean {
  const a = parseJid(jid1)
  const b = parseJid(jid2)
  if (!a || !b) return false
  if (a.user !== b.user) return false
  if (a.kind === 'pn' && b.kind === 'pn') return true
  if (a.kind === 'lid' && b.kind === 'lid') return true
  return a.server === b.server
}

/** Build a phone-number JID from a phone number in any format, or null when it is not E.164-like. */
export function jidFromPhone(phone: string | null | undefined): string | null {
  const digits = normalizePhone(phone ?? '')
  if (!isValidE164(digits)) return null
  return `${digits}@s.whatsapp.net`
}

/** Build a LID JID from `12345` or `12345@lid`, or null when it is not a LID. */
export function jidFromLid(lid: string | null | undefined): string | null {
  const raw = lid?.trim()
  if (!raw) return null
  const parsed = parseJid(raw.includes('@') ? raw : `${raw}@lid`)
  if (!parsed || parsed.kind !== 'lid') return null
  return normalizeJid(parsed.raw)
}

/** The LID user part of a LID JID, or `''` for any other address. */
export function lidUserFromJid(jid: string | null | undefined): string {
  const parsed = parseJid(jid)
  return parsed?.kind === 'lid' ? parsed.user : ''
}

export interface ContactJidTarget {
  /** Canonical JID to hand to a Baileys sender. */
  jid: string
  kind: 'pn' | 'lid'
  /** True when the JID is a phone-number address (PN). */
  isPhone: boolean
  /** Digits-only phone when known, else `''`. */
  phone: string
}

/**
 * Resolve a contact row to the JID a WhatsApp Web session should send
 * to. Precedence:
 *
 *   1. stored `wa_jid` (phone-number JID),
 *   2. stored phone number → `<digits>@s.whatsapp.net`,
 *   3. stored `wa_lid` (LID JID — the only address a LID-only contact has).
 *
 * Returns null when the contact carries no usable WhatsApp Web address
 * (e.g. a Meta BSUID-only contact that has never been seen on a Baileys
 * session).
 */
export function resolveContactSendJid(
  contact:
    | {
        phone?: string | null
        wa_jid?: string | null
        wa_lid?: string | null
      }
    | null
    | undefined
): ContactJidTarget | null {
  const storedJid = parseJid(contact?.wa_jid)
  if (storedJid && (storedJid.kind === 'pn' || storedJid.kind === 'lid')) {
    const jid = normalizeJid(storedJid.raw)
    const isPhone = storedJid.kind === 'pn'
    return {
      jid,
      kind: isPhone ? 'pn' : 'lid',
      isPhone,
      phone: isPhone ? storedJid.user : '',
    }
  }

  const phoneJid = jidFromPhone(contact?.phone ?? '')
  if (phoneJid) {
    return {
      jid: phoneJid,
      kind: 'pn',
      isPhone: true,
      phone: phoneFromJid(phoneJid),
    }
  }

  const storedLid = parseJid(contact?.wa_lid)
  if (storedLid && storedLid.kind === 'lid') {
    return {
      jid: normalizeJid(storedLid.raw),
      kind: 'lid',
      isPhone: false,
      phone: '',
    }
  }

  return null
}
