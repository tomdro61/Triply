/**
 * Stripe Client Configuration
 *
 * Server-side Stripe client for payment processing.
 */

import Stripe from "stripe";
import { termsStamp } from "@/lib/checkout/terms-acceptance";

if (!process.env.STRIPE_SECRET_KEY) {
  console.warn("Missing STRIPE_SECRET_KEY environment variable");
}

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
  apiVersion: "2026-01-28.clover",
  typescript: true,
});

/**
 * Break-glass rollback for the manual-capture model. Set to "true" in Vercel and
 * REDEPLOY to revert new PaymentIntents (card and Link) to immediate capture: it
 * is read once, when this module loads, so a running deployment keeps the value
 * it started with. The booking engine handles both models, so flipping this is
 * safe at any time; PaymentIntents already authorized under the other model
 * continue to work.
 */
const MANUAL_CAPTURE_DISABLED = process.env.DISABLE_MANUAL_CAPTURE === "true";

/**
 * The ONLY payment methods checkout offers — set in code, never left to the
 * Stripe Dashboard. The booking engine authorizes, books, then captures, which
 * is only safe for methods that confirm instantly (runbook § "only instant
 * methods"). Klarna and other buy-now-pay-later methods redirect away; bank
 * debits can sit `processing` for days. Tom turned those off in the Dashboard on
 * 2026-07-06, yet on 2026-10-13 production checkout offered Klarna and a "Bank"
 * tab again — `automatic_payment_methods` shows whatever the Dashboard has on,
 * so the toggle drifted with nothing to notice it.
 *
 * `card` includes Apple Pay and Google Pay (wallets are card payments). Adding
 * a method here needs a staging test of its whole flow first.
 *
 * NOT covered by this list: what LINK offers inside itself. Link turns on
 * "Pay later with Klarna" and Instant Bank Payments (the "Bank — $5 back" tab)
 * automatically; those are controlled ONLY in Dashboard → Settings → Link. That
 * is where the Klarna/Bank tabs seen on 2026-10-13 came from (the standalone
 * Klarna and ACH rows were already Disabled). Link payments confirm instantly
 * whatever funds them, so they are safe for authorize → book → capture; Klarna
 * on Link is switched off there by policy (runbook: no buy-now-pay-later). Link
 * supports manual capture for both its card and its bank option (Stripe docs,
 * read 2026-12-04).
 */
export const CHECKOUT_PAYMENT_METHOD_TYPES = ["card", "link"] as const;

/**
 * Create a PaymentIntent for a booking.
 *
 * PAYMENTS ARE AUTHORIZED, NOT CHARGED (Tom, 2026-12-02: "we never, ever, ever
 * accept payment until a reservation is made"), unless DISABLE_MANUAL_CAPTURE
 * is set (above). `capture_method: "manual"` on
 * each method in the allowlist puts the payment into `requires_capture` after
 * confirmation: the money is held but not taken, and it is only captured once a
 * ResLab reservation actually exists (see @/lib/booking/create-booking). If
 * anything fails before then — the lot sold out, ResLab rejected us, the
 * customer's browser died — the hold is cancelled and the customer is never
 * charged at all.
 *
 * Set per method. A method added to the allowlist gets NO hold unless it is
 * added here too; `payment-method-allowlist.test.ts` ("every method in the
 * allowlist is held") fails until it is.
 *   - `card`: also covers Apple Pay and Google Pay (`card.wallet`).
 *   - `link`: Link is its own method type, so the card option does not reach it.
 *     Until Link got manual capture (December 2026) it was captured at once:
 *     both live "paid, no reservation" cases (Oct 22 and Dec 1) were Link
 *     payments taken before ResLab answered. A Link PaymentIntent created before
 *     this change shipped can still reach the engine `succeeded`; its teardown is
 *     a refund, and the engine handles it.
 *
 * NOTE: with these options the PaymentIntent's TOP-LEVEL `capture_method` still
 * reads "automatic_async" even for a payment that lands in `requires_capture`.
 * Never branch on `pi.capture_method` — branch on `pi.status`.
 */
export async function createPaymentIntent(
  amount: number,
  metadata: Record<string, string>,
  /** The checkbox version the checkout rendered (client-sent, validated here). */
  renderedTermsVersion: unknown
) {
  // The validated stamp below is the ONLY way termsVersion gets onto a PI.
  const callerMetadata = Object.fromEntries(Object.entries(metadata).filter(([k]) => k !== "termsVersion"));
  return stripe.paymentIntents.create({
    amount: Math.round(amount * 100), // Convert to cents
    currency: "usd",
    payment_method_types: [...CHECKOUT_PAYMENT_METHOD_TYPES],
    ...(MANUAL_CAPTURE_DISABLED
      ? {}
      : {
          payment_method_options: {
            card: { capture_method: "manual" as const },
            link: { capture_method: "manual" as const },
          },
        }),
    // termsVersion: the checkbox wording the checkout rendered (Pay stays
    // disabled until it is ticked) — dispute evidence quotes it. Stamped only
    // for a known version (lib/checkout/terms-acceptance).
    metadata: { ...callerMetadata, ...termsStamp(renderedTermsVersion) },
  });
}

/**
 * Retrieve a PaymentIntent
 */
export async function getPaymentIntent(paymentIntentId: string) {
  return stripe.paymentIntents.retrieve(paymentIntentId);
}

/** A PaymentIntent with its charge expanded — for anything that must know what
 *  was ALREADY refunded (`latest_charge.amount_refunded`; there is no
 *  `pi.amount_refunded`). */
export async function getPaymentIntentWithCharge(paymentIntentId: string) {
  return stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
}

/**
 * Create a refund
 *
 * `idempotencyKey` MUST be reason-INDEPENDENT (key on the PaymentIntent alone).
 * Two callers detecting different failure reasons for the same PI — say one
 * seeing `sold_out` and another a ResLab 4xx — would otherwise issue two
 * refunds; the second throws "already refunded", which aborts that caller's
 * terminal DB transition and wedges the pending row in `processing` forever.
 */
export async function createRefund(
  paymentIntentId: string,
  amount?: number, // Amount in dollars, optional for full refund
  idempotencyKey?: string
) {
  return stripe.refunds.create(
    {
      payment_intent: paymentIntentId,
      amount: amount ? Math.round(amount * 100) : undefined,
    },
    idempotencyKey ? { idempotencyKey } : undefined
  );
}

/**
 * Create a refund from an amount already expressed in CENTS.
 *
 * The sibling `createRefund` takes DOLLARS and ×100s internally — passing a
 * cents value to it refunds 100× (a $103.07 refund becomes $10,307). This
 * variant passes `amountCents` straight to Stripe with NO conversion, so callers
 * that compute in cents (e.g. self-cancel `refund-math`) cannot hit that trap.
 *
 * `idempotencyKey` MUST be reason-independent (key on the PaymentIntent alone) —
 * see `createRefund` above for why.
 */
export async function createRefundCents(
  paymentIntentId: string,
  amountCents: number,
  idempotencyKey?: string
) {
  return stripe.refunds.create(
    {
      payment_intent: paymentIntentId,
      amount: amountCents, // already cents — NO * 100
    },
    idempotencyKey ? { idempotencyKey } : undefined
  );
}

/**
 * Capture a previously authorized PaymentIntent.
 *
 * Valid ONLY from status `requires_capture`. This is the moment the customer's
 * money actually moves — it must never run before a ResLab reservation exists.
 */
/**
 * `attempt` (direct lots, §10 F-4): Stripe replays a key's FIRST result for
 * 24 h, a 5xx included, so a bounded retry needs a fresh key per attempt.
 * Attempt 0 keeps the original key. Safe: a PaymentIntent captures once; a
 * second capture errors and the caller re-reads the PaymentIntent.
 */
export async function capturePaymentIntent(paymentIntentId: string, attempt = 0) {
  return stripe.paymentIntents.capture(paymentIntentId, undefined, {
    idempotencyKey: attempt > 0 ? `capture:${paymentIntentId}:${attempt}` : `capture:${paymentIntentId}`,
  });
}

/**
 * Cancel an authorized-but-uncaptured PaymentIntent, releasing the hold.
 *
 * INVALID on `processing` and `succeeded` — Stripe throws. Callers must branch
 * on the live PI status first; see `releasePayment` in @/lib/booking/create-booking.
 */
export async function cancelPaymentIntent(paymentIntentId: string) {
  return stripe.paymentIntents.cancel(paymentIntentId, {
    idempotencyKey: `cancel:${paymentIntentId}`,
  });
}

/**
 * Has any money been refunded on this PaymentIntent?
 *
 * Gate G1: a refund can succeed and the process then die before the terminal DB
 * write lands (Stripe and Postgres are not one transaction). The row stays
 * `processing`, a re-drive picks it up, and without this check we would book a
 * customer who has already been refunded — charged, refunded, then given an
 * unpaid reservation. ANY refund means the PI is permanently un-bookable.
 */
export type RefundState =
  /** A charge exists and carries a refund. Certain. Also true of a cancelled
   *  hold (Stripe refunds its uncaptured amount): check `pi.status` first. */
  | "refunded"
  /** No money has been returned. Certain. */
  | "none"
  /** We cannot tell. Callers must refuse to fulfil, but must NOT record a
   *  terminal status asserting money moved — that turns a transient unknown into
   *  a permanent lie about the customer's card. */
  | "unknown";

export function paymentIntentRefundState(pi: Stripe.PaymentIntent): RefundState {
  // safety-removed: the original `if (!charge || typeof charge === "string") return false`
  // WAS the defect. It made this gate fail OPEN — "cannot determine" was reported as
  // "no refund", so a refunded customer could be re-fulfilled, which is precisely
  // what gate G1 exists to prevent. Replaced by an explicit tri-state so callers
  // can refuse on "unknown" without asserting anything false about the money.
  // A hold that was CANCELLED (by us, by hand, or by expiry) reads "refunded"
  // below although no money moved: Stripe refunds the uncaptured amount on
  // cancel, so its charge reports `amount_refunded == amount`. createBooking
  // answers a `canceled` PaymentIntent before it relies on this (Step 1).
  if (!pi.latest_charge) {
    // No charge yet: only a PaymentIntent that was never confirmed
    // (`requires_payment_method`, `requires_confirmation`, `requires_action`,
    // or one cancelled before it was) — no money has moved, so "none" is a
    // fact, not an assumption. (`requires_capture` already has an uncaptured
    // charge with amount_refunded 0.) An earlier version treated the
    // pre-payment states as undeterminable and escalated a customer who was
    // simply mid-3-D-Secure.
    //
    // `succeeded` with no charge is the genuine anomaly: money moved but we
    // cannot see where. Fail CLOSED — blocking a fulfilment is recoverable,
    // booking a customer whose money was already returned is not.
    return pi.status === "succeeded" ? "unknown" : "none";
  }

  // Unexpanded. Reporting "none" here would silently open the gate, so callers
  // MUST retrieve with expand: ["latest_charge"] — enforce it loudly rather than
  // guess.
  if (typeof pi.latest_charge === "string") {
    throw new Error(
      `paymentIntentRefundState requires a PaymentIntent retrieved with expand:["latest_charge"] (got an unexpanded charge id on ${pi.id})`
    );
  }

  return (pi.latest_charge.amount_refunded ?? 0) > 0 ? "refunded" : "none";
}
