/**
 * Structured per-send template parameter values, shared by every
 * provider. The WhatsApp Web (Baileys) renderer and the Cloud API send
 * components builder both consume the same shape, so the type lives in
 * this provider-neutral module.
 */
export interface SendTimeParams {
  /**
   * Values for the body variables, in `extractTemplateVariables` order:
   * {{1}}, {{2}}, … or named variables sorted by name.
   */
  body?: string[];
  /** Value for TEXT-header {{1}}, when the header has a variable. */
  headerText?: string;
  /** Override the template's static media URL for this send. */
  headerMediaUrl?: string;
  /**
   * Per-button overrides keyed by the button's index in the
   * template's `buttons` array. Used for URL buttons with a {{1}}
   * suffix and for COPY_CODE buttons whose example you want to
   * override at send time.
   */
  buttonParams?: Record<number, string>;
}
