/**
 * Reading ResLab's error answers. `minimumStayRefusal` decides whether a
 * failed price call is the lot's minimum-stay rule (left out, search not
 * degraded) or a real failure, so it must say "yes" only for ResLab's
 * minimum-stay message, and only when the window sent really is shorter than
 * the minimum it names. Everything else is null (a failure).
 */
import { describe, it, expect } from "vitest";
import { ReslabError, __markReslabSignInFailureForTests } from "../client";
import { billedDays, isPropertyDownRefusal, minimumStayDays, minimumStayRefusal, reslabMessage } from "../refusal";

/** What client.ts request() throws: the raw body after this prefix (also on the retry after a 401). */
const fromBody = (status: number, body: string) => new ReslabError(status, `API request failed: ${body}`);
/** The answer ResLab gave for YUL lot 434 on a 5-night stay (Nov 30, 2026). */
const SEEN = '{"errors":[],"message":"Minimum Booking Days is 7","status_code":400,"error_code":null,"extra_params":[]}';
const withMessage = (message: string) => fromBody(400, SEEN.replace("Minimum Booking Days is 7", message));

describe("minimumStayDays", () => {
  it("reads the minimum from the exact answer seen in production", () => {
    expect(minimumStayDays(fromBody(400, SEEN))).toBe(7);
    expect(minimumStayDays(withMessage("Minimum Booking Days is 4"))).toBe(4);
    expect(minimumStayDays(withMessage("Minimum Booking Days is 999"))).toBe(999);
  });

  it("is null for any other status, even with the same body", () => {
    for (const status of [401, 403, 404, 409, 422, 429, 500, 502]) expect(minimumStayDays(fromBody(status, SEEN))).toBeNull();
  });

  it("is null for another 400: other wording, field errors, HTML, or no body", () => {
    for (const message of [
      "Please choose a date in the future",
      "Minimum Booking Days is 7.",
      "Minimum Booking Days is seven",
      "Error: Minimum Booking Days is 7",
      "minimum booking days is 7",
      // A minimum of 0 contradicts itself; 4+ digits is not a stay rule.
      "Minimum Booking Days is 0",
      "Minimum Booking Days is 00",
      "Minimum Booking Days is 1000",
    ]) {
      expect(minimumStayDays(withMessage(message)), message).toBeNull();
    }
    expect(minimumStayDays(fromBody(400, SEEN.replace('"errors":[]', '"errors":{"to_date":["invalid"]}')))).toBeNull();
    expect(minimumStayDays(fromBody(400, SEEN.replace('"errors":[]', '"errors":["x"]')))).toBeNull();
    // The bare text (not JSON) is not enough.
    expect(minimumStayDays(fromBody(400, "Minimum Booking Days is 7"))).toBeNull();
    expect(minimumStayDays(fromBody(400, "<html>Bad Request</html>"))).toBeNull();
    expect(minimumStayDays(fromBody(400, ""))).toBeNull();
    expect(minimumStayDays(fromBody(400, "null"))).toBeNull();
  });

  it("a body with no `errors` field still counts (the message is what is read)", () => {
    expect(minimumStayDays(fromBody(400, '{"message":"Minimum Booking Days is 3"}'))).toBe(3);
  });

  it("is null for a sign-in failure, a timeout, a network error or anything that is not a ReslabError", () => {
    const signIn = fromBody(400, SEEN);
    __markReslabSignInFailureForTests(signIn);
    expect(minimumStayDays(signIn)).toBeNull();
    expect(minimumStayDays(new DOMException("aborted", "TimeoutError"))).toBeNull();
    expect(minimumStayDays(new TypeError("fetch failed"))).toBeNull();
    expect(minimumStayDays(new Error(`API request failed: ${SEEN}`))).toBeNull();
    expect(minimumStayDays(undefined)).toBeNull();
  });
});

describe("billedDays (started 24-hour periods of an airport wall-clock window)", () => {
  // Every case below is a window from the Nov 30 probe, with what ResLab did.
  it.each([
    ["2026-12-02 10:00:00", "2026-12-02 14:00:00", 1], // CVG 130 (min 4): refused
    ["2026-12-02 10:00:00", "2026-12-03 14:00:00", 2], // CVG 130 (min 4): refused
    ["2026-12-04 10:00:00", "2026-12-08 14:00:00", 5], // 434 (min 7): refused; CVG 130 (min 4): priced
    ["2026-12-04 10:00:00", "2026-12-10 14:00:00", 7], // 434 (min 7): priced
    ["2026-12-04 10:00:00", "2026-12-11 09:00:00", 7], // 434 (min 7): priced
    ["2026-12-04 10:00:00", "2026-12-11 10:00:00", 7], // 434 (min 7): priced
    ["2026-12-04 10:00:00", "2026-12-11 14:00:00", 8], // 434 (min 7): priced
  ])("%s to %s is %i", (from, to, days) => {
    expect(billedDays(from, to)).toBe(days);
  });

  it("crosses months, years and a DST change as plain wall-clock time", () => {
    expect(billedDays("2026-12-30 10:00:00", "2027-01-02 10:00:00")).toBe(3);
    expect(billedDays("2027-03-13 10:00:00", "2027-03-15 10:00:00")).toBe(2);
    expect(billedDays("2026-12-02 10:00", "2026-12-02 11:00")).toBe(1);
  });

  it("is null for an empty, reversed or unreadable window", () => {
    expect(billedDays("2026-12-02 10:00:00", "2026-12-02 10:00:00")).toBeNull();
    expect(billedDays("2026-12-05 10:00:00", "2026-12-02 10:00:00")).toBeNull();
    expect(billedDays("2026-12-02", "2026-12-05")).toBeNull();
    expect(billedDays("2026-12-02T10:00:00Z", "2026-12-05 10:00:00")).toBeNull();
    expect(billedDays("", "2026-12-05 10:00:00")).toBeNull();
  });
});

describe("minimumStayRefusal (the answer, checked against the window sent)", () => {
  const window = (from: string, to: string) => ({ fromDate: from, toDate: to });

  it("a window shorter than the minimum: a refusal, with the minimum", () => {
    expect(minimumStayRefusal(fromBody(400, SEEN), window("2026-12-04 10:00:00", "2026-12-08 14:00:00"))).toBe(7);
  });

  it("a window that already meets the minimum: not a refusal (it contradicts ResLab's rule)", () => {
    expect(minimumStayRefusal(fromBody(400, SEEN), window("2026-12-04 10:00:00", "2026-12-10 14:00:00"))).toBeNull();
    expect(minimumStayRefusal(fromBody(400, SEEN), window("2026-12-02 10:00:00", "2026-12-10 14:00:00"))).toBeNull();
  });

  it("a window that can't be measured: not a refusal", () => {
    expect(minimumStayRefusal(fromBody(400, SEEN), window("2026-12-04", "2026-12-08"))).toBeNull();
  });

  it("any other error: not a refusal, whatever the window", () => {
    expect(minimumStayRefusal(fromBody(500, SEEN), window("2026-12-04 10:00:00", "2026-12-05 14:00:00"))).toBeNull();
  });
});

describe("reslabMessage (moved from Park & Stay unchanged)", () => {
  it("returns the JSON body's message, or the raw text, without the prefix, at most 300 characters", () => {
    expect(reslabMessage(fromBody(400, SEEN))).toBe("Minimum Booking Days is 7");
    expect(reslabMessage(fromBody(400, "plain text"))).toBe("plain text");
    expect(reslabMessage(fromBody(400, "x".repeat(400)))).toHaveLength(300);
    expect(reslabMessage(fromBody(400, JSON.stringify({ message: "y".repeat(400) })))).toBe("y".repeat(300));
    // A JSON body with no string message falls back to the raw text.
    expect(reslabMessage(fromBody(400, '{"error":"x"}'))).toBe('{"error":"x"}');
  });
});

describe("isPropertyDownRefusal (ResLab's 'system seems down' 500)", () => {
  /** The body lot 274 returned on Dec 1, 2026. */
  const DOWN =
    '{"errors":[],"message":"This property\'s system seems down at the moment, please try again later or choose a different property.","status":500}';

  it("is true for the seen body, any apostrophe, any case, leading whitespace", () => {
    expect(isPropertyDownRefusal(fromBody(500, DOWN))).toBe(true);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace("property's", "property’s")))).toBe(true);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace("This property's system", "THIS PROPERTY'S SYSTEM")))).toBe(true);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace('"message":"', '"message":"  ')))).toBe(true);
  });

  it("is false for anything short of all of it", () => {
    expect(isPropertyDownRefusal(fromBody(502, DOWN))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(503, DOWN))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(400, DOWN))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace('"errors":[]', '"errors":["lot offline"]')))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace('"errors":[],', "")))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace('"errors":[]', '"errors":{}')))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace("This property's system seems down", "Server error")))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(500, DOWN.replace("This property's", "Sorry: this property's")))).toBe(false);
    expect(isPropertyDownRefusal(fromBody(500, "<html>500 Internal Server Error</html>"))).toBe(false);
    expect(isPropertyDownRefusal(new Error(DOWN))).toBe(false);
    expect(isPropertyDownRefusal(new DOMException("aborted", "TimeoutError"))).toBe(false);
  });

  it("is false for a sign-in failure, whatever its body", () => {
    const signIn = fromBody(500, DOWN);
    __markReslabSignInFailureForTests(signIn);
    expect(isPropertyDownRefusal(signIn)).toBe(false);
  });
});
