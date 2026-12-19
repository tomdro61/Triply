import { signWaitlistId, verifyWaitlistToken } from "@/lib/waitlist/unsubscribe-token";
import type { BuiltTripEmail } from "./ledger";
import type { NextTripCandidate } from "./next-trip-select";
import { appBase, escapeHtml, withUtm } from "./shared";

/**
 * "Flying from {airport} again?" — 30 days after check-out, one button to a
 * search at that airport. COMMERCIAL mail, like the recovery and review
 * emails: the business postal address (CAN-SPAM), an unsubscribe link, and
 * List-Unsubscribe headers (one-click POST to /api/trip-emails/unsubscribe).
 * No discount, no price, no claim about availability — nothing we cannot stand
 * behind.
 *
 * Byte-stable per booking (the Resend idempotency key depends on it).
 */

/** Unsubscribe tokens reuse the waitlist HMAC (WAITLIST_SIGNING_SECRET), with
 *  a domain prefix so a token minted for a waitlist row or a recovery email can
 *  never verify here — the checkout-recovery pattern. Keyed on the booking id
 *  (stable across retries). A missing secret throws WaitlistConfigError. */
const DOMAIN = "next-trip:";

export function signNextTripUnsubscribe(bookingId: string): string {
  return signWaitlistId(`${DOMAIN}${bookingId.toLowerCase()}`);
}

export function verifyNextTripUnsubscribe(bookingId: string, token: string): boolean {
  return verifyWaitlistToken(`${DOMAIN}${bookingId.toLowerCase()}`, token);
}

export function nextTripUnsubscribeUrl(bookingId: string): string {
  const url = new URL("/api/trip-emails/unsubscribe", appBase());
  url.searchParams.set("id", bookingId.toLowerCase());
  url.searchParams.set("token", signNextTripUnsubscribe(bookingId));
  return url.toString();
}

/** The search page with the airport preselected (it picks default dates). */
export function nextTripSearchUrl(airportCode: string): string {
  const url = new URL("/search", appBase());
  url.searchParams.set("airport", airportCode);
  return withUtm(url, "next_trip", "search");
}

export interface NextTripFooter {
  postalAddress: string;
}

export function buildNextTripEmail(c: NextTripCandidate, footer: NextTripFooter): BuiltTripEmail {
  const postal = footer.postalAddress.trim();
  if (!postal) throw new Error("buildNextTripEmail: a postal address is required on commercial mail");
  const searchUrl = nextTripSearchUrl(c.airportCode);
  const helpUrl = withUtm(new URL("/help", appBase()), "next_trip", "help");
  const homeUrl = withUtm(new URL("/", appBase()), "next_trip", "footer");
  const unsubscribeUrl = nextTripUnsubscribeUrl(c.bookingId);

  const subject = `Flying from ${c.airportCode} again?`;
  const greeting = c.firstName ? `Hi ${c.firstName},` : "Hi,";
  const intro = `Thanks for parking with Triply at ${c.airportCode}. If you're flying from ${c.airportCity} again, you can compare parking and book in a couple of minutes.`;
  const button = `Find parking at ${c.airportCode}`;
  const why = "You're getting this because you booked parking on triplypro.com with this address.";

  const text = [
    greeting,
    "",
    intro,
    "",
    `${button}: ${searchUrl}`,
    "",
    `Questions? Reply to this email or visit ${helpUrl}`,
    "",
    why,
    `Triply · ${postal}`,
    `Unsubscribe: ${unsubscribeUrl}`,
  ].join("\n");

  const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
        <div style="background-color: #1A1A2E; padding: 32px 40px; text-align: center;">
          <h1 style="margin: 0; color: #f87356; font-size: 28px; font-weight: 700; letter-spacing: -0.5px;">Triply</h1>
          <p style="margin: 4px 0 0; color: #94a3b8; font-size: 13px;">Your Trip Simplified</p>
        </div>
        <div style="padding: 40px;">
          <h2 style="margin: 0 0 16px; color: #111827; font-size: 20px; font-weight: 700;">${escapeHtml(subject)}</h2>
          <p style="font-size: 15px; color: #374151; line-height: 1.6; margin: 0 0 12px;">${escapeHtml(greeting)}</p>
          <p style="font-size: 15px; color: #374151; line-height: 1.6; margin: 0 0 28px;">${escapeHtml(intro)}</p>
          <div style="text-align: center; margin: 0 0 8px;">
            <a href="${escapeHtml(searchUrl)}" style="background-color: #f87356; color: #ffffff; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-weight: bold; font-size: 16px; display: inline-block;">${escapeHtml(button)}</a>
          </div>
        </div>
        <div style="background-color: #f9fafb; padding: 24px 40px; border-top: 1px solid #e5e7eb; text-align: center;">
          <p style="margin: 0; color: #9ca3af; font-size: 12px; line-height: 1.6;">
            Questions? Reply to this email or visit our <a href="${escapeHtml(helpUrl)}" style="color: #f87356; text-decoration: none;">Help Center</a>.<br>
            ${escapeHtml(why)}<br>
            Triply · ${escapeHtml(postal)}<br>
            <a href="${escapeHtml(homeUrl)}" style="color: #f87356; text-decoration: none;">triplypro.com</a> ·
            <a href="${escapeHtml(unsubscribeUrl)}" style="color: #9ca3af; text-decoration: underline;">Unsubscribe</a>
          </p>
        </div>
      </div>
    `;

  return {
    subject,
    html,
    text,
    headers: {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}
