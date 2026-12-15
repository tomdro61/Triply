import { ReslabError, isReslabSignInFailure } from "./client";

/**
 * ResLab's error answers, read from the ReslabError the client throws. Its
 * message is "API request failed: <raw response body>" (client.ts request(),
 * on the first call and on the retry after a 401), and the body is usually
 * JSON: {"errors":[],"message":"...","status_code":400,...}.
 */

const PREFIX = /^API request failed:\s*/;

/** The response body parsed as JSON, or null when it isn't JSON. */
function reslabBody(err: ReslabError): unknown {
  try {
    return JSON.parse(err.message.replace(PREFIX, ""));
  } catch {
    return null;
  }
}

/** Strip ResLab's "API request failed: " prefix and any JSON wrapper down to the human message. */
export function reslabMessage(err: ReslabError): string {
  const body = reslabBody(err);
  if (body && typeof body === "object" && "message" in body && typeof body.message === "string") {
    return body.message.slice(0, 300);
  }
  return err.message.replace(PREFIX, "").slice(0, 300);
}

const MINIMUM_STAY = /^Minimum Booking Days is ([1-9]\d{0,2})$/;

/**
 * The minimum stay, in days, that ResLab named when it refused a price;
 * otherwise null. Seen in production (Nov 30, 2026,
 * `notes/2026-11-30-reslab-400-probe.mjs`): HTTP 400 {"errors":[],"message":
 * "Minimum Booking Days is 7","status_code":400,"error_code":null,
 * "extra_params":[]} for YUL lot 434 ("is 4" for CVG lot 130).
 *
 * Deliberately narrow: a 400 whose JSON body carries exactly this message and
 * no field errors, never a sign-in failure. Anything else (a reworded message,
 * HTML, a timeout, a 5xx) is null, so the caller treats it as the failure it
 * was. Use `minimumStayRefusal` to also check the answer against the stay.
 */
export function minimumStayDays(err: unknown): number | null {
  if (!(err instanceof ReslabError) || err.statusCode !== 400 || isReslabSignInFailure(err)) return null;
  const body = reslabBody(err);
  if (!body || typeof body !== "object" || !("message" in body) || typeof body.message !== "string") return null;
  if ("errors" in body && !(Array.isArray(body.errors) && body.errors.length === 0)) return null;
  const m = MINIMUM_STAY.exec(body.message);
  return m ? Number(m[1]) : null;
}

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * The days ResLab bills for a pricing window: started 24-hour periods, so
 * 10:00 to 14:00 four days later is 5. Matches every answer in the Nov 30
 * probe (lot 434, minimum 7: 6 nights + 4 h priced, 4 and 5 nights + 4 h
 * refused; lot 130, minimum 4: same day and 1 night + 4 h refused, 4 nights
 * + 4 h priced). The strings are airport wall-clock times: both are read as
 * UTC only to measure the gap between them, never converted. null when either
 * string is not "YYYY-MM-DD HH:mm[:ss]" or the window is empty or reversed.
 */
export function billedDays(fromDate: string, toDate: string): number | null {
  const at = (s: string) => {
    const m = WALL_CLOCK.exec(s);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0) : null;
  };
  const from = at(fromDate);
  const to = at(toDate);
  if (from === null || to === null || to <= from) return null;
  return Math.ceil((to - from) / 86_400_000);
}

/**
 * The lot's minimum stay when ResLab refused the price because the window we
 * sent is shorter than that minimum; otherwise null. An answer that names a
 * minimum the window already meets (or a window we can't measure) is NOT a
 * refusal: it contradicts ResLab's own rule, so the caller counts it as a
 * failure rather than hide the lot from a result that would then be cached.
 */
export function minimumStayRefusal(err: unknown, window: { fromDate: string; toDate: string }): number | null {
  const minimum = minimumStayDays(err);
  if (minimum === null) return null;
  const days = billedDays(window.fromDate, window.toDate);
  return days !== null && days < minimum ? minimum : null;
}

/** "This property's system seems down…", with any apostrophe, any case. */
const PROPERTY_DOWN = /^this property['’‘ʼ`´]s system seems down/i;

/**
 * ResLab's catch-all for "the lot's own system raised an error" (the
 * 2026-12-04 plan, PR 2): HTTP 500, JSON body {"errors":[],"message":"This
 * property's system seems down at the moment, please try again later or choose
 * a different property.","status":500}. Six known creates got it (Oct 8
 * staging lot 428, Oct 22 Fox lot 362, Dec 1–3 lot 274) and none left a
 * reservation behind.
 *
 * Deliberately narrow, like minimumStayDays: a 500 whose JSON body carries this
 * message (leading whitespace ignored) and an EMPTY `errors` list, never a
 * sign-in failure. Anything else (another message, `errors` missing or not
 * empty, a 502/503, HTML) is false, so the caller keeps treating it as the
 * ambiguous 5xx it was. How fast ResLab answered is the caller's half of the
 * rule (create-booking.ts, PROPERTY_DOWN_MAX_MS).
 */
export function isPropertyDownRefusal(err: unknown): boolean {
  if (!(err instanceof ReslabError) || err.statusCode !== 500 || isReslabSignInFailure(err)) return false;
  const body = reslabBody(err);
  if (!body || typeof body !== "object" || !("message" in body) || typeof body.message !== "string") return false;
  if (!("errors" in body) || !Array.isArray(body.errors) || body.errors.length !== 0) return false;
  return PROPERTY_DOWN.test(body.message.trim());
}
