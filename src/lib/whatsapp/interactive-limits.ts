/**
 * Provider-neutral limits for interactive messages (reply buttons and
 * lists).
 *
 * These are the product's validation contract: the inbox composer, quick
 * replies, Flow validation and stored `interactive_payload`s all enforce
 * them, and the WhatsApp Web (Baileys) renderer keeps the same bounds.
 *
 * Kept in its own dependency-free module so shared validation
 * (`interactive.ts`), the renderer and client components can import it
 * without pulling in a provider SDK.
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
