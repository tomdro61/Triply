/**
 * Reading ResLab's error answers. `minimumStayDays` decides whether a failed
 * price call is the lot's minimum-stay rule (left out, search not degraded)
 * or a real failure, so it must say "yes" only for the exact answer seen in
 * production and "no" for everything else.
 */
import { describe, it, expect } from "vitest";
import { ReslabError, __markReslabSignInFailureForTests } from "../client";
import { minimumStayDays, reslabMessage } from "../refusal";

/** What client.ts request() throws: the raw body after this prefix (also on the retry after a 401). */
const fromBody = (status: number, body: string) => new ReslabError(status, `API request failed: ${body}`);
/** The answer ResLab gave for YUL lot 434 on a 5-night stay (Nov 30, 2026). */
const SEEN = '{"errors":[],"message":"Minimum Booking Days is 7","status_code":400,"error_code":null,"extra_params":[]}';

describe("minimumStayDays", () => {
  it("reads the minimum from the exact answer seen in production", () => {
    expect(minimumStayDays(fromBody(400, SEEN))).toBe(7);
    expect(minimumStayDays(fromBody(400, SEEN.replace("is 7", "is 4")))).toBe(4);
  });

  it("is null for any other status, even with the same body", () => {
    for (const status of [401, 403, 404, 409, 422, 429, 500, 502]) expect(minimumStayDays(fromBody(status, SEEN))).toBeNull();
  });

  it("is null for another 400: other wording, field errors, HTML, or no body", () => {
    expect(minimumStayDays(fromBody(400, SEEN.replace("Minimum Booking Days is 7", "Please choose a date in the future")))).toBeNull();
    expect(minimumStayDays(fromBody(400, SEEN.replace("is 7", "is 7.")))).toBeNull();
    expect(minimumStayDays(fromBody(400, SEEN.replace("is 7", "is seven")))).toBeNull();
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

describe("reslabMessage (moved from Park & Stay unchanged)", () => {
  it("returns the JSON body's message, or the raw text, without the prefix", () => {
    expect(reslabMessage(fromBody(400, SEEN))).toBe("Minimum Booking Days is 7");
    expect(reslabMessage(fromBody(400, "plain text"))).toBe("plain text");
    expect(reslabMessage(fromBody(400, "x".repeat(400)))).toHaveLength(300);
  });
});
