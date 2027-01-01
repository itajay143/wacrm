-- ============================================================
-- 081_contacts_jid_lid
--
-- WhatsApp Web (Baileys) contact identity. Baileys addresses a person
-- either by phone-number JID (`15551230000@s.whatsapp.net`) or by LID
-- (`123456789012345@lid`), and WhatsApp increasingly uses LIDs for
-- chats — a sender may arrive with no phone number at all, or with the
-- LID as the chat address and the phone number only as the key's
-- alternate address.
--
--   wa_jid  Phone-number JID (`<digits>@s.whatsapp.net`), canonicalised.
--           Written by Baileys inbound deliveries; a Meta-era contact is
--           matched by phone first and gets its wa_jid on the first
--           WhatsApp Web message from that number.
--   wa_lid  LID JID (`<digits>@lid`). Written the moment WhatsApp
--           discloses it (key remoteJid/remoteJidAlt or senderLid).
--
-- Both are optional: Cloud API contacts keep working with only phone /
-- wa_user_id. Each is unique per account through a partial unique index
-- (mirroring 040's BSUID index), so concurrent inbound deliveries cannot
-- fork duplicate contacts. Columns are non-secret and inherit the
-- existing table-level grants on `contacts` (064) — no grant changes.
--
-- Idempotent. Additive only — no existing row is modified and no
-- existing constraint changes.
-- ============================================================

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS wa_jid TEXT,
  ADD COLUMN IF NOT EXISTS wa_lid TEXT;

COMMENT ON COLUMN contacts.wa_jid IS
  'WhatsApp Web phone-number JID (e.g. "15551230000@s.whatsapp.net"). '
  'Canonicalised; set from Baileys inbound messages.';
COMMENT ON COLUMN contacts.wa_lid IS
  'WhatsApp Web LID (e.g. "123456789012345@lid"). The privacy id WhatsApp '
  'uses for LID-addressed chats; unique per account when present.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_account_wa_jid
  ON contacts (account_id, wa_jid)
  WHERE wa_jid IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_account_wa_lid
  ON contacts (account_id, wa_lid)
  WHERE wa_lid IS NOT NULL;
