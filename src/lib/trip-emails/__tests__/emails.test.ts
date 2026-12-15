import { describe, it, expect, afterEach } from "vitest";
import { buildPreTripEmail, displayCheckIn } from "../pre-trip-email";
import { buildNextTripEmail, verifyNextTripUnsubscribe } from "../next-trip-email";
import type { PreTripCandidate } from "../pre-trip-select";
import type { NextTripCandidate } from "../next-trip-select";

const SAVED_BOOKING_SECRET = process.env.BOOKING_LINK_SIGNING_SECRET;
const SAVED_WAITLIST_SECRET = process.env.WAITLIST_SIGNING_SECRET;
afterEach(() => {
  process.env.BOOKING_LINK_SIGNING_SECRET = SAVED_BOOKING_SECRET;
  process.env.WAITLIST_SIGNING_SECRET = SAVED_WAITLIST_SECRET;
});

const pre: PreTripCandidate = {
  bookingId: "00000000-0000-4000-8000-000000000001",
  email: "guest@example.com",
  firstName: "Sam",
  lotName: "Jet Parking EWR",
  lotAddress: "1 Main St, Newark, NJ 07114",
  confirmationNumber: "RL123456",
  checkIn: "2026-12-16 10:00",
};

const next: NextTripCandidate = {
  bookingId: "00000000-0000-4000-8000-000000000002",
  email: "guest@example.com",
  firstName: "Sam",
  airportCode: "EWR",
  airportCity: "Newark",
};

/** Anything that looks like a template hole or a leaked JS value. */
function expectNoHoles(s: string) {
  expect(s).not.toMatch(/\$\{|\{\{|\}\}|undefined|\bnull\b|NaN|\[object/);
}

function links(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
}

describe("pre-trip reminder email", () => {
  it("states only what the booking holds, with no holes", () => {
    process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
    const e = buildPreTripEmail(pre);
    expect(e.subject).toBe("Reminder: your parking at Jet Parking EWR is tomorrow");
    for (const s of [e.subject, e.html, e.text]) expectNoHoles(s);
    for (const s of [e.html, e.text]) {
      expect(s).toContain("Jet Parking EWR");
      expect(s).toContain("RL123456");
      expect(s).toContain("Wednesday, December 16 at 10:00 AM");
      expect(s).toContain("support@triplypro.com");
      expect(s).toContain("24 hours before check-in");
    }
    expect(e.text).toContain("1 Main St, Newark, NJ 07114");
    // Never invents arrival instructions.
    expect(e.html.toLowerCase()).not.toMatch(/shuttle|entrance|gate code|arrive \d/);
  });

  it("is transactional: no unsubscribe link or List-Unsubscribe header", () => {
    process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
    const e = buildPreTripEmail(pre);
    expect(e.headers).toBeUndefined();
    expect(e.html.toLowerCase()).not.toContain("unsubscribe");
  });

  it("links: the signed booking page, directions, My Reservations and help; UTM on every triplypro link", () => {
    process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
    const hrefs = links(buildPreTripEmail(pre).html);
    const booking = new URL(hrefs.find((h) => h.includes("/confirmation/"))!);
    expect(booking.pathname).toBe("/confirmation/RL123456");
    expect(booking.searchParams.get("booking_key")).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(booking.searchParams.get("email")).toBe("guest@example.com");
    expect(hrefs.some((h) => h.startsWith("https://www.google.com/maps/dir/") && h.includes("Newark"))).toBe(true);
    expect(hrefs.some((h) => h.includes("/reservations?"))).toBe(true);
    const ours = hrefs.filter((h) => h.startsWith("https://www.triplypro.com"));
    expect(ours.length).toBeGreaterThanOrEqual(3);
    for (const h of ours) {
      const u = new URL(h);
      expect(u.searchParams.get("utm_source")).toBe("triply");
      expect(u.searchParams.get("utm_medium")).toBe("email");
      expect(u.searchParams.get("utm_campaign")).toBe("pre_trip");
    }
  });

  it("without a stored address: no address line and no directions link", () => {
    process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
    const e = buildPreTripEmail({ ...pre, lotAddress: null });
    expectNoHoles(e.html);
    expect(e.html).not.toContain("google.com/maps");
    expect(e.text).not.toContain("Address:");
  });

  it("a generic greeting without a first name", () => {
    process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
    expect(buildPreTripEmail({ ...pre, firstName: null }).text.startsWith("Hi,\n")).toBe(true);
  });

  it("escapes HTML in stored values", () => {
    process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
    const e = buildPreTripEmail({ ...pre, lotName: "Lot <b>&</b>" });
    expect(e.html).toContain("Lot &lt;b&gt;&amp;&lt;/b&gt;");
  });

  it("is byte-stable for the same booking (the idempotency key depends on it)", () => {
    process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
    expect(buildPreTripEmail(pre)).toEqual(buildPreTripEmail(pre));
  });

  it("refuses to build without the booking link secret (the cron stops, nothing is sent)", () => {
    delete process.env.BOOKING_LINK_SIGNING_SECRET;
    expect(() => buildPreTripEmail(pre)).toThrow(/BOOKING_LINK_SIGNING_SECRET/);
  });

  it("displayCheckIn never shifts the day or hour", () => {
    expect(displayCheckIn("2026-12-31 23:45")).toBe("Thursday, December 31 at 11:45 PM");
    expect(displayCheckIn("2027-03-14 02:30")).toBe("Sunday, March 14 at 2:30 AM");
  });
});

describe("next-trip email", () => {
  it("subject, search link at the airport with UTM, no holes", () => {
    const e = buildNextTripEmail(next, { postalAddress: "88 Broadway, Revere, MA 02151" });
    expect(e.subject).toBe("Flying from EWR again?");
    for (const s of [e.subject, e.html, e.text]) expectNoHoles(s);
    const search = new URL(links(e.html).find((h) => h.includes("/search?"))!);
    expect(search.searchParams.get("airport")).toBe("EWR");
    for (const h of links(e.html).filter((x) => x.startsWith("https://www.triplypro.com") && !x.includes("/unsubscribe"))) {
      expect(new URL(h).searchParams.get("utm_campaign")).toBe("next_trip");
      expect(new URL(h).searchParams.get("utm_medium")).toBe("email");
      expect(new URL(h).searchParams.get("utm_source")).toBe("triply");
    }
  });

  it("carries the postal address and a working unsubscribe link + one-click headers", () => {
    const e = buildNextTripEmail(next, { postalAddress: "88 Broadway, Revere, MA 02151" });
    for (const s of [e.html, e.text]) expect(s).toContain("88 Broadway, Revere, MA 02151");
    const unsub = new URL(links(e.html).find((h) => h.includes("/api/trip-emails/unsubscribe"))!);
    expect(e.text).toContain(unsub.toString());
    expect(unsub.searchParams.get("id")).toBe(next.bookingId);
    expect(verifyNextTripUnsubscribe(next.bookingId, unsub.searchParams.get("token")!)).toBe(true);
    expect(verifyNextTripUnsubscribe("00000000-0000-4000-8000-000000000003", unsub.searchParams.get("token")!)).toBe(false);
    expect(e.headers).toEqual({
      "List-Unsubscribe": `<${unsub.toString()}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
  });

  it("refuses to build commercial mail without a postal address", () => {
    expect(() => buildNextTripEmail(next, { postalAddress: "  " })).toThrow(/postal address/);
  });

  it("refuses to build without the unsubscribe signing secret", () => {
    delete process.env.WAITLIST_SIGNING_SECRET;
    expect(() => buildNextTripEmail(next, { postalAddress: "88 Broadway" })).toThrow(/WAITLIST_SIGNING_SECRET/);
  });

  it("makes no promise: no discount, price or availability claim", () => {
    const e = buildNextTripEmail(next, { postalAddress: "88 Broadway" });
    expect(e.text.toLowerCase()).not.toMatch(/%|\$\d|discount|sold out|only \d|guarantee/);
  });
});
