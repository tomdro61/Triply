/**
 * ResLab answered a create with its fast HTTP 500 "This property's system
 * seems down" (classifyReslabError, `propertyDown`), so the engine released
 * the payment as a definite no. Tell the team (one Discord line) and the
 * customer (one email) once — the 2026-12-04 plan, PR 2.
 *
 * Until PR 2 this answer was "maybe booked": the money stayed held, the row
 * went to `needs_reconciliation`, and the reconciliation alert pinged the team
 * and told the customer to wait. Releasing removed both signals, so this
 * module puts them back for this case (plan review 1, Medium).
 *
 * Rules (the same as reconciliation-alert.ts):
 *  - Fired only when the row's status TRANSITIONED to released_failed /
 *    refunded_failed (markTerminal's guard), so racing callers alert once. The
 *    customer email also carries a Resend idempotency key per PaymentIntent.
 *  - Scheduled after the response (`after()` → Vercel `waitUntil`); outside a
 *    request scope it runs inline. Never throws, never writes a row; each step
 *    is bounded, and a failed step is one Sentry report. The per-lot Sentry
 *    issue the engine raises first is the backstop.
 *  - What happened to the money comes from the engine's own release (it holds
 *    the PaymentIntent), so the email never claims a release that did not run.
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
import {
  bounded,
  formatLiteralDateTime,
  isIdempotencyConflict,
  plain,
  stripeUrl,
  type ReconciliationAlertRow,
} from "@/lib/booking/reconciliation-alert";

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
  /** The row as the terminal transition returned it. */
  row: ReconciliationAlertRow;
}

export interface PropertyDownAlertResult {
  team: boolean;
  customer: "sent" | "no_email" | "failed";
}

const DISCORD_USERNAME = "Triply Bookings";
const RED = 0xdc2626;
const AMBER = 0xd97706;
const DISCORD_MS = 4_000;
const EMAIL_MS = 4_000;
const ALERT_BUDGET_MS = 10_000;

function report(piId: string, step: string, error: unknown): void {
  const err = error instanceof Error ? error : new Error(String(error));
  capturePaymentError(new Error(`property-down alert: ${step} failed — ${err.message}`), {
    stripePaymentIntentId: piId,
    fingerprint: ["property-down-alert", step],
    ownDataOnly: true,
  });
}

function validEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.includes("@") ? v : null;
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

function siteBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "https://www.triplypro.com").replace(/\/$/, "");
}

function seconds(ms: number): string {
  return Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "an unknown time";
}

// ----------------------------------------------------------------- customer

/**
 * The customer email, or null when there is no address. Exported so a test (or
 * a preview for Tom) can render it without sending.
 */
export function buildPropertyDownEmail(
  input: PropertyDownAlertInput
): { to: string; subject: string; html: string; text: string } | null {
  const to = validEmail(input.row.customer?.email) ?? validEmail(input.fallbackEmail);
  if (!to) return null;
  const first = typeof input.row.customer?.firstName === "string" ? input.row.customer.firstName.trim() : "";
  const lot = typeof input.row.location_name === "string" ? input.row.location_name.trim() : "";
  const when = `${formatLiteralDateTime(input.row.from_date)} – ${formatLiteralDateTime(input.row.to_date)}`;
  const amount = figure(input);
  const refunded = input.money === "refunded";
  const code = airportCode(input.row);
  const searchUrl = code ? `${siteBase()}/search?airport=${encodeURIComponent(code)}` : `${siteBase()}/`;
  const searchLabel = code ? `Find parking at ${code}` : "Find parking";

  const subject = `We couldn't book ${lot || "your parking"} — ${refunded ? "your payment has been refunded" : "you have not been charged"}`;
  const moneyText = refunded
    ? `We've refunded your ${amount ? `${amount} ` : ""}payment in full. Refunds take 5–10 business days to appear on your statement.`
    : amount
      ? `You have not been charged. We've released the ${amount} hold on your card. If your bank still shows it as pending, it will drop off on its own. How quickly depends on your bank, usually a few days.`
      : "You have not been charged.";
  const moneyHtml = refunded
    ? escapeHtml(moneyText)
    : `<strong>You have not been charged.</strong>${escapeHtml(moneyText.slice("You have not been charged.".length))}`;
  const sorry = `We're sorry: we couldn't book ${lot || "your parking"} for ${when}. The lot's reservation system was down when we tried.`;

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1e293b;line-height:1.5;">
      <h2 style="font-family:Poppins,Arial,sans-serif;color:#1A1A2E;">We couldn't book your parking</h2>
      <p>${first ? `Hi ${escapeHtml(first)},` : "Hi,"}</p>
      <p>We're sorry: we couldn't book ${lot ? `<strong>${escapeHtml(lot)}</strong>` : "your parking"} for ${escapeHtml(when)}. The lot's reservation system was down when we tried.</p>
      <p>${moneyHtml}</p>
      <p>Your parking is <strong>not booked</strong>, so please book a different lot for this trip:</p>
      <p><a href="${escapeHtml(searchUrl)}" style="display:inline-block;background:#f87356;color:#ffffff;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:8px;">${escapeHtml(searchLabel)}</a></p>
      <p style="font-size:14px;color:#64748b;">Your reference: <code>${escapeHtml(input.stripePaymentIntentId)}</code><br>Quote it if you contact us at <a href="mailto:support@triplypro.com">support@triplypro.com</a>.</p>
      <p style="font-size:12px;color:#94a3b8;">Triply · triplypro.com</p>
    </div>`;
  const text = [
    first ? `Hi ${first},` : "Hi,",
    "",
    sorry,
    "",
    moneyText,
    "",
    `Your parking is not booked, so please book a different lot for this trip: ${searchUrl}`,
    "",
    `Your reference: ${input.stripePaymentIntentId}. Quote it if you contact us at support@triplypro.com.`,
    "",
    "Triply · triplypro.com",
  ].join("\n");
  return { to, subject, html, text };
}

async function emailCustomer(input: PropertyDownAlertInput): Promise<PropertyDownAlertResult["customer"]> {
  const email = buildPropertyDownEmail(input);
  if (!email) return "no_email";
  try {
    const { error } = await bounded(
      "customer email",
      EMAIL_MS,
      resend.emails.send(
        { from: FROM_EMAIL, to: email.to, subject: email.subject, html: email.html, text: email.text },
        { idempotencyKey: `property-down/customer/${input.stripePaymentIntentId}` }
      )
    );
    if (error) throw Object.assign(new Error(error.message), { name: (error as { name?: string }).name ?? "ResendError" });
    return "sent";
  } catch (error) {
    if (isIdempotencyConflict(error)) return "sent"; // the other caller sent it
    report(input.stripePaymentIntentId, "customer email", error);
    return "failed";
  }
}

// --------------------------------------------------------------------- team

export function propertyDownEmbed(input: PropertyDownAlertInput, customerEmailed: boolean): Embed {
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
  const emailed = customerEmailed ? "and emailed" : "— NOT emailed (no address on file; contact them from Stripe)";
  return {
    title: `${prefix}Lot ${lotId} refused a booking: system down`,
    description:
      `${where} · ${plain(formatLiteralDateTime(row.from_date), 40)} → ${plain(formatLiteralDateTime(row.to_date), 40)}\n` +
      `${money} ${emailed}. ResLab answered in ${seconds(input.elapsedMs)}.\n` +
      `If it repeats, hide the lot (one-line PR, like #224). [Open in Stripe](${stripeUrl(input.stripePaymentIntentId, live)})`,
    color: live ? RED : AMBER,
    fields: [],
    footer: { text: `${prefix}Triply · ResLab "system seems down" · ${live ? "production (live Stripe)" : "test mode (staging)"}` },
  };
}

async function postTeamDiscord(input: PropertyDownAlertInput, customerEmailed: boolean): Promise<boolean> {
  const webhookUrl = (process.env.DISCORD_BOOKING_ALERTS_WEBHOOK_URL ?? "").trim();
  if (!webhookUrl) {
    report(input.stripePaymentIntentId, "discord (no webhook)", new Error("DISCORD_BOOKING_ALERTS_WEBHOOK_URL is not set"));
    return false;
  }
  if (!isDiscordWebhookUrl(webhookUrl)) {
    // Never fetched: a malformed value could carry the token into a report.
    report(input.stripePaymentIntentId, "discord (not a webhook URL)", new Error("DISCORD_BOOKING_ALERTS_WEBHOOK_URL is not a Discord webhook URL"));
    return false;
  }
  const token = webhookUrl.split("?")[0].split("/").filter(Boolean).pop() ?? webhookUrl;
  const redact = (text: string) => text.split(webhookUrl).join("<webhook>").split(token).join("<token>");
  const live = isLive(input);
  try {
    const res = await postToDiscord(webhookUrl, propertyDownEmbed(input, customerEmailed), {
      remainingBudgetMs: 0,
      username: DISCORD_USERNAME,
      timeoutMs: DISCORD_MS,
      requireMessageId: true,
      ...(live ? { content: "@here", allowedMentions: { parse: ["everyone"] } } : {}),
    });
    if (res.kind === "posted") return true;
    report(input.stripePaymentIntentId, "discord", new Error(`${res.status ?? "no response"}: ${redact(res.body)}`));
    return false;
  } catch (error) {
    report(input.stripePaymentIntentId, "discord", new Error(redact(error instanceof Error ? error.message : String(error))));
    return false;
  }
}

// ---------------------------------------------------------------------- run

/** Never throws. Capped at ALERT_BUDGET_MS; the result reflects what finished. */
export async function alertPropertyDown(input: PropertyDownAlertInput): Promise<PropertyDownAlertResult> {
  const result: PropertyDownAlertResult = { team: false, customer: "failed" };
  try {
    await bounded(
      "whole alert",
      ALERT_BUDGET_MS,
      (async () => {
        // The team line says whether the customer is being emailed, so it is
        // decided from the address, not from the send's outcome (they run in
        // parallel; a failed send is its own Sentry report).
        const hasAddress = buildPropertyDownEmail(input) !== null;
        const [team, customer] = await Promise.allSettled([postTeamDiscord(input, hasAddress), emailCustomer(input)]);
        result.team = team.status === "fulfilled" && team.value;
        result.customer = customer.status === "fulfilled" ? customer.value : "failed";
      })()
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
