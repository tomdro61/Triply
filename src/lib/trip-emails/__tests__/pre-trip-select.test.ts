import { describe, it, expect } from "vitest";
import { selectPreTripSends, type PreTripBookingRow } from "../pre-trip-select";
import type { TripLedgerRow } from "../ledger";

// 2026-12-15 18:30 in New York (EST, UTC-5).
const NOW = Date.parse("2026-12-15T23:30:00Z");

let n = 0;
function row(o: Partial<PreTripBookingRow> = {}): PreTripBookingRow {
  n++;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    status: "confirmed",
    cancelState: null,
    checkIn: "2026-12-16T10:00:00",
    createdAt: "2026-12-01T12:00:00Z",
    locationName: "Jet Parking EWR",
    locationAddress: "1 Main St, Newark, NJ",
    airportCode: "EWR",
    reslabLocationId: 10,
    locationTimezone: "America/New_York",
    livemode: true,
    confirmationNumber: "RL123456",
    email: "Guest@Example.com",
    firstName: "Sam",
    ...o,
  };
}

const live = { live: true };

describe("selectPreTripSends — timing", () => {
  it("sends from 18:00 lot-local the evening before check-in, lowercasing the address", () => {
    const r = row();
    const s = selectPreTripSends([r], [], NOW, live);
    expect(s.candidates).toEqual([
      expect.objectContaining({ bookingId: r.id, email: "guest@example.com", checkIn: "2026-12-16 10:00", confirmationNumber: "RL123456" }),
    ]);
  });

  it("not before 18:00 local", () => {
    const s = selectPreTripSends([row()], [], Date.parse("2026-12-15T22:59:00Z"), live);
    expect(s.candidates).toHaveLength(0);
    expect(s.skipped.notDueYet).toBe(1);
  });

  it("never on the check-in day itself (a missed evening is not sent late)", () => {
    const s = selectPreTripSends([row({ checkIn: "2026-12-16T20:00:00" })], [], Date.parse("2026-12-16T15:00:00Z"), live);
    expect(s.candidates).toHaveLength(0);
    expect(s.skipped.windowPassed).toBe(1);
  });

  it("uses the lot's own zone: 15:30 in Los Angeles is not yet due, 18:30 is", () => {
    const la = row({ airportCode: "LAX", locationTimezone: "America/Los_Angeles" });
    expect(selectPreTripSends([la], [], NOW, live).skipped.notDueYet).toBe(1);
    expect(selectPreTripSends([la], [], Date.parse("2026-12-16T02:30:00Z"), live).candidates).toHaveLength(1);
  });

  it("falls back to the airport's zone, and skips a lot whose zone is unknown", () => {
    expect(selectPreTripSends([row({ locationTimezone: null })], [], NOW, live).candidates).toHaveLength(1);
    const s = selectPreTripSends([row({ locationTimezone: null, airportCode: "RESLAB" })], [], NOW, live);
    expect(s.skipped.noTimezone).toBe(1);
  });

  it("a DST change between booking and check-in does not break the window", () => {
    // Check-in Sunday 14 March 2027 10:00 (clocks go forward at 02:00); 18:30 EST on the 13th.
    const r = row({ checkIn: "2027-03-14T10:00:00", createdAt: "2027-03-01T12:00:00Z" });
    expect(selectPreTripSends([r], [], Date.parse("2027-03-13T23:30:00Z"), live).candidates).toHaveLength(1);
  });

  it("refuses a malformed check-in", () => {
    const s = selectPreTripSends([row({ checkIn: "2026-12-32T10:00:00" })], [], NOW, live);
    expect(s.skipped.invalidCheckIn).toBe(1);
  });
});

describe("selectPreTripSends — booked late", () => {
  it("skips a booking made less than 24 h before check-in (lot-local)", () => {
    // 11:00 EST on the 15th for 10:00 on the 16th = 23 h.
    const s = selectPreTripSends([row({ createdAt: "2026-12-15T16:00:00Z" })], [], NOW, live);
    expect(s.skipped.bookedLate).toBe(1);
  });

  it("sends when booked exactly 24 h before", () => {
    expect(selectPreTripSends([row({ createdAt: "2026-12-15T15:00:00Z" })], [], NOW, live).candidates).toHaveLength(1);
  });

  it("skips a booking made within 6 h of the 18:00 window (no reminder right after the confirmation)", () => {
    // Check-in 23:00 on the 16th; booked 13:00 EST on the 15th = 34 h ahead, but 5 h before 18:00.
    const r = row({ checkIn: "2026-12-16T23:00:00", createdAt: "2026-12-15T18:00:00Z" });
    const s = selectPreTripSends([r], [], NOW, live);
    expect(s.candidates).toHaveLength(0);
    expect(s.skipped.bookedRecently).toBe(1);
  });

  it("sends when booked exactly 6 h before the window", () => {
    // 12:00 EST on the 15th.
    const r = row({ checkIn: "2026-12-16T23:00:00", createdAt: "2026-12-15T17:00:00Z" });
    expect(selectPreTripSends([r], [], NOW, live).candidates).toHaveLength(1);
  });

    it("skips when created_at is missing or unreadable (fail closed)", () => {
    const s = selectPreTripSends([row({ createdAt: null }), row({ createdAt: "garbage" })], [], NOW, live);
    expect(s.skipped.bookedLate).toBe(2);
  });
});

describe("selectPreTripSends — who is skipped", () => {
  it.each(["cancelled", "refunded", "disputed", "payment_failed", "completed"])("status %s", (status) => {
    const s = selectPreTripSends([row({ status })], [], NOW, live);
    expect(s.candidates).toHaveLength(0);
    expect(s.skipped.notConfirmed).toBe(1);
  });

  it("a booking mid-cancellation", () => {
    expect(selectPreTripSends([row({ cancelState: "claimed" })], [], NOW, live).skipped.cancelling).toBe(1);
  });

  it("a booking with a Stripe dispute on record", () => {
    const r = row();
    expect(selectPreTripSends([r], [], NOW, { live: true, disputedBookingIds: new Set([r.id]) }).skipped.disputed).toBe(1);
  });

  it("live run: skips test-mode bookings, takes live and pre-034 NULL ones", () => {
    const s = selectPreTripSends([row({ livemode: false }), row({ livemode: null }), row({ livemode: true })], [], NOW, live);
    expect(s.candidates).toHaveLength(2);
    expect(s.skipped.otherMode).toBe(1);
  });

  it("test run: only test-mode bookings", () => {
    const s = selectPreTripSends([row({ livemode: false }), row({ livemode: null }), row({ livemode: true })], [], NOW, { live: false });
    expect(s.candidates).toHaveLength(1);
    expect(s.skipped.otherMode).toBe(2);
  });

  it("our test lots, and rows with no usable email", () => {
    const s = selectPreTripSends([row({ reslabLocationId: 194 }), row({ email: "not-an-email" }), row({ email: null })], [], NOW, {
      live: true,
      testLocationIds: new Set([194]),
    });
    expect(s.skipped.testLot).toBe(1);
    expect(s.skipped.noEmail).toBe(2);
  });

  it("anything already in the ledger except a retry", () => {
    const rows = ["sent", "claimed", "failed", "unconfirmed", "retry"].map(() => row());
    const ledger: TripLedgerRow[] = ["sent", "claimed", "failed", "unconfirmed", "retry"].map((status, i) => ({
      bookingId: rows[i].id,
      kind: "pre_trip",
      status: status as TripLedgerRow["status"],
      email: "guest@example.com",
      createdAt: "2026-12-15T23:05:00Z",
      sentAt: null,
    }));
    const s = selectPreTripSends(rows, ledger, NOW, live);
    expect(s.skipped.alreadyHandled).toBe(4);
    expect(s.candidates.map((c) => c.bookingId)).toEqual([rows[4].id]);
  });

  it("a next-trip ledger row does not block the reminder", () => {
    const r = row();
    const ledger: TripLedgerRow[] = [
      { bookingId: r.id, kind: "next_trip", status: "sent", email: "guest@example.com", createdAt: "2026-12-01T00:00:00Z", sentAt: null },
    ];
    expect(selectPreTripSends([r], ledger, NOW, live).candidates).toHaveLength(1);
  });
});
