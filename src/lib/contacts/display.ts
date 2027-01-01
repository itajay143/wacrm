/**
 * Contact labels for the UI.
 *
 * WhatsApp Web (Baileys) contacts can be addressed by a phone-number JID
 * (`<digits>@s.whatsapp.net`) or a privacy LID (`<digits>@lid`). Those
 * routing addresses occasionally end up stored as a contact's `name`
 * (legacy LID-only rows) or fall through to a phone/handle slot — they
 * are machine identifiers, never something a person should read as a
 * name or phone number. Every UI surface renders contact names and
 * handles through these helpers so a raw LID/JID never leaks.
 */

import { isBusinessScopedUserId } from '@/lib/whatsapp/wa-identity';

export interface ContactDisplayLike {
  name?: string | null;
  phone?: string | null;
  wa_username?: string | null;
  wa_user_id?: string | null;
  wa_jid?: string | null;
  wa_lid?: string | null;
}

const RAW_ADDRESS_SUFFIX =
  /@(?:lid|s\.whatsapp\.net|c\.us|g\.us|broadcast|newsletter)(?::\d+)?$/i;

/** True for a raw WhatsApp routing address such as `…@lid` or `…@s.whatsapp.net`. */
export function isRawWhatsAppAddress(value: string | null | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return RAW_ADDRESS_SUFFIX.test(trimmed);
}

/** A stored name safe to show, or null when blank / a raw routing address. */
export function cleanContactName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (isRawWhatsAppAddress(trimmed)) return null;
  return trimmed;
}

/** True when the contact carries any WhatsApp identity (BSUID, username,
 *  phone-number JID or LID) — enough to reach it without a phone number. */
export function hasWhatsAppIdentity(
  contact: ContactDisplayLike | null | undefined,
): boolean {
  if (!contact) return false;
  return Boolean(
    contact.wa_user_id?.trim() ||
      contact.wa_username?.trim() ||
      contact.wa_jid?.trim() ||
      contact.wa_lid?.trim(),
  );
}

/**
 * What to render where a contact's phone number / handle goes: the
 * phone, then `@username`, then a BSUID, then the caller's translated
 * fallback. Never a raw LID/JID.
 */
export function contactDisplayHandle(
  contact: ContactDisplayLike | null | undefined,
  fallback = '',
): string {
  if (!contact) return fallback;
  const phone = contact.phone?.trim();
  if (phone && !isRawWhatsAppAddress(phone)) return phone;
  const username = contact.wa_username?.trim().replace(/^@/, '');
  if (username) return `@${username}`;
  const bsuid = contact.wa_user_id?.trim();
  if (bsuid && isBusinessScopedUserId(bsuid)) return bsuid;
  return fallback;
}

/**
 * What to render as a contact's display name: the saved name (unless it
 * is a raw routing address), then the handle chain, then the caller's
 * translated fallback.
 */
export function contactDisplayName(
  contact: ContactDisplayLike | null | undefined,
  fallback = '',
): string {
  if (!contact) return fallback;
  const name = cleanContactName(contact.name);
  // A stored name equal to the contact's own routing/BSUID identity is a
  // machine identifier, not a name — fall through to the handle chain.
  const isIdentityValue =
    name != null &&
    (name === contact.wa_lid?.trim() ||
      name === contact.wa_jid?.trim() ||
      name === contact.wa_user_id?.trim());
  return (!isIdentityValue ? name : null) ?? contactDisplayHandle(contact, fallback);
}
