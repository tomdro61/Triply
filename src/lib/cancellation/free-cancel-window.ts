import { isValidTimeZone, parseTime12Strict, zonedWallClock, zonedWallTimeToEpochMs } from "@/lib/utils/time";
import { deviceToday, leadDays } from "@/lib/analytics/checkout-funnel";
import { CANCEL_CUTOFF_HOURS } from "./eligibility";

/**
 * What to promise about cancellation before purchase, for a chosen check-in.
 *
 * Same rule as the server gate (eligibility.ts `isCancellable`): free online
 * cancellation while now is more than CANCEL_CUTOFF_HOURS before check-in, the
 * check-in read in the lot's time zone: the lot's own, which fulfilment stores on the
 * booking. Never the airport's instead: with no usable lot zone the gate refuses, so no
 * date may be promised. 24 real hours, so on a daylight-saving weekend the shown time
 * moves with the rule instead of assuming "same time the day before".
 * Display only: the server still decides every cancellation.
 *
 * Why: the slider said "Free Cancellation" for a check-in tomorrow, and the
 * checkout then dropped the line without saying cancellation was gone
 * (customer-army audit 2026-11-06, item 4).
 *
 * - "open": cancellable online; `until` is the cutoff ("Thu, Nov 19, 10:00 AM",
 *   lot-local) when the check-in time is known, else null.
 * - "closed": the cutoff has already passed.
 * - "unknown": no usable date or time zone, or no clock yet (the server render),
 *   so only the rule itself can be stated.
 */
export type FreeCancelWindow = { kind: "open"; until: string | null } | { kind: "closed" } | { kind: "unknown" };

const CUTOFF_MS = CANCEL_CUTOFF_HOURS * 60 * 60 * 1000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The check-in instant for display, the same on every device. The gate's own
 * `checkInInstantMs` resolves a daylight-saving night by the zone of the machine it runs
 * on (UTC on the server, the visitor's in a browser), so it isn't used here. Where the
 * two can differ (a check-in in the skipped spring hour) this one is earlier: the page
 * never promises longer than the server allows. Null for a date that doesn't exist.
 */
function displayInstantMs(date: string, minutes: number, timeZone: string): number | null {
  const real = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== date) return null;
  return zonedWallTimeToEpochMs(date, minutes * 60, timeZone);
}

/** "2026-11-19" + 36000 s → "Thu, Nov 19, 10:00 AM". */
function label(isoDate: string, secondsOfDay: number): string {
  const [y, mo, d] = isoDate.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  const min = Math.floor(secondsOfDay / 60);
  const h24 = Math.floor(min / 60);
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const time = `${h12}:${String(min % 60).padStart(2, "0")} ${h24 < 12 ? "AM" : "PM"}`;
  return `${weekday}, ${MONTHS[mo - 1]} ${d}, ${time}`;
}

export function freeCancelWindow(
  checkInDate: string | null | undefined,
  checkInTime: string | null | undefined,
  timeZone: string | null | undefined,
  now: Date | null
): FreeCancelWindow {
  // No clock: a dated cutoff could already be past, so only the rule is stated.
  if (!now) return { kind: "unknown" };
  if (!checkInDate || !/^\d{4}-\d{2}-\d{2}$/.test(checkInDate) || !isValidTimeZone(timeZone)) {
    return { kind: "unknown" };
  }
  const minutes = checkInTime ? parseTime12Strict(checkInTime) : null;

  if (minutes === null) {
    // No time yet: closed only when even the day's last slot (11:30 PM, the
    // last time-picker option) is inside the cutoff. Measured with the same
    // instant math, so a daylight-saving night can't close it early.
    const lastSlot = displayInstantMs(checkInDate, 23 * 60 + 30, timeZone);
    if (lastSlot === null) return { kind: "unknown" };
    if (now.getTime() >= lastSlot - CUTOFF_MS) return { kind: "closed" };
    return { kind: "open", until: null };
  }

  const instant = displayInstantMs(checkInDate, minutes, timeZone);
  if (instant === null) return { kind: "unknown" };
  const cutoff = instant - CUTOFF_MS;
  if (now.getTime() >= cutoff) return { kind: "closed" };
  const wall = zonedWallClock(timeZone, new Date(cutoff));
  return { kind: "open", until: label(wall.date, wall.secondsOfDay) };
}

/**
 * Whether checkout may show the plain "free cancellation up to 24 hours before
 * check-in" badge: two or more days out by the visitor's calendar, and the lot's
 * own clock agrees the cutoff hasn't passed. The calendar alone isn't enough: a
 * visitor in Hawaii late at night is "two days" from an East Coast check-in that is
 * 20 hours away. With no usable time zone the badge is hidden and the rule is shown.
 */
export function showFreeCancelBadge(leadDays: number | null, w: FreeCancelWindow): boolean {
  return (leadDays ?? 0) >= 2 && w.kind === "open";
}

/** The one line shown next to the price: same words on slider, lot page and checkout. */
export function freeCancelText(w: FreeCancelWindow): string {
  if (w.kind === "closed") return "Not cancellable online (check-in is under 24 hours away)";
  // True whatever the clock says, so it is safe when the zone is unknown.
  if (w.kind === "unknown") return "Online cancellation closes 24 hours before check-in";
  return w.until ? `Free cancellation until ${w.until} (lot time)` : "Free cancellation up to 24h before check-in";
}

export interface CheckoutCancelTerms {
  /** Show the plain "Free cancellation up to 24 hours before check-in" badge. */
  showFreeCancellation: boolean;
  /** Shown instead when the badge is hidden. */
  shortNoticeCancelText: string;
  /** Online cancellation is open now, so the page may say how to do it. */
  canCancelOnline: boolean;
}

/**
 * What checkout says about cancelling. When the badge is hidden, the text says what
 * applies instead, so the promise made on the search slider never just disappears.
 */
export function checkoutCancelTerms(args: {
  checkIn: string;
  checkInTime: string | null | undefined;
  timeZone: string | null | undefined;
  /** Park Guard is on offer for this lot, so its refund caveat applies. */
  parkGuardOffered: boolean;
  now: Date;
}): CheckoutCancelTerms {
  const w = freeCancelWindow(args.checkIn, args.checkInTime, args.timeZone, args.now);
  const text = freeCancelText(w);
  return {
    showFreeCancellation: showFreeCancelBadge(leadDays(args.checkIn, deviceToday(args.now)), w),
    // The caveat the full badge carries, whenever cancellation may still be open.
    shortNoticeCancelText:
      w.kind !== "closed" && args.parkGuardOffered
        ? `${text}. Park Guard protection plans are partly non-refundable.`
        : text,
    canCancelOnline: w.kind === "open",
  };
}
