/**
 * ResLab answered a create with its fast HTTP 500 "This property's system
 * seems down" (isPropertyDownRefusal), so the engine released the payment as a
 * definite no. Tell the customer (one email) and the team (one Discord line)
 * once — the 2026-12-04 plan, PR 2.
 *
 * Until PR 2 this answer was "maybe booked": the money stayed held, the row
 * went to `needs_reconciliation`, and the reconciliation alert pinged the team
 * and told the customer to wait. Releasing removed both signals, so this
 * module puts them back for this case.
 *
 * Rules:
 *  - Fired by the caller whose terminal write moved the row (or, when that
 *    write failed after the release, by the caller that released), so racing
 *    callers alert once. The customer email also carries a Resend idempotency
 *    key per PaymentIntent.
 *  - Scheduled after the response (`after()` → Vercel `waitUntil`); outside a
 *    request scope it runs inline. Never throws, never writes a row; each step
 *    is bounded.
 *  - The email goes FIRST and the Discord line says how it went (sent, failed,
 *    unconfirmed, no address): the team must never read "emailed" for a
 *    customer who was not.
 *  - The team is told on Discord only (unlike reconciliation-alert.ts there is
 *    no team-email fallback). Every failed step is its own Sentry issue PER
 *    PAYMENT, so a second incident is never folded into the first; the per-lot
 *    issue the engine raises first is the backstop.
 *  - What happened to the money comes from the engine's own release (it holds
 *    the PaymentIntent), not from reading Stripe again, so the email never
 *    claims a release that did not run.
 *  - Dates shown to the customer are the row's LITERAL airport-local strings,
 *    reformatted by string operations only. No Date math.
 *  - "[TEST]" and no @here for test-mode payments.
 */

import { after } from "next/server";
import { resend, FROM_EMAIL } from "@/lib/resend/client";
import { escapeHtml } from "@/lib/validation/schemas";
import { isDiscordWebhookUrl, postToDiscord } from "@/lib/digest/discord";
import type { Embed } from "@/lib/digest/render";
import { capturePaymentError } from "@/lib/sentry";
import { formatMoneyOnCard } from "@/lib/stripe/money-on-card";
import { BoundedTimeoutError, bounded } from "@/lib/utils/bounded";
import { siteConfig } from "@/config/site";
import { formatLiteralDateTime, isIdempotencyConflict, plain, stripeUrl, validEmail } from "./alert-helpers";
import type { ReconciliationAlertRow } from "./reconciliation-alert";

/** What the engine did with the money before this alert. */
export type PropertyDownMoney = "released" | "refunded" | "nothing";

export interface PropertyDownAlertInput {
  stripePaymentIntentId: string;
  /** The ResLab location id the booking was for. */
  lotId: number | string;
  money: PropertyDownMoney;
  /** The PaymentIntent's amount and currency (what was held or refunded). */
  amountCents: number;
  currency: string;
  /** A Canadian-dollar lot charged in US dollars: amounts read "US$". */
  usdLabel: boolean;
  /** How long ResLab took to answer, for the team line. */
  elapsedMs: number;
  /** The PaymentIntent's livemode, used when the row does not say. */
  livemode: boolean;
  /** The PaymentIntent's `metadata.customerEmail`, used when the row has none. */
  fallbackEmail: string | null;
  /** The row: as the terminal write returned it, or as it was claimed. */
  row: ReconciliationAlertRow;
}

/**
 * The customer email's outcome. `unconfirmed`: Resend did not answer in time,
 * so the email may or may not be out.
 */
export type PropertyDownCustomerOutcome = "sent" | "no_email" | "failed" | "unconfirmed";

export interface PropertyDownAlertResult {
  team: boolean;
  customer: PropertyDownCustomerOutcome;
}

interface PropertyDownEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

const DISCORD_USERNAME = "Triply Bookings";
const RED = 0xdc2626;
const AMBER = 0xd97706;
const EMAIL_MS = 4_000;
const DISCORD_MS = 4_000;
/** The two steps run one after the other: 4 s + 4 s, inside this. */
const ALERT_BUDGET_MS = 10_000;
const SUPPORT_EMAIL = siteConfig.contact.email;
const NOT_CHARGED = "You have not been charged.";

/** One Sentry issue per payment and step: a second incident is its own issue. */
function report(piId: string, step: string, error: unknown): void {
  const err = error instanceof Error ? error : new Error(String(error));
  capturePaymentError(new Error(`property-down alert: ${step} failed for ${piId} — ${err.message}`), {
    stripePaymentIntentId: piId,
    fingerprint: ["property-down-alert", step, piId],
    ownDataOnly: true,
  });
}

function isLive(input: PropertyDownAlertInput): boolean {
  return typeof input.row.livemode === "boolean" ? input.row.livemode : input.livemode;
}

function figure(input: PropertyDownAlertInput): string | null {
  if (input.money === "nothing" || !(input.amountCents > 0) || typeof input.currency !== "string" || !input.currency) return null;
  return formatMoneyOnCard({ kind: "hold", amountCents: input.amountCents, currency: input.currency, usdLabel: input.usdLabel });
}

/** A three-letter airport code we can link to; "RESLAB" and blanks are not. */
function airportCode(row: ReconciliationAlertRow): string | null {
  const code = (row.airport_code ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** "YYYY-MM-DD" from the row's literal "YYYY-MM-DD HH:mm:ss", by string slicing only. */
function literalDate(literal: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(literal.trim());
  return m ? m[1] : null;
}

function siteBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "https://www.triplypro.com").replace(/\/$/, "");
}

/** The search for this trip: the airport and the trip's own dates. */
function searchLink(row: ReconciliationAlertRow): { url: string; label: string } {
  const code = airportCode(row);
  if (!code) return { url: `${siteBase()}/`, label: "Find parking" };
  const params = new URLSearchParams({ airport: code });
  const checkin = literalDate(row.from_date);
  const checkout = literalDate(row.to_date);
  if (checkin && checkout) {
    params.set("checkin", checkin);
    params.set("checkout", checkout);
  }
  return { url: `${siteBase()}/search?${params.toString()}`, label: `Find parking at ${code}` };
}

function seconds(ms: number): string {
  return Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "an unknown time";
}

// ----------------------------------------------------------------- customer

/**
 * The customer email, or null when there is no address. Exported so a test (or
 * a preview for Tom) can render it without sending.
 */
export function buildPropertyDownEmail(input: PropertyDownAlertInput): PropertyDownEmail | null {
  const to = validEmail(input.row.customer?.email) ?? validEmail(input.fallbackEmail);
  if (!to) return null;
  const first = typeof input.row.customer?.firstName === "string" ? input.row.customer.firstName.trim() : "";
  const lot = typeof input.row.location_name === "string" ? input.row.location_name.trim() : "";
  const when = `${formatLiteralDateTime(input.row.from_date)} – ${formatLiteralDateTime(input.row.to_date)}`;
  const amount = figure(input);
  const refunded = input.money === "refunded";
  const search = searchLink(input.row);

  const subject = `We couldn't book ${lot || "your parking"} — ${refunded ? "your payment has been refunded" : "you have not been charged"}`;
  // The money paragraph: a lead (bold in the HTML) and the rest.
  const moneyLead = refunded ? "" : NOT_CHARGED;
  const moneyRest = refunded
    ? `We've refunded your ${amount ? `${amount} ` : ""}payment in full. Refunds take 5–10 business days to appear on your statement.`
    : amount
      ? ` We've released the ${amount} hold on your card. If your bank still shows it as pending, it will drop off on its own. How quickly depends on your bank, usually a few days.`
      : "";
  const moneyText = `${moneyLead}${moneyRest}`;
  const moneyHtml = `${moneyLead ? `<strong>${escapeHtml(moneyLead)}</strong>` : ""}${escapeHtml(moneyRest)}`;
  const sorry = `We're sorry: we couldn't book ${lot || "your parking"} for ${when}. The lot's reservation system was down when we tried.`;

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1e293b;line-height:1.5;">
      <h2 style="font-family:Poppins,Arial,sans-serif;color:#1A1A2E;">We couldn't book your parking</h2>
      <p>${first ? `Hi ${escapeHtml(first)},` : "Hi,"}</p>
      <p>We're sorry: we couldn't book ${lot ? `<strong>${escapeHtml(lot)}</strong>` : "your parking"} for ${escapeHtml(when)}. The lot's reservation system was down when we tried.</p>
      <p>${moneyHtml}</p>
      <p>Your parking is <strong>not booked</strong>, so please book a different lot for this trip:</p>
      <p><a href="${escapeHtml(search.url)}" style="display:inline-block;background:#f87356;color:#ffffff;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:8px;">${escapeHtml(search.label)}</a></p>
      <p style="font-size:14px;color:#64748b;">Your reference: <code>${escapeHtml(input.stripePaymentIntentId)}</code><br>Quote it if you contact us at <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}">${escapeHtml(SUPPORT_EMAIL)}</a>.</p>
      <p style="font-size:12px;color:#94a3b8;">Triply · triplypro.com</p>
    </div>`;
  const text = [
    first ? `Hi ${first},` : "Hi,",
    "",
    sorry,
    "",
    moneyText,
    "",
    `Your parking is not booked, so please book a different lot for this trip: ${search.url}`,
    "",
    `Your reference: ${input.stripePaymentIntentId}. Quote it if you contact us at ${SUPPORT_EMAIL}.`,
    "",
    "Triply · triplypro.com",
  ].join("\n");
  return { to, subject, html, text };
}

async function emailCustomer(piId: string, email: PropertyDownEmail | null): Promise<PropertyDownCustomerOutcome> {
  if (!email) return "no_email";
  try {
    const { error } = await bounded(
      resend.emails.send(
        // A reply reaches a person: FROM is the bookings@ sender.
        { from: FROM_EMAIL, to: email.to, replyTo: SUPPORT_EMAIL, subject: email.subject, html: email.html, text: email.text },
        { idempotencyKey: `property-down/customer/${piId}` }
      ),
      EMAIL_MS,
      "customer email"
    );
    if (error) throw Object.assign(new Error(error.message), { name: (error as { name?: string }).name ?? "ResendError" });
    return "sent";
  } catch (error) {
    if (isIdempotencyConflict(error)) return "sent"; // the other caller sent it
    report(piId, "customer email", error);
    return error instanceof BoundedTimeoutError ? "unconfirmed" : "failed";
  }
}

// --------------------------------------------------------------------- team

const CUSTOMER_LINE: Record<PropertyDownCustomerOutcome, string> = {
  sent: "and emailed",
  no_email: "— NOT emailed (no address on file): contact them from Stripe",
  failed: "— the customer email FAILED: contact them from Stripe",
  unconfirmed: "— the customer email did not confirm in time (it may still arrive): check Resend, then contact them from Stripe",
};

export function propertyDownEmbed(input: PropertyDownAlertInput, customer: PropertyDownCustomerOutcome): Embed {
  const live = isLive(input);
  const prefix = live ? "" : "[TEST] ";
  const { row } = input;
  const lotId = plain(String(input.lotId), 20);
  const where = row.location_name
    ? `${plain(row.location_name)}${row.airport_code ? ` (${plain(row.airport_code, 10)})` : ""}`
    : `lot ${lotId}`;
  const amount = figure(input);
  const money =
    input.money === "refunded"
      ? `Customer refunded${amount ? ` (${amount})` : ""}`
      : `Customer not charged${amount ? ` (${amount} hold released)` : ""}`;
  return {
    title: `${prefix}Lot ${lotId} refused a booking: system down`,
    description:
      `${where} · ${plain(formatLiteralDateTime(row.from_date), 40)} → ${plain(formatLiteralDateTime(row.to_date), 40)}\n` +
      `${money} ${CUSTOMER_LINE[customer]}. ResLab answered in ${seconds(input.elapsedMs)}.\n` +
      `If it repeats, hide the lot (one-line PR, like #224). [Open in Stripe](${stripeUrl(input.stripePaymentIntentId, live)})`,
    color: live ? RED : AMBER,
    fields: [],
    footer: { text: `${prefix}Triply · ResLab "system seems down" · ${live ? "production (live Stripe)" : "test mode (staging)"}` },
  };
}

async function postTeamDiscord(input: PropertyDownAlertInput, customer: PropertyDownCustomerOutcome): Promise<boolean> {
  const piId = input.stripePaymentIntentId;
  const webhookUrl = (process.env.DISCORD_BOOKING_ALERTS_WEBHOOK_URL ?? "").trim();
  if (!webhookUrl) {
    report(piId, "discord (no webhook)", new Error("DISCORD_BOOKING_ALERTS_WEBHOOK_URL is not set"));
    return false;
  }
  if (!isDiscordWebhookUrl(webhookUrl)) {
    // Never fetched: a malformed value could carry the token into a report.
    report(piId, "discord (not a webhook URL)", new Error("DISCORD_BOOKING_ALERTS_WEBHOOK_URL is not a Discord webhook URL"));
    return false;
  }
  const token = webhookUrl.split("?")[0].split("/").filter(Boolean).pop() ?? webhookUrl;
  const redact = (text: string) => text.split(webhookUrl).join("<webhook>").split(token).join("<token>");
  const live = isLive(input);
  try {
    const res = await postToDiscord(webhookUrl, propertyDownEmbed(input, customer), {
      remainingBudgetMs: 0,
      username: DISCORD_USERNAME,
      timeoutMs: DISCORD_MS,
      requireMessageId: true,
      ...(live ? { content: "@here", allowedMentions: { parse: ["everyone"] } } : {}),
    });
    if (res.kind === "posted") return true;
    report(piId, "discord", new Error(`${res.status ?? "no response"}: ${redact(res.body)}`));
    return false;
  } catch (error) {
    report(piId, "discord", new Error(redact(error instanceof Error ? error.message : String(error))));
    return false;
  }
}

// ---------------------------------------------------------------------- run

/**
 * Never throws. The email first, then the Discord line with its outcome; each
 * step's result is recorded as it finishes, so a run cut off by the budget
 * reports what had finished (an email still in flight reads `unconfirmed`).
 */
export async function alertPropertyDown(input: PropertyDownAlertInput): Promise<PropertyDownAlertResult> {
  const result: PropertyDownAlertResult = { team: false, customer: "unconfirmed" };
  try {
    await bounded(
      (async () => {
        result.customer = await emailCustomer(input.stripePaymentIntentId, buildPropertyDownEmail(input));
        result.team = await postTeamDiscord(input, result.customer);
      })(),
      ALERT_BUDGET_MS,
      "whole alert"
    );
  } catch (error) {
    report(input.stripePaymentIntentId, "whole alert", error);
  }
  return result;
}

/**
 * Run the alert after the response, so it never adds to the route's time
 * budget or delays the customer's answer. Outside a request scope (a script,
 * a test) `after` throws and the alert runs inline instead. Never throws.
 */
export async function schedulePropertyDownAlert(input: PropertyDownAlertInput): Promise<void> {
  try {
    after(() => alertPropertyDown(input));
    return;
  } catch {
    // not in a request scope — run it here
  }
  await alertPropertyDown(input);
}
