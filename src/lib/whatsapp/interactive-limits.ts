/**
 * Provider-neutral limits for interactive messages (reply buttons and
 * lists).
 *
 * These started as Meta Cloud API caps (`meta-api.ts`), but they are
 * also the product's own validation contract: the inbox composer, quick
 * replies, Flow validation and stored `interactive_payload`s all enforce
 * them, and the WhatsApp Web (Baileys) renderer keeps the same bounds so
 * a payload that is valid for one provider stays valid for the other.
 *
 * Kept in its own dependency-free module so both provider adapters,
 * shared validation (`interactive.ts`) and client components can import
 * it without pulling in a provider SDK. `meta-api.ts` re-exports it so
 * existing imports keep working unchanged.
 *
 * See:
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const
