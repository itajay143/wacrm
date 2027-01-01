import { describe, expect, it } from 'vitest';
import {
  cleanContactName,
  contactDisplayHandle,
  contactDisplayName,
  hasWhatsAppIdentity,
  isRawWhatsAppAddress,
} from './display';

const LID = '123456789012345@lid';
const PN_JID = '15551230000@s.whatsapp.net';

describe('isRawWhatsAppAddress', () => {
  it('detects LID and JID routing addresses', () => {
    expect(isRawWhatsAppAddress(LID)).toBe(true);
    expect(isRawWhatsAppAddress(PN_JID)).toBe(true);
    expect(isRawWhatsAppAddress('123:4@s.whatsapp.net')).toBe(true);
    expect(isRawWhatsAppAddress(' 123@lid ')).toBe(true);
  });

  it('leaves real names, phones and usernames alone', () => {
    expect(isRawWhatsAppAddress('Ada Lovelace')).toBe(false);
    expect(isRawWhatsAppAddress('+15551230000')).toBe(false);
    expect(isRawWhatsAppAddress('@ada')).toBe(false);
    expect(isRawWhatsAppAddress('')).toBe(false);
    expect(isRawWhatsAppAddress(null)).toBe(false);
  });
});

describe('cleanContactName', () => {
  it('drops blank names and raw routing addresses', () => {
    expect(cleanContactName(LID)).toBeNull();
    expect(cleanContactName(PN_JID)).toBeNull();
    expect(cleanContactName('  ')).toBeNull();
    expect(cleanContactName(null)).toBeNull();
  });

  it('keeps a real name trimmed', () => {
    expect(cleanContactName('  Ada  ')).toBe('Ada');
  });
});

describe('contactDisplayHandle', () => {
  it('never shows a raw LID/JID as the handle', () => {
    expect(contactDisplayHandle({ phone: '', wa_lid: LID }, 'No number')).toBe(
      'No number',
    );
    expect(contactDisplayHandle({ phone: '', wa_jid: PN_JID }, 'No number')).toBe(
      'No number',
    );
    expect(contactDisplayHandle({ phone: LID }, 'No number')).toBe('No number');
  });

  it('prefers phone, then @username, then BSUID', () => {
    expect(
      contactDisplayHandle({
        phone: '+15551230000',
        wa_username: 'ada',
        wa_lid: LID,
      }),
    ).toBe('+15551230000');
    expect(contactDisplayHandle({ phone: '', wa_username: 'ada', wa_lid: LID })).toBe(
      '@ada',
    );
    expect(
      contactDisplayHandle({ phone: '', wa_user_id: 'US.13491208655302741918' }),
    ).toBe('US.13491208655302741918');
    expect(contactDisplayHandle({ phone: '', wa_user_id: 'garbage' }, 'fallback')).toBe(
      'fallback',
    );
  });
});

describe('contactDisplayName', () => {
  it('shows the saved name when it is real', () => {
    expect(contactDisplayName({ name: 'Ada', phone: '+15551230000' })).toBe('Ada');
  });

  it('never renders the contact identity itself as a display name', () => {
    expect(
      contactDisplayName(
        { name: PN_JID, phone: '', wa_jid: PN_JID, wa_lid: LID },
        'Unknown',
      ),
    ).toBe('Unknown');
    expect(
      contactDisplayName({
        name: LID,
        phone: '+15551230000',
        wa_lid: LID,
      }),
    ).toBe('+15551230000');
    expect(
      contactDisplayName({
        name: 'US.13491208655302741918',
        phone: '+15551230000',
        wa_user_id: 'US.13491208655302741918',
      }),
    ).toBe('+15551230000');
  });

  it('falls back to the handle chain instead of a stored raw LID name', () => {
    expect(contactDisplayName({ name: LID, phone: '', wa_lid: LID }, 'Unknown')).toBe(
      'Unknown',
    );
    expect(
      contactDisplayName({ name: PN_JID, phone: '+15551230000', wa_lid: LID }),
    ).toBe('+15551230000');
    expect(
      contactDisplayName({ name: '', phone: '', wa_username: 'ada' }, 'Unknown'),
    ).toBe('@ada');
  });
});

describe('hasWhatsAppIdentity', () => {
  it('recognises every WhatsApp identity column', () => {
    expect(hasWhatsAppIdentity({ wa_user_id: 'US.1' })).toBe(true);
    expect(hasWhatsAppIdentity({ wa_username: 'ada' })).toBe(true);
    expect(hasWhatsAppIdentity({ wa_jid: PN_JID })).toBe(true);
    expect(hasWhatsAppIdentity({ wa_lid: LID })).toBe(true);
  });

  it('is false for a plain phone-only or empty contact', () => {
    expect(hasWhatsAppIdentity({ phone: '+15551230000' })).toBe(false);
    expect(hasWhatsAppIdentity({ phone: '', wa_username: '   ' })).toBe(false);
    expect(hasWhatsAppIdentity(null)).toBe(false);
  });
});
