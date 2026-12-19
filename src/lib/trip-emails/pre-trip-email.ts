import { format } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { bookingKey } from "@/lib/confirmation/booking-key";
import { confirmationLink } from "@/lib/confirmation/confirmation-link";
import type { BuiltTripEmail } from "./ledger";
import { CANCEL_CUTOFF_HOURS, checkInInstantMs } from "@/lib/cancellation/eligibility";
import { SEND_FROM_LOCAL_TIME, type PreTripCandidate } from "./pre-trip-select";
import { addDays, appBase, escapeHtml, wallClockAt, withUtm } from "./shared";

/**
 * The pre-trip reminder: the evening before check-in. TRANSACTIONAL — it only
 * repeats what the booking row holds (lot name, the address we stored, the
 * check-in time as booked, the confirmation number) plus links to the booking
 * and to help. No offer, no "book again", so it carries no unsubscribe link.
 *
 * Never invents arrival, entry or shuttle instructions: the booking row holds
 * none, so the email has none. The address and directions link appear only
 * when bookings.location_address is set.
 *
 * Byte-stable per booking (the Resend idempotency key depends on it): every
 * value derives from the booking, never from "now".
 */

export const SUPPORT_EMAIL = "support@triplypro.com";

/** "2026-12-16 10:00" → "Wednesday, December 16 at 10:00 AM". Display only:
 *  the literal components are formatted in UTC (a zone with no DST), so the
 *  day and hour are printed exactly as booked, whatever the server's zone. */
export function displayCheckIn(wallClock: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(wallClock);
  if (!m) throw new Error(`displayCheckIn: not a wall clock: ${wallClock}`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return format(new TZDate(ms, "UTC"), "EEEE, MMMM d 'at' h:mm a");
}

/** The confirmation page with its signed booking key (no session needed) and
 *  the address: the confirmation email's own link (the one place allowed to
 *  build it — see lib/privacy recorded-url-params test), plus UTM. Throws when
 *  BOOKING_LINK_SIGNING_SECRET is missing (the cron refuses to start then), so
 *  a reminder never goes out with a link that only half works. */
export function preTripBookingUrl(c: PreTripCandidate): string {
  bookingKey(c.confirmationNumber);
  return withUtm(new URL(confirmationLink(c.confirmationNumber, c.email, { withKey: true })), "pre_trip", "view_booking");
}

/** "2026-12-16 10:00" → "10:00 AM" (display only, as displayCheckIn). */
function displayTime(wallClock: string): string {
  return displayCheckIn(wallClock).replace(/^.* at /, "");
}

/**
 * The cancellation sentence for the case the customer is in when the email
 * goes out (18:00 to midnight the evening before). Decided from the booking
 * alone, never from "now", so a retried send is byte-identical:
 * - self-cancel switched off (ENABLE_SELF_SERVE_CANCEL, the rollback lever),
 *   or no lot zone on the booking: self-cancel is unavailable → support;
 * - the online cutoff (CANCEL_CUTOFF_HOURS before check-in, at the lot) falls
 *   before the send window opens: it has closed for the whole evening;
 * - otherwise it closes during the evening: say at what time.
 */
export function cancelSentence(
  c: Pick<PreTripCandidate, "checkIn" | "cancelZone">,
  selfCancelEnabled: boolean = process.env.ENABLE_SELF_SERVE_CANCEL === "true"
): {
  kind: "support_only" | "closed" | "closes_tonight";
  text: string;
} {
  const zone = selfCancelEnabled ? c.cancelZone : null;
  const checkInMs = zone ? checkInInstantMs(c.checkIn, zone) : null;
  const windowStartMs = zone ? checkInInstantMs(`${addDays(c.checkIn.slice(0, 10), -1)} ${SEND_FROM_LOCAL_TIME}`, zone) : null;
  if (!zone || checkInMs === null || windowStartMs === null) {
    return {
      kind: "support_only",
      text: `Plans changed? Email ${SUPPORT_EMAIL} and we'll do what we can.`,
    };
  }
  const cutoffMs = checkInMs - CANCEL_CUTOFF_HOURS * 3_600_000;
  if (cutoffMs < windowStartMs) {
    return {
      kind: "closed",
      text: `Plans changed? Online cancellation closed ${CANCEL_CUTOFF_HOURS} hours before check-in. Email ${SUPPORT_EMAIL} and we'll do what we can.`,
    };
  }
  return {
    kind: "closes_tonight",
    // Worded to be true whenever it is read: the send can land after the
    // cutoff (a check-in at 18:00 has its cutoff at 18:00 tonight, the first
    // send is 18:05), so never "you can cancel until".
    text: `Plans changed? Online cancellation in My Reservations closes at ${displayTime(wallClockAt(cutoffMs, zone))} tonight, ${CANCEL_CUTOFF_HOURS} hours before check-in. After that, email ${SUPPORT_EMAIL} and we'll do what we can.`,
  };
}

export function directionsUrl(address: string): string {
  const url = new URL("https://www.google.com/maps/dir/");
  url.searchParams.set("api", "1");
  url.searchParams.set("destination", address);
  return url.toString();
}

export function buildPreTripEmail(c: PreTripCandidate): BuiltTripEmail {
  const lot = c.lotName;
  const when = displayCheckIn(c.checkIn);
  const bookingUrl = preTripBookingUrl(c);
  const reservationsUrl = withUtm(new URL("/reservations", appBase()), "pre_trip", "cancel");
  const helpUrl = withUtm(new URL("/help", appBase()), "pre_trip", "help");
  const mapsUrl = c.lotAddress ? directionsUrl(c.lotAddress) : null;

  // A check-in between 00:00 and 00:59 is "tomorrow" by date, but most people
  // read "tomorrow at 12:30 AM" as the NEXT night: say "tonight, just after
  // midnight" instead.
  const afterMidnight = c.checkIn.slice(11, 13) === "00";
  const subject = afterMidnight
    ? `Reminder: your parking at ${lot} starts tonight at ${displayTime(c.checkIn)}`
    : `Reminder: your parking at ${lot} is tomorrow`;
  const greeting = c.firstName ? `Hi ${c.firstName},` : "Hi,";
  const intro = afterMidnight
    ? `A quick reminder: your parking at ${lot} starts tonight, just after midnight (${when}).`
    : `A quick reminder: your parking at ${lot} starts tomorrow.`;
  const cancelCase = cancelSentence(c);
  const cancel = cancelCase.text;
  const footer = "You received this email because you have a parking reservation booked on triplypro.com.";

  const text = [
    greeting,
    "",
    intro,
    "",
    `Lot: ${lot}`,
    ...(c.lotAddress ? [`Address: ${c.lotAddress}`, `Directions: ${mapsUrl}`] : []),
    `Check-in: ${when}`,
    `Confirmation number: ${c.confirmationNumber}`,
    "",
    `View your booking: ${bookingUrl}`,
    "",
    cancel,
    ...(cancelCase.kind === "closes_tonight" ? [`My Reservations: ${reservationsUrl}`] : []),
    "",
    `Questions? Reply to this email, write to ${SUPPORT_EMAIL}, or visit ${helpUrl}`,
    "",
    footer,
  ].join("\n");

  // The same sentence with its two links (My Reservations only when it is
  // still open); escaped first, then the links put in.
  const supportLink = `<a href="mailto:${SUPPORT_EMAIL}" style="color: #f87356; text-decoration: none;">${SUPPORT_EMAIL}</a>`;
  const reservationsLink = `<a href="${escapeHtml(reservationsUrl)}" style="color: #f87356; text-decoration: none;">My Reservations</a>`;
  const cancelHtml = escapeHtml(cancel).replace(SUPPORT_EMAIL, supportLink).replace("My Reservations", reservationsLink);

  const row = (label: string, valueHtml: string) => `
            <tr>
              <td style="padding: 6px 12px 6px 0; color: #6b7280; font-size: 14px; vertical-align: top; white-space: nowrap;">${escapeHtml(label)}</td>
              <td style="padding: 6px 0; color: #111827; font-size: 14px; font-weight: 600;">${valueHtml}</td>
            </tr>`;
  const addressHtml =
    c.lotAddress && mapsUrl
      ? row(
          "Address",
          `${escapeHtml(c.lotAddress)}<br><a href="${escapeHtml(mapsUrl)}" style="color: #0369a1; font-weight: 600; text-decoration: none;">Get directions &rarr;</a>`
        )
      : "";

  const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
        <div style="background-color: #1A1A2E; padding: 32px 40px; text-align: center;">
          <h1 style="margin: 0; color: #f87356; font-size: 28px; font-weight: 700; letter-spacing: -0.5px;">Triply</h1>
          <p style="margin: 4px 0 0; color: #94a3b8; font-size: 13px;">Your Trip Simplified</p>
        </div>
        <div style="padding: 40px;">
          <p style="font-size: 15px; color: #374151; line-height: 1.6; margin: 0 0 12px;">${escapeHtml(greeting)}</p>
          <p style="font-size: 15px; color: #374151; line-height: 1.6; margin: 0 0 20px;">${escapeHtml(intro)}</p>
          <table role="presentation" style="border-collapse: collapse; margin: 0 0 24px;">${row("Lot", escapeHtml(lot))}${addressHtml}${row("Check-in", escapeHtml(when))}${row("Confirmation", escapeHtml(c.confirmationNumber))}
          </table>
          <div style="text-align: center; margin: 0 0 28px;">
            <a href="${escapeHtml(bookingUrl)}" style="background-color: #f87356; color: #ffffff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-weight: bold; font-size: 15px; display: inline-block;">View your booking</a>
          </div>
          <p style="font-size: 14px; color: #6b7280; line-height: 1.6; margin: 0;">
            ${cancelHtml}
          </p>
        </div>
        <div style="background-color: #f9fafb; padding: 24px 40px; border-top: 1px solid #e5e7eb; text-align: center;">
          <p style="margin: 0; color: #9ca3af; font-size: 12px; line-height: 1.6;">
            Questions? Reply to this email, write to <a href="mailto:${SUPPORT_EMAIL}" style="color: #f87356; text-decoration: none;">${SUPPORT_EMAIL}</a> or visit our <a href="${escapeHtml(helpUrl)}" style="color: #f87356; text-decoration: none;">Help Center</a>.<br>
            ${escapeHtml(footer)}
          </p>
        </div>
      </div>
    `;

  return { subject, html, text };
}
