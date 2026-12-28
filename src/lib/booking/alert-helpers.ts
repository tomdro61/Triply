/**
 * Small formatting helpers shared by the booking alerts (reconciliation-alert.ts,
 * property-down-alert.ts). Pure functions, no imports: a test that mocks one
 * alert module cannot take these away from the other.
 */

/**
 * Free text as plain Discord text: markdown escaped so a name or a supplier
 * error can't become a link or a heading, whitespace collapsed, clipped.
 */
export function plain(text: string, max = 300): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const clipped = oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
  return clipped.replace(/([\\`*_~|>[\]()])/g, "\\$1").replace(/^([#-])/, "\\$1");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * "2026-11-11 07:00:00" → "Nov 11, 2026 at 7:00 AM". String operations only —
 * the value is the customer's literal airport-local wall-clock time and must
 * never pass through Date math. Anything that does not match is shown as-is.
 */
export function formatLiteralDateTime(literal: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(literal.trim());
  if (!m) return literal;
  const month = MONTHS[Number(m[2]) - 1];
  if (!month) return literal;
  const day = Number(m[3]);
  const hour24 = Number(m[4]);
  const minute = m[5];
  const suffix = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${month} ${day}, ${m[1]} at ${hour12}:${minute} ${suffix}`;
}

export function stripeUrl(piId: string, live: boolean): string {
  return `https://dashboard.stripe.com/${live ? "" : "test/"}payments/${encodeURIComponent(piId)}`;
}

/** Resend answers a repeated idempotency key with one of these: the OTHER
 *  caller sent this email. Not a failure, and never "customer NOT emailed". */
export function isIdempotencyConflict(error: unknown): boolean {
  const name = error && typeof error === "object" ? String((error as { name?: unknown }).name ?? "") : "";
  const message = error instanceof Error ? error.message : String(error);
  return /concurrent_idempotent_requests|invalid_idempotent_request|idempoten/i.test(`${name} ${message}`);
}

export function validEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.includes("@") ? v : null;
}
