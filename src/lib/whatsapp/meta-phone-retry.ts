/**
 * Meta Cloud API sandbox recipient retry helper.
 *
 * Kept separate from `phone-utils.ts` so the shared phone-number
 * parsers and JID helpers stay provider-neutral: only the Cloud API
 * path retries on Meta's error #131030 ("recipient not in allowed
 * list").
 */

/**
 * Returns true when the Meta API error indicates the recipient
 * phone number isn't in the allowed list (sandbox restriction).
 * Detected via error code 131030 or the standard error text.
 */
export function isRecipientNotAllowedError(message: string): boolean {
  return /131030|not in allowed list|not in the allowed list/i.test(message)
}
