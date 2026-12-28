import { localWallClockAt } from "@/lib/reviews/select";
import type { TripLedgerRow } from "./ledger";
import { daysBetween, linkableAirport, literalWallClock, normalizeEmail } from "./shared";

/**
 * Picks the bookings the next-trip cron may email — PURE (no I/O).
 *
 * WHEN: the check-out DATE (lot-local, literal) is NEXT_TRIP_DAYS_AFTER to
 * NEXT_TRIP_MAX_DAYS_AFTER days before today at the lot (the daily run may
 * miss a few days; older trips are never emailed, which also keeps the launch
 * from emailing the whole back catalogue). "Today at the lot" uses the review
 * cron's clock (src/lib/reviews/select.ts): the lot's zone, else the airport's,
 * else the zone where it is earliest — late, never early.
 *
 * COMMERCIAL mail, so every opt-out we hold applies (`suppressed`).
 * Skipped: anything but a confirmed/completed booking (cancelled, refunded,
 * disputed, payment_failed), a booking mid-cancellation, one with a Stripe
 * dispute on record, the other mode, test lots, no usable email, opted-out
 * addresses (every opt-out list, and any address with a Stripe dispute on
 * record — the caller's `suppressed`), an airport we cannot link to or whose
 * search would show no lots now (`unsellableAirports`), an address with ANOTHER booking
 * whose check-in is on or after this trip's check-out date (a future trip, or
 * a trip taken since — that one's own email will follow), an address sent (or
 * claimed, failed, unconfirmed) a next-trip email for another booking in the
 * last CAP_DAYS days, and anything already in the ledger for this booking
 * except a `retry` row. One email per address per run.
 */

export const NEXT_TRIP_DAYS_AFTER = 30;
export const NEXT_TRIP_MAX_DAYS_AFTER = 33;
/** At most one next-trip email per address in this many days. */
export const CAP_DAYS = 90;

export const NEXT_TRIP_STATUSES: readonly string[] = ["confirmed", "completed"];

export interface NextTripBookingRow {
  id: string;
  /** bookings.status; NULL (no NOT NULL in 001) is never eligible. */
  status: string | null;
  cancelState: string | null;
  /** Raw bookings.check_out, a lot-local wall clock. */
  checkOut: string;
  airportCode: string | null;
  reslabLocationId: number | null;
  locationTimezone: string | null;
  livemode: boolean | null;
  email: string | null;
  firstName: string | null;
}

/** Another booking by some address: used for "has a later trip". */
export interface OtherTrip {
  bookingId: string;
  /** Lowercased. */
  email: string;
  /** Literal "YYYY-MM-DD" check-in date. */
  checkInDate: string;
}

export interface NextTripCandidate {
  bookingId: string;
  email: string;
  firstName: string | null;
  airportCode: string;
  airportCity: string;
}

export interface NextTripSelectOptions {
  live: boolean;
  testLocationIds?: ReadonlySet<number>;
  suppressed?: ReadonlySet<string>;
  disputedBookingIds?: ReadonlySet<string>;
  /** Airports whose search would show no lots right now (the Canadian lots
   *  while there is no live CAD rate): no email links there. */
  unsellableAirports?: ReadonlySet<string>;
}

export interface NextTripSelection {
  candidates: NextTripCandidate[];
  skipped: {
    notEligible: number;
    cancelling: number;
    disputed: number;
    otherMode: number;
    testLot: number;
    noEmail: number;
    optedOut: number;
    noAirport: number;
    unsellableAirport: number;
    invalidCheckout: number;
    notDue: number;
    tooOld: number;
    laterTrip: number;
    alreadyHandled: number;
    recentlyEmailed: number;
    sameAddress: number;
  };
}

export function selectNextTripSends(
  bookings: readonly NextTripBookingRow[],
  otherTrips: readonly OtherTrip[],
  ledger: readonly TripLedgerRow[],
  nowMs: number,
  options: NextTripSelectOptions
): NextTripSelection {
  const skipped: NextTripSelection["skipped"] = {
    notEligible: 0,
    cancelling: 0,
    disputed: 0,
    otherMode: 0,
    testLot: 0,
    noEmail: 0,
    optedOut: 0,
    noAirport: 0,
    unsellableAirport: 0,
    invalidCheckout: 0,
    notDue: 0,
    tooOld: 0,
    laterTrip: 0,
    alreadyHandled: 0,
    recentlyEmailed: 0,
    sameAddress: 0,
  };
  const testLots = options.testLocationIds ?? new Set<number>();
  const suppressed = options.suppressed ?? new Set<string>();
  const disputed = options.disputedBookingIds ?? new Set<string>();
  const capFromMs = nowMs - CAP_DAYS * 86_400_000;

  const nextTripRows = ledger.filter((r) => r.kind === "next_trip");
  const byBooking = new Map(nextTripRows.map((r) => [r.bookingId, r]));
  const tripsByEmail = new Map<string, OtherTrip[]>();
  for (const t of otherTrips) {
    const list = tripsByEmail.get(t.email) ?? [];
    list.push(t);
    tripsByEmail.set(t.email, list);
  }

  const candidates: NextTripCandidate[] = [];
  const addressesThisRun = new Set<string>();
  const ordered = [...bookings].sort((a, b) => (a.checkOut < b.checkOut ? -1 : a.checkOut > b.checkOut ? 1 : 0));
  for (const b of ordered) {
    if (b.status === null || !NEXT_TRIP_STATUSES.includes(b.status)) {
      skipped.notEligible++;
      continue;
    }
    if (b.cancelState !== null) {
      skipped.cancelling++;
      continue;
    }
    if (disputed.has(b.id)) {
      skipped.disputed++;
      continue;
    }
    if ((b.livemode !== false) !== options.live) {
      skipped.otherMode++;
      continue;
    }
    if (b.reslabLocationId !== null && testLots.has(b.reslabLocationId)) {
      skipped.testLot++;
      continue;
    }
    const email = normalizeEmail(b.email);
    if (!email) {
      skipped.noEmail++;
      continue;
    }
    if (suppressed.has(email)) {
      skipped.optedOut++;
      continue;
    }
    const airport = linkableAirport(b.airportCode);
    if (!airport) {
      skipped.noAirport++;
      continue;
    }
    if (options.unsellableAirports?.has(airport.code)) {
      skipped.unsellableAirport++;
      continue;
    }
    const checkout = literalWallClock(b.checkOut);
    if (!checkout) {
      skipped.invalidCheckout++;
      continue;
    }
    const checkoutDate = checkout.slice(0, 10);
    const today = localWallClockAt(nowMs, b.locationTimezone, b.airportCode).slice(0, 10);
    const daysSince = daysBetween(checkoutDate, today);
    if (daysSince < NEXT_TRIP_DAYS_AFTER) {
      skipped.notDue++;
      continue;
    }
    if (daysSince > NEXT_TRIP_MAX_DAYS_AFTER) {
      skipped.tooOld++;
      continue;
    }
    if ((tripsByEmail.get(email) ?? []).some((t) => t.bookingId !== b.id && t.checkInDate >= checkoutDate)) {
      skipped.laterTrip++;
      continue;
    }
    const own = byBooking.get(b.id);
    if (own && own.status !== "retry") {
      skipped.alreadyHandled++;
      continue;
    }
    const recent = nextTripRows.some((r) => {
      if (r.email !== email || r.bookingId === b.id) return false;
      const created = Date.parse(r.createdAt);
      // An unreadable timestamp counts as recent: never risk a second email.
      return !Number.isFinite(created) || created >= capFromMs;
    });
    if (recent) {
      skipped.recentlyEmailed++;
      continue;
    }
    if (addressesThisRun.has(email)) {
      skipped.sameAddress++;
      continue;
    }
    addressesThisRun.add(email);
    candidates.push({
      bookingId: b.id,
      email,
      firstName: b.firstName?.trim() || null,
      airportCode: airport.code,
      airportCity: airport.city,
    });
  }
  return { candidates, skipped };
}
