import { ReslabError, isReslabSignInFailure } from "./client";

/**
 * ResLab's error answers, read from the ReslabError the client throws. Its
 * message is "API request failed: <raw response body>" (client.ts request()),
 * and the body is usually JSON: {"errors":[],"message":"...","status_code":400,...}.
 */

/** Strip ResLab's "API request failed: " prefix and any JSON wrapper down to the human message. */
export function reslabMessage(err: ReslabError): string {
  const raw = err.message.replace(/^API request failed:\s*/, "");
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "message" in parsed && typeof parsed.message === "string") {
      return parsed.message.slice(0, 300);
    }
  } catch {
    // not JSON — use the text as is
  }
  return raw.slice(0, 300);
}

const MINIMUM_STAY = /^Minimum Booking Days is (\d{1,3})$/;

/**
 * The lot's minimum stay, in days, when ResLab refused a price because the stay
 * is shorter than the lot allows; otherwise null.
 *
 * Seen in production (Nov 30, 2026, `notes/2026-11-30-reslab-400-probe.mjs`):
 * HTTP 400 {"errors":[],"message":"Minimum Booking Days is 7","status_code":400,
 * "error_code":null,"extra_params":[]} for YUL lot 434 (and "is 4" for CVG 130).
 * The location's `minimum_booking_days` field does not predict it (lots with
 * 2 there still price a 4-hour stay), so the answer is read, never the field.
 *
 * Deliberately narrow: only a 400 whose JSON body is exactly this message with
 * no field errors. Anything else (a reworded message, HTML, a timeout, a 5xx,
 * a sign-in failure) is null, so the caller treats it as the failure it was.
 */
export function minimumStayDays(err: unknown): number | null {
  if (!(err instanceof ReslabError) || err.statusCode !== 400 || isReslabSignInFailure(err)) return null;
  let body: unknown;
  try {
    body = JSON.parse(err.message.replace(/^API request failed:\s*/, ""));
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || !("message" in body) || typeof body.message !== "string") return null;
  if ("errors" in body && !(Array.isArray(body.errors) && body.errors.length === 0)) return null;
  const m = MINIMUM_STAY.exec(body.message);
  return m ? Number(m[1]) : null;
}
