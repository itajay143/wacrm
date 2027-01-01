import { describe, expect, it } from 'vitest'
import {
  areJidsSameUser,
  isBroadcastJid,
  isGroupJid,
  isIgnoredInboundChatJid,
  isLidJid,
  isNewsletterJid,
  isPnJid,
  isStatusBroadcastJid,
  jidFromLid,
  jidFromPhone,
  jidKind,
  lidUserFromJid,
  normalizeJid,
  parseJid,
  resolveContactSendJid,
} from './jid'
import { phoneFromJid } from './phone-utils'

const PN = '15551230000@s.whatsapp.net'
const PN_DEVICE = '15551230000:12@s.whatsapp.net'
const LEGACY_PN = '15551230000@c.us'
const LID = '123456789012345@lid'

describe('parseJid', () => {
  it('parses phone-number, LID, group, broadcast and newsletter JIDs', () => {
    expect(parseJid(PN)).toMatchObject({
      user: '15551230000',
      server: 's.whatsapp.net',
      kind: 'pn',
      device: null,
    })
    expect(parseJid(LID)).toMatchObject({ user: '123456789012345', server: 'lid', kind: 'lid' })
    expect(parseJid('120363000000000000@g.us')).toMatchObject({ kind: 'group' })
    expect(parseJid('status@broadcast')).toMatchObject({
      user: 'status',
      kind: 'broadcast',
    })
    expect(parseJid('120363000000000000@newsletter')).toMatchObject({
      kind: 'newsletter',
    })
    expect(parseJid('867051314767696@bot')).toMatchObject({ kind: 'bot' })
  })

  it('strips device and legacy agent suffixes from the user part', () => {
    expect(parseJid(PN_DEVICE)).toMatchObject({
      user: '15551230000',
      device: 12,
      kind: 'pn',
    })
    expect(parseJid('15551230000_1:2@s.whatsapp.net')).toMatchObject({
      user: '15551230000',
      agent: 1,
      device: 2,
    })
  })

  it('rejects values that are not JIDs', () => {
    expect(parseJid('')).toBeNull()
    expect(parseJid(null)).toBeNull()
    expect(parseJid(undefined)).toBeNull()
    expect(parseJid('15551230000')).toBeNull()
    expect(parseJid('@s.whatsapp.net')).toBeNull()
    expect(parseJid('15551230000@')).toBeNull()
  })
})

describe('normalizeJid', () => {
  it('folds the legacy @c.us domain into @s.whatsapp.net and drops the device', () => {
    expect(normalizeJid(LEGACY_PN)).toBe(PN)
    expect(normalizeJid(PN_DEVICE)).toBe(PN)
    expect(normalizeJid('15551230000:3@S.WHATSAPP.NET')).toBe(PN)
    expect(normalizeJid(LID)).toBe(LID)
  })

  it('returns an empty string for non-JIDs', () => {
    expect(normalizeJid('')).toBe('')
    expect(normalizeJid('nope')).toBe('')
  })
})

describe('JID kind helpers', () => {
  it('classifies phone-number and LID users', () => {
    expect(isPnJid(PN)).toBe(true)
    expect(isPnJid(LEGACY_PN)).toBe(true)
    expect(isPnJid(LID)).toBe(false)
    expect(isLidJid(LID)).toBe(true)
    expect(isLidJid(PN)).toBe(false)
    expect(jidKind(PN)).toBe('pn')
    expect(jidKind(LID)).toBe('lid')
  })

  it('classifies non-customer chats', () => {
    expect(isGroupJid('120363000000000000@g.us')).toBe(true)
    expect(isBroadcastJid('status@broadcast')).toBe(true)
    expect(isStatusBroadcastJid('status@broadcast')).toBe(true)
    expect(isStatusBroadcastJid('123@broadcast')).toBe(false)
    expect(isNewsletterJid('120363000000000000@newsletter')).toBe(true)
  })

  it('ignores everything that is not a person chat on inbound', () => {
    expect(isIgnoredInboundChatJid(PN)).toBe(false)
    expect(isIgnoredInboundChatJid(LID)).toBe(false)
    expect(isIgnoredInboundChatJid('120363000000000000@g.us')).toBe(true)
    expect(isIgnoredInboundChatJid('status@broadcast')).toBe(true)
    expect(isIgnoredInboundChatJid('120363000000000000@newsletter')).toBe(true)
    expect(isIgnoredInboundChatJid('867051314767696@bot')).toBe(true)
    expect(isIgnoredInboundChatJid('weird@example.com')).toBe(true)
    expect(isIgnoredInboundChatJid(null)).toBe(true)
  })
})

describe('areJidsSameUser', () => {
  it('ignores the device suffix and the legacy @c.us spelling', () => {
    expect(areJidsSameUser(PN, PN_DEVICE)).toBe(true)
    expect(areJidsSameUser(PN, LEGACY_PN)).toBe(true)
    expect(areJidsSameUser(LID, '123456789012345:4@lid')).toBe(true)
  })

  it('treats a phone number and a LID with the same digits as different users', () => {
    expect(areJidsSameUser('123456789012345@lid', '123456789012345@s.whatsapp.net')).toBe(false)
  })

  it('returns false for different users or missing values', () => {
    expect(areJidsSameUser(PN, '15559990000@s.whatsapp.net')).toBe(false)
    expect(areJidsSameUser(PN, null)).toBe(false)
    expect(areJidsSameUser(undefined, PN)).toBe(false)
  })
})

describe('jidFromPhone / phoneFromJid / jidFromLid', () => {
  it('builds a PN JID from any phone formatting', () => {
    expect(jidFromPhone('+1 (555) 123-0000')).toBe(PN)
    expect(jidFromPhone('15551230000')).toBe(PN)
    expect(jidFromPhone('123')).toBeNull()
    expect(jidFromPhone('')).toBeNull()
  })

  it('extracts the phone digits only from PN JIDs', () => {
    expect(phoneFromJid(PN)).toBe('15551230000')
    expect(phoneFromJid(PN_DEVICE)).toBe('15551230000')
    expect(phoneFromJid(LEGACY_PN)).toBe('15551230000')
    expect(phoneFromJid(LID)).toBe('')
    expect(phoneFromJid('120363000000000000@g.us')).toBe('')
    expect(phoneFromJid(null)).toBe('')
  })

  it('builds and reads LID JIDs', () => {
    expect(jidFromLid('123456789012345')).toBe(LID)
    expect(jidFromLid(LID)).toBe(LID)
    expect(jidFromLid(PN)).toBeNull()
    expect(jidFromLid('')).toBeNull()
    expect(lidUserFromJid(LID)).toBe('123456789012345')
    expect(lidUserFromJid(PN)).toBe('')
  })
})

describe('resolveContactSendJid', () => {
  it('prefers a stored wa_jid over the phone', () => {
    expect(
      resolveContactSendJid({
        phone: '+1 (555) 123-0000',
        wa_jid: '15551230000:5@s.whatsapp.net',
      })
    ).toEqual({ jid: PN, kind: 'pn', isPhone: true, phone: '15551230000' })
  })

  it('builds a PN JID from the phone when no JID is stored', () => {
    expect(resolveContactSendJid({ phone: '15551230000' })).toEqual({
      jid: PN,
      kind: 'pn',
      isPhone: true,
      phone: '15551230000',
    })
  })

  it('falls back to the stored LID for a LID-only contact', () => {
    expect(resolveContactSendJid({ phone: '', wa_lid: LID })).toEqual({
      jid: LID,
      kind: 'lid',
      isPhone: false,
      phone: '',
    })
  })

  it('prefers the phone over a stored LID when both are present', () => {
    expect(resolveContactSendJid({ phone: '15551230000', wa_lid: LID })?.jid).toBe(PN)
  })

  it('returns null when there is no WhatsApp Web address', () => {
    expect(resolveContactSendJid({ phone: '123' })).toBeNull()
    expect(resolveContactSendJid({ phone: '', wa_jid: 'garbage', wa_lid: 'garbage' })).toBeNull()
    expect(resolveContactSendJid(null)).toBeNull()
    expect(resolveContactSendJid(undefined)).toBeNull()
  })
})
