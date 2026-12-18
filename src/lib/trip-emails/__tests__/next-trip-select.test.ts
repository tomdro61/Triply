import { describe, it, expect } from "vitest";
import { selectNextTripSends, type NextTripBookingRow, type OtherTrip } from "../next-trip-select";
import type { TripLedgerRow } from "../ledger";

// 2026-12-15 10:00 in New York.
const NOW = Date.parse("2026-12-15T15:00:00Z");

let n = 0;
function row(o: Partial<NextTripBookingRow> = {}): NextTripBookingRow {
  n++;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    status: "completed",
    cancelState: null,
    checkOut: "2026-11-15T12:00:00",
    airportCode: "EWR",
    reslabLocationId: 10,
    locationTimezone: "America/New_York",
    livemode: true,
    email: `traveller${n}@example.com`,
    firstName: "Sam",
    ...o,
  };
}

function ledgerRow(o: Partial<TripLedgerRow>): TripLedgerRow {
  return {
    bookingId: "00000000-0000-4000-8000-999999999999",
    kind: "next_trip",
    status: "sent",
    email: "x@example.com",
    createdAt: "2026-12-01T15:00:00Z",
    sentAt: "2026-12-01T15:00:05Z",
    ...o,
  };
}

const live = { live: true };

describe("selectNextTripSends — window", () => {
  it("30 days after check-out: sends, with the airport and city", () => {
    const r = row();
    const s = selectNextTripSends([r], [], [], NOW, live);
    expect(s.candidates).toEqual([
      { bookingId: r.id, email: r.email, firstName: "Sam", airportCode: "EWR", airportCity: expect.any(String) },
    ]);
  });

  it("29 days: not yet; 33 days: still; 34 days: never (no back catalogue)", () => {
    const s = selectNextTripSends(
      [row({ checkOut: "2026-11-16T12:00:00" }), row({ checkOut: "2026-11-12T12:00:00" }), row({ checkOut: "2026-11-11T12:00:00" })],
      [],
      [],
      NOW,
      live
    );
    expect(s.skipped.notDue).toBe(1);
    expect(s.skipped.tooOld).toBe(1);
    expect(s.candidates).toHaveLength(1);
  });

  it("counts days in the lot's zone (just after midnight UTC is still the day before in Los Angeles)", () => {
    // 2026-12-15 07:30 UTC = 2026-12-14 23:30 in LA: 29 days after Nov 15.
    const r = row({ airportCode: "LAX", locationTimezone: "America/Los_Angeles" });
    expect(selectNextTripSends([r], [], [], Date.parse("2026-12-15T07:30:00Z"), live).skipped.notDue).toBe(1);
  });
});

describe("selectNextTripSends — who is skipped", () => {
  it.each(["cancelled", "refunded", "disputed", "payment_failed"])("status %s", (status) => {
    expect(selectNextTripSends([row({ status })], [], [], NOW, live).skipped.notEligible).toBe(1);
  });

  it("confirmed is sent like completed", () => {
    expect(selectNextTripSends([row({ status: "confirmed" })], [], [], NOW, live).candidates).toHaveLength(1);
  });

  it("mid-cancellation and disputed-on-record bookings", () => {
    const d = row();
    const s = selectNextTripSends([row({ cancelState: "claimed" }), d], [], [], NOW, { live: true, disputedBookingIds: new Set([d.id]) });
    expect(s.skipped.cancelling).toBe(1);
    expect(s.skipped.disputed).toBe(1);
  });

  it("every opt-out, matched case-insensitively", () => {
    const s = selectNextTripSends([row({ email: " Opted@Example.COM " })], [], [], NOW, {
      live: true,
      suppressed: new Set(["opted@example.com"]),
    });
    expect(s.skipped.optedOut).toBe(1);
    expect(s.candidates).toHaveLength(0);
  });

  it("an airport we cannot link to", () => {
    expect(selectNextTripSends([row({ airportCode: "RESLAB" }), row({ airportCode: null })], [], [], NOW, live).skipped.noAirport).toBe(2);
  });

  it("live vs test mode", () => {
    const rows = [row({ livemode: false }), row({ livemode: null }), row({ livemode: true })];
    expect(selectNextTripSends(rows, [], [], NOW, live).candidates).toHaveLength(2);
    expect(selectNextTripSends(rows, [], [], NOW, { live: false }).candidates).toHaveLength(1);
  });

  it("test lots", () => {
    expect(selectNextTripSends([row({ reslabLocationId: 195 })], [], [], NOW, { live: true, testLocationIds: new Set([195]) }).skipped.testLot).toBe(1);
  });
});

describe("selectNextTripSends — future trips", () => {
  it("skips an address with a future booking", () => {
    const r = row();
    const trips: OtherTrip[] = [{ bookingId: "other", email: r.email!, checkInDate: "2027-01-10" }];
    const s = selectNextTripSends([r], trips, [], NOW, live);
    expect(s.skipped.laterTrip).toBe(1);
  });

  it("skips an address that travelled again since (on or after this check-out)", () => {
    const r = row();
    const trips: OtherTrip[] = [{ bookingId: "other", email: r.email!, checkInDate: "2026-11-15" }];
    expect(selectNextTripSends([r], trips, [], NOW, live).skipped.laterTrip).toBe(1);
  });

  it("an earlier trip, or the booking itself, does not count", () => {
    const r = row();
    const trips: OtherTrip[] = [
      { bookingId: "older", email: r.email!, checkInDate: "2026-10-01" },
      { bookingId: r.id, email: r.email!, checkInDate: "2026-11-10" },
    ];
    expect(selectNextTripSends([r], trips, [], NOW, live).candidates).toHaveLength(1);
  });

  it("another address's future trip does not count", () => {
    const trips: OtherTrip[] = [{ bookingId: "other", email: "someone-else@example.com", checkInDate: "2027-01-10" }];
    expect(selectNextTripSends([row()], trips, [], NOW, live).candidates).toHaveLength(1);
  });
});

describe("selectNextTripSends — once per booking, once per 90 days per address", () => {
  it("anything already in the ledger for this booking except a retry", () => {
    const rows = ["sent", "claimed", "failed", "unconfirmed", "retry"].map(() => row());
    const ledger = rows.map((r, i) =>
      ledgerRow({ bookingId: r.id, email: r.email!, status: ["sent", "claimed", "failed", "unconfirmed", "retry"][i] as TripLedgerRow["status"] })
    );
    const s = selectNextTripSends(rows, [], ledger, NOW, live);
    expect(s.skipped.alreadyHandled).toBe(4);
    expect(s.candidates.map((c) => c.bookingId)).toEqual([rows[4].id]);
  });

  it("an address emailed for another booking within 90 days is skipped", () => {
    const r = row();
    const s = selectNextTripSends([r], [], [ledgerRow({ email: r.email!, createdAt: "2026-10-01T15:00:00Z" })], NOW, live);
    expect(s.skipped.recentlyEmailed).toBe(1);
  });

  it("even when that email failed or is unconfirmed (never risk a second)", () => {
    const a = row();
    const b = row();
    const s = selectNextTripSends(
      [a, b],
      [],
      [ledgerRow({ email: a.email!, status: "failed" }), ledgerRow({ bookingId: "00000000-0000-4000-8000-999999999998", email: b.email!, status: "unconfirmed" })],
      NOW,
      live
    );
    expect(s.skipped.recentlyEmailed).toBe(2);
  });

  it("an address last emailed more than 90 days ago is eligible again", () => {
    const r = row();
    expect(selectNextTripSends([r], [], [ledgerRow({ email: r.email!, createdAt: "2026-09-01T15:00:00Z" })], NOW, live).candidates).toHaveLength(1);
  });

  it("90-day boundary: emailed 89 days ago → skipped; 91 days ago → eligible", () => {
    const at = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
    const a = row();
    expect(selectNextTripSends([a], [], [ledgerRow({ email: a.email!, createdAt: at(89) })], NOW, live).skipped.recentlyEmailed).toBe(1);
    const b = row();
    expect(selectNextTripSends([b], [], [ledgerRow({ email: b.email!, createdAt: at(91) })], NOW, live).candidates).toHaveLength(1);
  });

  it("an airport whose search shows no lots now (no CAD rate) is skipped", () => {
    const s = selectNextTripSends([row({ airportCode: "YYZ" })], [], [], NOW, { live: true, unsellableAirports: new Set(["YYZ"]) });
    expect(s.candidates).toHaveLength(0);
    expect(s.skipped.unsellableAirport).toBe(1);
  });

  it("a pre-trip ledger row does not count toward the cap", () => {
    const r = row();
    expect(selectNextTripSends([r], [], [ledgerRow({ kind: "pre_trip", email: r.email! })], NOW, live).candidates).toHaveLength(1);
  });

  it("two due bookings for one address: one email", () => {
    const s = selectNextTripSends(
      [row({ email: "same@example.com" }), row({ email: "SAME@example.com", checkOut: "2026-11-14T09:00:00" })],
      [],
      [],
      NOW,
      live
    );
    expect(s.candidates).toHaveLength(1);
    expect(s.skipped.sameAddress).toBe(1);
  });
});
