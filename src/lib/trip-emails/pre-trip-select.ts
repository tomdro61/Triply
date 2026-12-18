import type { TripLedgerRow } from "./ledger";
import { isValidTimeZone } from "@/lib/utils/time";
import { addDays, literalWallClock, lotZone, minutesBetween, normalizeEmail, wallClockAt } from "./shared";

/**
 * Picks the bookings the pre-trip reminder cron may email — PURE (no I/O).
 *
 * WHEN: from SEND_FROM_LOCAL_TIME on the evening before the check-in DATE, at
 * the lot (bookings.location_timezone, else the airport's zone), until local
 * midnight. The cron runs hourly, so each booking has ~6 chances; a booking
 * whose evening passed unsent is never emailed late (on the day of the trip).
 * A lot whose zone is unknown is skipped — we cannot say when "the evening
 * before" is there.
 *
 * Skipped: anything but a confirmed booking (cancelled, refunded, disputed,
 * payment_failed, completed), a booking mid-cancellation (cancel_state set),
 * one with a Stripe dispute on record, the OTHER mode than the deployment's
 * (staging and production share one database), our test lots, rows with no
 * usable email, a booking created less than MIN_LEAD_MINUTES before its
 * check-in or less than MIN_QUIET_BEFORE_WINDOW_MINUTES before the send window
 * opens (the confirmation email is still fresh), and anything already in
 * the ledger (a `retry` row is re-sent while the evening lasts; `claimed`,
 * `sent`, `failed` and `unconfirmed` never are).
 *
 * Transactional: no marketing opt-out applies (it carries no offer), so the
 * opt-out lists are not read for it.
 */

export const SEND_FROM_LOCAL_TIME = "18:00";
/** A booking made within this long of its check-in gets no reminder. */
export const MIN_LEAD_MINUTES = 24 * 60;
/** Nor one made within this long before 18:00 the evening before (or after it):
 *  no reminder right on the heels of the confirmation. */
export const MIN_QUIET_BEFORE_WINDOW_MINUTES = 6 * 60;

export interface PreTripBookingRow {
  id: string;
  /** bookings.status; NULL (no NOT NULL in 001) is never eligible. */
  status: string | null;
  cancelState: string | null;
  /** Raw bookings.check_in ("2026-12-16T10:00:00"), a lot-local wall clock. */
  checkIn: string;
  /** bookings.created_at, a real instant (TIMESTAMPTZ). */
  createdAt: string | null;
  locationName: string;
  locationAddress: string | null;
  airportCode: string | null;
  reslabLocationId: number | null;
  locationTimezone: string | null;
  livemode: boolean | null;
  confirmationNumber: string;
  email: string | null;
  firstName: string | null;
}

export interface PreTripCandidate {
  bookingId: string;
  email: string;
  firstName: string | null;
  lotName: string;
  lotAddress: string | null;
  confirmationNumber: string;
  /** "YYYY-MM-DD HH:mm", lot-local, exactly as booked. */
  checkIn: string;
  /** bookings.location_timezone when valid, else null: the zone self-cancel
   *  uses (src/lib/cancellation/eligibility.ts). Without it there is no
   *  online cancellation, so the email says to write to support. */
  cancelZone: string | null;
}

export interface PreTripSelectOptions {
  live: boolean;
  testLocationIds?: ReadonlySet<number>;
  disputedBookingIds?: ReadonlySet<string>;
}

export interface PreTripSelection {
  candidates: PreTripCandidate[];
  skipped: {
    notConfirmed: number;
    cancelling: number;
    disputed: number;
    otherMode: number;
    testLot: number;
    noEmail: number;
    noConfirmationNumber: number;
    invalidCheckIn: number;
    noTimezone: number;
    notDueYet: number;
    windowPassed: number;
    bookedLate: number;
    bookedRecently: number;
    alreadyHandled: number;
  };
}

export function selectPreTripSends(
  bookings: readonly PreTripBookingRow[],
  ledger: readonly TripLedgerRow[],
  nowMs: number,
  options: PreTripSelectOptions
): PreTripSelection {
  const skipped: PreTripSelection["skipped"] = {
    notConfirmed: 0,
    cancelling: 0,
    disputed: 0,
    otherMode: 0,
    testLot: 0,
    noEmail: 0,
    noConfirmationNumber: 0,
    invalidCheckIn: 0,
    noTimezone: 0,
    notDueYet: 0,
    windowPassed: 0,
    bookedLate: 0,
    bookedRecently: 0,
    alreadyHandled: 0,
  };
  const testLots = options.testLocationIds ?? new Set<number>();
  const disputed = options.disputedBookingIds ?? new Set<string>();
  const ledgerByBooking = new Map<string, TripLedgerRow>();
  for (const r of ledger) if (r.kind === "pre_trip") ledgerByBooking.set(r.bookingId, r);

  const candidates: PreTripCandidate[] = [];
  const ordered = [...bookings].sort((a, b) => (a.checkIn < b.checkIn ? -1 : a.checkIn > b.checkIn ? 1 : 0));
  for (const b of ordered) {
    if (b.status !== "confirmed") {
      skipped.notConfirmed++;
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
    const confirmationNumber = b.confirmationNumber.trim();
    if (!confirmationNumber) {
      skipped.noConfirmationNumber++;
      continue;
    }
    const checkIn = literalWallClock(b.checkIn);
    if (!checkIn) {
      skipped.invalidCheckIn++;
      continue;
    }
    const zone = lotZone(b.locationTimezone, b.airportCode);
    if (!zone) {
      skipped.noTimezone++;
      continue;
    }
    const localNow = wallClockAt(nowMs, zone);
    const dayBefore = addDays(checkIn.slice(0, 10), -1);
    const windowStart = `${dayBefore} ${SEND_FROM_LOCAL_TIME}`;
    if (localNow < windowStart) {
      skipped.notDueYet++;
      continue;
    }
    // Past the evening before (it is now the check-in day or later): never late.
    if (localNow.slice(0, 10) !== dayBefore) {
      skipped.windowPassed++;
      continue;
    }
    // Booked within MIN_LEAD_MINUTES of check-in: created_at (an instant) is
    // projected into the lot's zone and compared with the literal check-in.
    const createdMs = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
    const createdLocal = Number.isFinite(createdMs) ? wallClockAt(createdMs, zone) : null;
    if (!createdLocal || minutesBetween(createdLocal, checkIn) < MIN_LEAD_MINUTES) {
      skipped.bookedLate++;
      continue;
    }
    if (minutesBetween(createdLocal, windowStart) < MIN_QUIET_BEFORE_WINDOW_MINUTES) {
      skipped.bookedRecently++;
      continue;
    }
    const row = ledgerByBooking.get(b.id);
    if (row && row.status !== "retry") {
      skipped.alreadyHandled++;
      continue;
    }
    candidates.push({
      bookingId: b.id,
      email,
      firstName: b.firstName?.trim() || null,
      lotName: b.locationName.trim(),
      lotAddress: b.locationAddress?.trim() || null,
      confirmationNumber,
      checkIn,
      cancelZone: isValidTimeZone(b.locationTimezone) ? b.locationTimezone : null,
    });
  }
  return { candidates, skipped };
}
