/**
 * The Atlas Web Insight logo for emails: the white-wordmark lockup (same art as
 * the app sidebar, public/brand/atlas-logo-desktop-dark.png), trimmed and sized
 * for the green email header at 2x (342x104, shown at 171x52).
 *
 * It is ATTACHED to each email as an inline image (cid:) instead of being
 * hot-linked, so it shows even when no website hosts it and is not subject to
 * remote-image blocking of external URLs. These are the exact bytes of
 * public/brand/email-logo.png (a test checks they match); embedded so the mailer
 * never depends on the working directory or a deployed public/ folder.
 */
export const EMAIL_LOGO_CID = "webinsight-logo";
export const EMAIL_LOGO_FILENAME = "webinsight-logo.png";
/** Display size in the header (px). */
export const EMAIL_LOGO_WIDTH = 171;
export const EMAIL_LOGO_HEIGHT = 52;

export const EMAIL_LOGO_PNG_BASE64 =
  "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";
