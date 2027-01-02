import { describe, expect, it } from 'vitest'
import {
  contactHandle,
  hasUsableIdentity,
  identityDisplayName,
  isPlaceholderContactName,
  resolveBaileysIdentity,
  resolveBaileysSendTarget,
  resolveContactSendTarget,
} from './wa-identity'

const PN_JID = '15551230000@s.whatsapp.net'
const LID_JID = '123456789012345@lid'

describe('hasUsableIdentity', () => {
  it('is true with a phone number, a JID or a LID', () => {
    expect(
      hasUsableIdentity(resolveBaileysIdentity({ remoteJid: PN_JID }))
    ).toBe(true)
    expect(
      hasUsableIdentity(
        resolveBaileysIdentity({
          remoteJid: LID_JID,
          remoteJidAlt: PN_JID,
        })
      )
    ).toBe(true)
    expect(
      hasUsableIdentity(resolveBaileysIdentity({ remoteJid: LID_JID }))
    ).toBe(true)
  })

  it('is false when the delivery carries neither a phone nor a JID/LID', () => {
    expect(
      hasUsableIdentity(
        resolveBaileysIdentity({ remoteJid: '120363000000000000@g.us' })
      )
    ).toBe(false)
    expect(hasUsableIdentity(resolveBaileysIdentity({}))).toBe(false)
  })
})

describe('identityDisplayName', () => {
  it('walks name → username → phone and never falls back to a raw LID/JID', () => {
    expect(
      identityDisplayName(
        resolveBaileysIdentity({
          remoteJid: PN_JID,
          pushName: 'Ada',
          username: 'ada',
        })
      )
    ).toBe('Ada')

    expect(
      identityDisplayName(
        resolveBaileysIdentity({ remoteJid: PN_JID, username: 'ada' })
      )
    ).toBe('ada')

    expect(
      identityDisplayName(resolveBaileysIdentity({ remoteJid: PN_JID }))
    ).toBe('15551230000')

    expect(
      identityDisplayName(resolveBaileysIdentity({ remoteJid: LID_JID }))
    ).toBe('')
  })
})

describe('isPlaceholderContactName', () => {
  it('treats a missing or blank name as a placeholder', () => {
    expect(isPlaceholderContactName({ name: null, phone: '15551230000' })).toBe(true)
    expect(isPlaceholderContactName({ phone: '15551230000' })).toBe(true)
    expect(isPlaceholderContactName({ name: '  ', phone: '15551230000' })).toBe(true)
  })

  it('treats the contact own phone number as a placeholder in any format', () => {
    for (const name of ['37063949836', '+370 639 49836', '370063949836']) {
      expect(isPlaceholderContactName({ name, phone: '37063949836' })).toBe(true)
    }
  })

  it('treats the WhatsApp username as a placeholder', () => {
    expect(
      isPlaceholderContactName({
        phone: '',
        wa_username: 'ada',
        name: 'ada',
      })
    ).toBe(true)
    expect(
      isPlaceholderContactName({
        phone: '',
        wa_username: 'ada',
        name: 'Ada Lovelace',
      })
    ).toBe(false)
  })

  it('treats raw WhatsApp Web JID/LID addresses as placeholder names', () => {
    expect(
      isPlaceholderContactName({
        name: '123456789012345@lid',
        wa_lid: '123456789012345@lid',
        phone: '',
      })
    ).toBe(true)
    expect(
      isPlaceholderContactName({
        name: '15551230000@s.whatsapp.net',
        wa_jid: '15551230000@s.whatsapp.net',
        phone: '',
      })
    ).toBe(true)
  })

  it('keeps a real name, even one that contains the phone number', () => {
    for (const name of ['Ada', 'Ada 15551230000', '15559999999', '-', '...']) {
      expect(isPlaceholderContactName({ name, phone: '15551230000' })).toBe(false)
    }
    expect(isPlaceholderContactName({ name: '-', phone: '' })).toBe(false)
  })
})

describe('resolveContactSendTarget', () => {
  it('prefers a usable phone number', () => {
    expect(
      resolveContactSendTarget({
        phone: '+1 (555) 123-0000',
        wa_lid: LID_JID,
      })
    ).toEqual({ target: '15551230000', isPhone: true })
  })

  it('falls back to the stored JID/LID when there is no usable phone', () => {
    expect(resolveContactSendTarget({ phone: '', wa_jid: PN_JID })).toEqual({
      target: PN_JID,
      isPhone: false,
    })
    expect(resolveContactSendTarget({ phone: '', wa_lid: LID_JID })).toEqual({
      target: LID_JID,
      isPhone: false,
    })
  })

  it('does not address a contact whose phone holds a legacy BSUID-shaped value', () => {
    expect(
      resolveContactSendTarget({
        phone: 'US.13491208655302741918',
      })
    ).toBeNull()
  })

  it('returns null when there is nothing to address', () => {
    expect(resolveContactSendTarget({ phone: '' })).toBeNull()
    expect(resolveContactSendTarget({ phone: '123' })).toBeNull()
    expect(resolveContactSendTarget(null)).toBeNull()
    expect(resolveContactSendTarget(undefined)).toBeNull()
  })
})

describe('contactHandle', () => {
  it('shows the phone when there is one', () => {
    expect(contactHandle({ phone: '+15551230000' })).toBe('+15551230000')
  })

  it('shows @username for a contact with no phone', () => {
    expect(
      contactHandle({ phone: '', wa_username: 'realsheenanelson' })
    ).toBe('@realsheenanelson')
  })

  it('is empty when the contact has no phone or username', () => {
    expect(contactHandle({})).toBe('')
    expect(contactHandle({ phone: null, wa_username: null })).toBe('')
  })

  it('never returns a raw WhatsApp Web LID / JID as the handle', () => {
    expect(contactHandle({ phone: '', wa_lid: '123456789012345@lid' })).toBe('')
    expect(contactHandle({ phone: '', wa_jid: '15551230000@s.whatsapp.net' })).toBe('')
    // A real handle still wins over the routing address.
    expect(
      contactHandle({
        phone: '',
        wa_lid: '123456789012345@lid',
        wa_jid: '15551230000@s.whatsapp.net',
        wa_username: 'ada',
      })
    ).toBe('@ada')
  })
})

describe('resolveBaileysIdentity', () => {
  it('resolves a phone-number chat and captures the LID alt', () => {
    expect(
      resolveBaileysIdentity({
        remoteJid: PN_JID,
        remoteJidAlt: LID_JID,
        pushName: 'Ada',
        username: 'ada',
      })
    ).toEqual({
      phone: '15551230000',
      waUsername: 'ada',
      name: 'Ada',
      jid: PN_JID,
      lid: LID_JID,
    })
  })

  it('resolves a LID chat with the phone-number alt', () => {
    expect(
      resolveBaileysIdentity({
        remoteJid: LID_JID,
        remoteJidAlt: '15551230000:4@s.whatsapp.net',
        pushName: 'Lid Person',
      })
    ).toEqual({
      phone: '15551230000',
      waUsername: null,
      name: 'Lid Person',
      jid: PN_JID,
      lid: LID_JID,
    })
  })

  it('resolves a LID-only sender with no phone anywhere', () => {
    const identity = resolveBaileysIdentity({ remoteJid: LID_JID })
    expect(identity).toMatchObject({ phone: '', jid: null, lid: LID_JID })
    expect(hasUsableIdentity(identity)).toBe(true)
  })

  it('uses the participant as sender in a group key', () => {
    const identity = resolveBaileysIdentity({
      remoteJid: '120363000000000000@g.us',
      participant: PN_JID,
      participantAlt: LID_JID,
      pushName: 'Group Sender',
    })
    expect(identity).toMatchObject({ phone: '15551230000', jid: PN_JID, lid: LID_JID })
  })

  it('returns an unusable identity for non-person or empty input', () => {
    expect(resolveBaileysIdentity({ remoteJid: '120363000000000000@g.us' })).toMatchObject({
      phone: '',
      jid: null,
      lid: null,
    })
    expect(hasUsableIdentity(resolveBaileysIdentity({}))).toBe(false)
  })

  it('hasUsableIdentity is true with only a JID or only a LID', () => {
    expect(
      hasUsableIdentity({
        phone: '',
        waUsername: null,
        name: '',
        jid: PN_JID,
      })
    ).toBe(true)
    expect(
      hasUsableIdentity({
        phone: '',
        waUsername: null,
        name: '',
        lid: LID_JID,
      })
    ).toBe(true)
  })

  it('identityDisplayName never falls back to a raw LID / JID', () => {
    expect(
      identityDisplayName(resolveBaileysIdentity({ remoteJid: LID_JID }))
    ).toBe('')
    expect(
      identityDisplayName(
        resolveBaileysIdentity({ remoteJid: LID_JID, pushName: 'Ada' })
      )
    ).toBe('Ada')
    expect(
      identityDisplayName(
        resolveBaileysIdentity({ remoteJid: PN_JID, remoteJidAlt: LID_JID })
      )
    ).toBe('15551230000')
    expect(
      identityDisplayName(
        resolveBaileysIdentity({ remoteJid: LID_JID, pushName: 'Lid Person' })
      )
    ).toBe('Lid Person')
  })
})

describe('WhatsApp Web send targets', () => {
  it('resolveContactSendTarget falls back to wa_jid / wa_lid when there is no phone', () => {
    expect(resolveContactSendTarget({ phone: '', wa_lid: LID_JID })).toEqual({
      target: LID_JID,
      isPhone: false,
    })
    expect(resolveContactSendTarget({ phone: '123', wa_jid: PN_JID })).toEqual({
      target: PN_JID,
      isPhone: false,
    })
  })

  it('still prefers a valid phone number over JID columns', () => {
    expect(
      resolveContactSendTarget({
        phone: '15551230000',
        wa_lid: LID_JID,
      })
    ).toEqual({ target: '15551230000', isPhone: true })
  })

  it('resolveBaileysSendTarget returns the JID target for Baileys sessions', () => {
    expect(resolveBaileysSendTarget({ phone: '', wa_lid: LID_JID })).toEqual({
      jid: LID_JID,
      kind: 'lid',
      isPhone: false,
      phone: '',
    })
    expect(resolveBaileysSendTarget({ phone: '15551230000' })).toEqual({
      jid: PN_JID,
      kind: 'pn',
      isPhone: true,
      phone: '15551230000',
    })
    expect(resolveBaileysSendTarget({ phone: '' })).toBeNull()
  })
})
