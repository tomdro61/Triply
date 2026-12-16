import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import Cookies from "js-cookie";
import { getConsent, hasAnalyticsOptOut, isBannerDismissed, optOutAnalytics, dismissBanner } from "@/lib/cookies/consent";
import { CONSENT_COOKIE, hasAnalyticsOptOutFromCookie } from "@/lib/cookies/consent-server";
import { ATTR_STATE_COOKIE } from "@/lib/attribution/constants";
import { parseStateCookie } from "@/lib/attribution/capture";

// Pins the cookie format js-cookie reads and writes, so a js-cookie upgrade that
// changes it fails here. What depends on it:
// - The consent cookie js-cookie writes is read back on the server through Next's
//   request cookie parser (/api/attribution, src/lib/attribution/read-request.ts:
//   an opt-out drops click ids), and by the inline GA4 / Clarity start-up scripts
//   (src/lib/privacy/inline-analytics-scripts.ts, whose test uses the form pinned
//   here).
// - In the browser, the attribution capture reads `triply_attr_state`, which Next
//   writes, through js-cookie (it decides whether to POST at all).
// The suite runs in Node, so `document.cookie` is a small fake jar: reading gives
// "name=value; name2=value2", writing takes one "name=value; attr=..." string.

let jar: Map<string, string>;
let writes: string[];

beforeEach(() => {
  jar = new Map();
  writes = [];
  vi.stubGlobal("document", {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(s: string) {
      writes.push(s);
      const pair = s.split(";")[0];
      const i = pair.indexOf("=");
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("consent cookie written by js-cookie", () => {
  it("is stored with the JSON's quotes and commas percent-encoded, braces and colons kept", () => {
    optOutAnalytics();
    const raw = jar.get(CONSENT_COOKIE) ?? "";
    expect(raw).toMatch(
      /^\{%22dismissed%22:true%2C%22analyticsOptOut%22:true%2C%22timestamp%22:%22\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z%22\}$/
    );
  });

  it("carries path=/, a one-year expiry and SameSite=Lax; Secure only in production", () => {
    vi.stubEnv("NODE_ENV", "development");
    dismissBanner();
    const attrs = writes[0].split("; ").slice(1);
    expect(attrs).toContain("path=/");
    expect(attrs).toContain("sameSite=lax");
    expect(attrs).not.toContain("secure");
    const expires = attrs.find((a) => a.startsWith("expires="));
    const days = (Date.parse(String(expires).slice("expires=".length)) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThanOrEqual(365);

    vi.stubEnv("NODE_ENV", "production");
    dismissBanner();
    expect(writes[1].split("; ")).toContain("secure");
  });

  it("reads back on the client as the same object", () => {
    optOutAnalytics();
    expect(getConsent()).toMatchObject({ dismissed: true, analyticsOptOut: true });
    expect(hasAnalyticsOptOut()).toBe(true);
    expect(isBannerDismissed()).toBe(true);

    dismissBanner();
    expect(hasAnalyticsOptOut()).toBe(false);
  });

  it("reads back on the server (Next's cookie parser) as an opt-out", () => {
    optOutAnalytics();
    const req = new NextRequest("https://www.triplypro.com/api/attribution", {
      headers: { cookie: document.cookie },
    });
    expect(hasAnalyticsOptOutFromCookie(req.cookies.get(CONSENT_COOKIE)?.value)).toBe(true);

    dismissBanner();
    const req2 = new NextRequest("https://www.triplypro.com/api/attribution", {
      headers: { cookie: document.cookie },
    });
    expect(hasAnalyticsOptOutFromCookie(req2.cookies.get(CONSENT_COOKIE)?.value)).toBe(false);
  });

  it("an unreadable consent cookie counts as no choice made", () => {
    jar.set(CONSENT_COOKIE, "not-json");
    expect(getConsent()).toBeNull();
    expect(isBannerDismissed()).toBe(false);
  });
});

describe("attribution state cookie written by Next, read by js-cookie", () => {
  // The exact name=value Next puts in Set-Cookie, as the browser would store it.
  const storedByNext = (value: string): string => {
    const res = NextResponse.json({});
    res.cookies.set(ATTR_STATE_COOKIE, value, { path: "/", sameSite: "lax", httpOnly: false });
    const header = res.headers.get("set-cookie") ?? "";
    return header.split(";")[0].slice(ATTR_STATE_COOKIE.length + 1);
  };

  it.each([
    ["1|JFK", { present: true, apt: "JFK" }],
    ["1|", { present: true, apt: null }],
  ])("%s survives the round trip", (value, expected) => {
    jar.set(ATTR_STATE_COOKIE, storedByNext(value));
    const read = Cookies.get(ATTR_STATE_COOKIE);
    expect(read).toBe(value);
    expect(parseStateCookie(read)).toEqual(expected);
  });

  it("is stored percent-encoded (1%7CJFK)", () => {
    expect(storedByNext("1|JFK")).toBe("1%7CJFK");
  });

  it("with the name present twice, get(name) returns the first", () => {
    // The fake jar (a Map) cannot hold a name twice: give the raw header by hand.
    vi.stubGlobal("document", { cookie: `${ATTR_STATE_COOKIE}=1%7CJFK; other=x; ${ATTR_STATE_COOKIE}=1%7CEWR` });
    expect(Cookies.get(ATTR_STATE_COOKIE)).toBe("1|JFK");
  });
});
