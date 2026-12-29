/**
 * createBooking — the single idempotent engine that turns a paid-for cart into
 * a booking, driven by four entry points:
 *
 *   1. the browser        (POST /api/reservations)
 *   2. the return page    (/checkout/complete, after a 3-D Secure or BNPL redirect)
 *   3. the Stripe webhook (the guarantee — fires even if the browser never comes back)
 *   4. the sweep cron     (/api/cron/sweep-pending-bookings — the caller of last resort)
 *
 * THE ORDER OF OPERATIONS IS THE WHOLE POINT.
 *
 *   before:  charge -> hope the browser survives -> create booking
 *   now:     stage the intent -> authorize -> create the ResLab reservation -> CAPTURE
 *
 * Money moves at capture (Step 10), and only after ResLab has confirmed a
 * reservation exists. Every earlier exit releases the authorization; the
 * customer is never charged for a booking that does not exist.
 *
 * For a DIRECT lot (4b-2) "reserve" is issuing and recording our own TRP-
 * number (`fulfilClaimedDirect`): there is no vendor call and so no ambiguous
 * path below.
 *
 * THE ONE ACCEPTED AMBIGUOUS PATH: ResLab's createReservation is a plain POST
 * with no idempotency key, so a timeout or a 5xx leaves us genuinely unable to
 * tell whether a reservation was created (one exception: ResLab's fast "system
 * seems down" 500 on a first attempt is a definite no, isPropertyDown). We must
 * not retry (that double-books) and we must not blindly release (we may owe
 * them for a real reservation). The same holds for a create whose outcome was
 * never recorded (the function was cut off mid-call, or the write of its result
 * failed): Step 6.5 holds that payment before ResLab is called again. Such
 * rows land in `needs_reconciliation` with the authorization left intact and a
 * loud alert, for manual ops recovery inside the hold window (a card hold lasts
 * about 7 days; Stripe publishes no figure for Link). This is a
 * vendor limitation, not a design choice — filing for a client-reference key is
 * the fix.
 */

import type Stripe from "stripe";
import * as Sentry from "@sentry/nextjs";
import { reslab, ReslabError } from "@/lib/reslab/client";
import type { ReslabReservation } from "@/lib/reslab/client";
import { createAdminClient } from "@/lib/supabase/server";
import {
  stripe,
  capturePaymentIntent,
  cancelPaymentIntent,
  createRefund,
  paymentIntentRefundState,
} from "@/lib/stripe/client";
import { capturePaymentError, captureBookingError } from "@/lib/sentry";
import {
  RECONCILIATION_ALERT_COLUMNS,
  scheduleReconciliationAlert,
  type ReconciliationAlertRow,
} from "./reconciliation-alert";
import { schedulePropertyDownAlert, type PropertyDownAlertInput, type PropertyDownMoney } from "./property-down-alert";
import { reservationSchema } from "@/lib/validation/schemas";
import { redactForDigest } from "@/lib/digest/redact";
import type { Attribution } from "@/lib/attribution/schema";
import {
  getProtectionPlan,
  isProtectionPlanCode,
  readProtectionMetadata,
  PROTECTION_PLANS,
  type ProtectionPlanCode,
} from "@/lib/parkguard/client";
import {
  createReslabReservation,
  persistBooking,
  appliedPromoDiscount,
  sendBookingEmails,
  buildReservationResponse,
  persistDirectBooking,
  sendDirectCustomerConfirmation,
  sendDirectAdminNotification,
  buildDirectReservationResponse,
  type AppliedPromo,
  type BookingPayload,
  type ChargedProtection,
  type DirectEmailPromo,
  type PgSyncStatus,
  type ReservationResponse,
} from "./fulfill";
import {
  chargedServiceFeeCents,
  checkStampAgainstCharge,
  readCheckoutFigures,
  readStampedDiscount,
  type CheckoutFigures,
  type CheckoutFiguresPresent,
  type StampRefusalCause,
} from "@/lib/promo/stamped-discount";
import { fromReslab, fromSnapshot, type DirectFulfilledReservation, type ReslabFulfilledReservation } from "./fulfilled-reservation";
import { readFxStamp, type FxRate, type FxStamp } from "@/lib/fx/cad-usd";
import { convertCost } from "@/lib/reslab/currency";
import { isPropertyDownRefusal } from "@/lib/reslab/refusal";
import { DIRECT_ENGINE_READY } from "@/lib/direct/flag";
import { issueConfirmationNumber } from "@/lib/direct/confirmation-number";
import { readDirectMetadataMoney, type DirectMetadataMoney } from "@/lib/direct/metadata-money";
import {
  directCartKey,
  directPayloadFromRow,
  directStaleness,
  type DirectBookingPayload,
} from "@/lib/direct/fulfilment";
import { sendLotBookingNotice, type LotBookingNoticeContent, type LotNoticeOutcome } from "@/lib/direct/lot-notice";
import { isOtherStripeMode } from "@/lib/cancellation/source-guard";
import { compareRequestWithPayment, comparePriceCheck, compareReservationWithPayment, noteUnstagedPayment } from "./payment-compare";
import { STALE_CLAIM_MS, heldByLiveFulfilment } from "./claim-freshness";

// =============================================================================
// Tunables — three DISTINCT durations. They are not interchangeable.
// =============================================================================

// STALE_CLAIM_MS (90 s, a `processing` claim older than this is presumed
// abandoned) lives in ./claim-freshness, shared with the Stripe webhook.

/** How long one cart identity is locked to a single PaymentIntent. Long enough
 *  to cover a 3-D Secure retry loop, short enough that a customer legitimately
 *  re-booking the same lot and dates later in the day isn't blocked. */
const CART_CLAIM_WINDOW_MS = 30 * 60_000;

/** A claim older than this is released regardless of what its owning
 *  PaymentIntent's row says. Absolute backstop against a cart being locked
 *  forever by a row that nothing will ever move to a terminal status. */
const CART_CLAIM_HARD_EXPIRY_MS = 7 * 24 * 60 * 60_000;

// =============================================================================
// Result types
// =============================================================================

export type BookingSource = "client" | "complete" | "webhook" | "sweep" | "dev";

export type CreateBookingResult =
  /** A reservation was created on this call. Emails were sent. */
  | {
      kind: "created";
      reservationNumber: string;
      reservation: ReservationResponse;
    }
  /** A booking already exists for this PaymentIntent. No side effects, no email. */
  | { kind: "already_exists"; reservationNumber: string }
  /** Another caller holds a fresh claim. Retry later. */
  | { kind: "in_progress" }
  /** PI is still settling; all side effects deferred to the webhook. */
  | { kind: "deferred" }
  /** Money was already returned to the customer. Never bookable again. */
  | { kind: "already_refunded" }
  /** Inventory disappeared between checkout and fulfilment. The hold was
   *  released: the customer was NOT charged (a refunded sold-out booking is
   *  `failed`, with the refund wording; see soldOutOutcome). */
  | { kind: "sold_out" }
  /** Another PaymentIntent already owns this cart. Payment released. */
  | { kind: "suspected_duplicate" }
  /**
   * MONEY MAY BE HELD OR TAKEN and booking state is unknown.
   *
   * `retryable` distinguishes the two very different causes:
   *  - true  — we could not READ our own state (a database fault). Nothing is
   *            known to be wrong with the booking; a later attempt may well
   *            succeed, so the webhook MUST ask Stripe to redeliver.
   *  - false — a genuine terminal ambiguity (a ResLab call that may or may not
   *            have created a reservation, an unknown capture result). Retrying
   *            cannot help and risks double-booking, so Stripe must stop.
   *
   * Getting this backwards disarms the whole guarantee: a two-second Supabase
   * blip during the webhook's only delivery would end the retry chain and leave
   * a charged customer with no booking.
   */
  | { kind: "needs_reconciliation"; reason: string; retryable: boolean }
  /** Definitive failure. The hold was cancelled or the payment refunded, and
   *  `userMessage` says which: routes show it as is and never add "not
   *  charged" of their own. */
  | { kind: "failed"; reason: string; userMessage: string };

/**
 * Should Stripe redeliver the webhook that produced this outcome?
 *
 * The SINGLE source of truth for the webhook's 503-vs-2xx contract, so the wire
 * behaviour can never drift from the `retryable` field. The `never` guard makes
 * adding a new CreateBookingResult variant a compile error here — previously the
 * webhook re-derived this rule inline with no such guard, so a new variant would
 * silently fall through to "don't redeliver" and could strand a charged customer.
 * (The sweep is a cron, not a Stripe-delivered webhook, so it doesn't use this —
 * it keeps its own outcome tally.)
 */
export function shouldStripeRedeliver(outcome: CreateBookingResult): boolean {
  switch (outcome.kind) {
    // Someone else holds the claim, or the PI is still settling — a later
    // delivery finishes the job.
    case "in_progress":
    case "deferred":
      return true;
    // Only a DB-fault ambiguity is worth retrying; a genuine terminal ambiguity
    // (ResLab may-or-may-not-exist, unknown capture) must NOT be redelivered —
    // retrying those double-books.
    case "needs_reconciliation":
      return outcome.retryable;
    case "created":
    case "already_exists":
    case "already_refunded":
    case "sold_out":
    case "suspected_duplicate":
    case "failed":
      return false;
    default: {
      const _exhaustive: never = outcome;
      return false;
    }
  }
}

/** The PaymentIntent is not in a state that permits fulfilment. */
export class PaymentNotConfirmedError extends Error {
  constructor(public readonly piStatus: string) {
    super(`PaymentIntent status is ${piStatus}, expected an authorized state`);
    this.name = "PaymentNotConfirmedError";
  }
}

export interface CreateBookingInput {
  source: BookingSource;
  stripePaymentIntentId: string | null;
  /** Present for the client path. Omitted by the webhook and return page, which
   *  load the payload from the durable pending row instead. */
  payload?: BookingPayload;
  /** Marketing attribution read from the first-party cookie by the route
   *  handler. Threaded as its OWN field, never inside `payload`:
   *  payloadFromPendingRow re-validates through reservationSchema, which strips
   *  unknown keys, so anything riding in the payload would be lost on every
   *  webhook / return-page / sweep fulfilment. The pending row is the primary
   *  source; this is the fallback for a row staged by an older bundle. */
  attribution?: Attribution | null;
}

// =============================================================================
// ResLab error classification — the single most consequential branch here
// =============================================================================

type ReslabFailure =
  /** ResLab definitively rejected. Nothing was created. Safe to release money.
   *  `detail` is the rejection body (truncated) for `last_error` + Sentry — a
   *  bare "Validation error" told nobody WHICH field the lot wanted. */
  | { definitive: true; propertyDown: false; userMessage: string; soldOut: boolean; detail: string | null }
  /** The fast "system seems down" 500 (isPropertyDown). Carries no customer
   *  message: what the customer and the row are told depends on what the
   *  release did, so both are chosen after it. */
  | { definitive: true; propertyDown: true; soldOut: false; detail: string }
  /** A timeout, a 429, an unknown error, or any 5xx except the fast "system
   *  seems down" 500. A reservation MAY exist. Never retry, never blind-release. */
  | { definitive: false; userMessage: string; soldOut: false };

/**
 * A create ResLab answered faster than this, with the "system seems down" 500,
 * is a definite no; slower, it stays "maybe booked". The one risky shape is a
 * lot's system that accepts the booking and then fails to answer in time. The
 * only timed case answered in 0.7 s (Dec 1, lot 274); the others were not
 * timed, so 5 s is a safety margin, not a measured spread. Every release
 * records the real time (last_error, Sentry, the Discord line).
 */
export const PROPERTY_DOWN_MAX_MS = 5_000;

/**
 * ResLab's "This property's system seems down" 500 (isPropertyDownRefusal, in
 * reslab/refusal.ts: six known creates got it and none left a reservation
 * behind), answered fast, on the FIRST attempt for this payment. All must hold;
 * anything else stays ambiguous, because releasing money for a reservation
 * that did commit is the loss this whole path exists to avoid. Tom accepted
 * the remaining risk on Dec 4, 2026 (ResLab never answered the question).
 *
 * The first-attempt condition lives in the re-drive guard (fulfilClaimed,
 * Step 6.5): a row whose earlier create never recorded an outcome is held for a
 * person before ResLab is called again, so every create reaching this is the
 * payment's first.
 */
function isPropertyDown(error: unknown, elapsedMs: number): boolean {
  // NaN (an unmeasured call) fails this comparison too: it stays ambiguous.
  if (!(elapsedMs >= 0 && elapsedMs < PROPERTY_DOWN_MAX_MS)) return false;
  return isPropertyDownRefusal(error);
}

function classifyReslabError(error: unknown, elapsedMs: number): ReslabFailure {
  // An AbortError from our own create timeout (RESLAB_CREATE_TIMEOUT_MS, 30 s)
  // is the ambiguous case that created the yb3246 orphan: we stopped listening,
  // but ResLab may well have committed the reservation. It is NOT a ReslabError,
  // so it must be caught explicitly — before the rehaul it fell through to a
  // generic 500.
  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    return {
      definitive: false,
      soldOut: false,
      userMessage:
        "We're confirming your reservation with the parking facility. Our team will email you shortly — please don't rebook.",
    };
  }

  if (error instanceof ReslabError) {
    // 4xx (except 429) means ResLab understood us and said no. Nothing exists.
    if (
      error.statusCode >= 400 &&
      error.statusCode < 500 &&
      error.statusCode !== 429
    ) {
      let userMessage =
        "This parking option is no longer available. Please choose a different option.";
      let soldOut = error.statusCode === 409;
      const raw = error.message.replace("API request failed: ", "");
      // `detail` is stored in last_error and sent to Sentry. It carries the
      // (redacted) headline text and the NAMES of the fields ResLab objected
      // to. The raw body can echo the submitted email/plate/phone, so it goes
      // through redactForDigest() — the field-name list stays as-is because
      // it is the diagnostic. A non-JSON body (WAF/HTML page) is capped hard
      // and stripped of tags.
      // Bound the input BEFORE the redaction regexes run (a WAF/HTML page can be
      // several KB and this sits after the card is authorised); redact, THEN take
      // the 200 that survive, so a mask is never cut in half.
      const cleaned = raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 2_000);
      const tail = redactForDigest(cleaned).slice(0, 200) || "(no text in body after tag-strip)";
      let detail: string | null = raw.length > 0 ? `HTTP ${error.statusCode}: ${tail}` : null;
      try {
        const parsed = JSON.parse(raw);
        if (parsed.message && typeof parsed.message === "string") {
          userMessage = parsed.message;
          if (/sold\s*out/i.test(parsed.message)) soldOut = true;
        }
        const fields = Array.isArray(parsed.errors)
          ? parsed.errors.filter((e: unknown) => typeof e === "string").slice(0, 20).join("; ")
          : parsed && typeof parsed.errors === "object" && parsed.errors !== null
            ? Object.keys(parsed.errors as Record<string, unknown>).slice(0, 20).join(", ")
            : "";
        // Always keep the RAW body: it contains `message` plus every `errors`
        // shape we don't model (array-of-objects, field_errors, …). Preferring
        // parsed.message reproduced the bare "Validation error" this detail
        // exists to replace. Capped and tag-stripped above.
        detail = `HTTP ${error.statusCode}: ${tail}` + (fields ? ` [fields: ${fields}]` : "");
      } catch {
        // Keep the status-derived default; `detail` already holds the capped text.
      }
      return { definitive: true, userMessage, soldOut, detail, propertyDown: false };
    }

    if (isPropertyDown(error, elapsedMs)) {
      return {
        definitive: true,
        soldOut: false,
        propertyDown: true,
        detail: `HTTP 500 "This property's system seems down", errors [], answered in ${Math.round(elapsedMs)} ms`,
      };
    }

    // Any other 5xx, or a 429 — ResLab may have committed before failing to answer.
    return {
      definitive: false,
      soldOut: false,
      userMessage:
        "We're confirming your reservation with the parking facility. Our team will email you shortly — please don't rebook.",
    };
  }

  // Unknown failure shape. Treat as ambiguous: assuming "nothing was created"
  // and releasing the payment is the branch that loses money if we're wrong.
  return {
    definitive: false,
    soldOut: false,
    userMessage:
      "We're confirming your reservation with the parking facility. Our team will email you shortly — please don't rebook.",
  };
}

// =============================================================================
// Payment release — status-aware. `cancel` throws on processing/succeeded.
// =============================================================================

type ReleaseOutcome =
  | { released: "cancelled" }
  | { released: "refunded" }
  | { released: "nothing" }
  /** Cannot act yet — PI still settling. Leave non-terminal; webhook re-drives. */
  | { released: "deferred" };

async function releasePayment(
  pi: Stripe.PaymentIntent
): Promise<ReleaseOutcome> {
  switch (pi.status) {
    case "requires_capture":
      // The good case: authorized, never captured. Cancelling costs the customer
      // nothing and leaves no refund on their statement.
      await cancelPaymentIntent(pi.id);
      return { released: "cancelled" };

    case "succeeded": {
      // Money already moved — a Link PaymentIntent created before Link got
      // manual capture (December 2026; it was captured at once until then), one
      // made while DISABLE_MANUAL_CAPTURE was on, or a PI from before the
      // manual-capture cutover. Refund is the only teardown available.
      const refundState = paymentIntentRefundState(pi);
      if (refundState === "refunded") {
        return { released: "refunded" };
      }
      if (refundState === "unknown") {
        // Undeterminable refund state (unreachable today: a succeeded PI
        // retrieved with expand:["latest_charge"] yields refunded|none). Defer
        // rather than issue a refund on a read we can't trust — a spurious refund
        // is not recoverable.
        return { released: "deferred" };
      }
      // Key on the PaymentIntent ALONE (gate G2). Keying on the reason would let
      // two callers detecting different reasons issue two refunds; the second
      // throws "already refunded" and wedges that caller's terminal transition.
      await createRefund(pi.id, undefined, `refund:${pi.id}`);
      return { released: "refunded" };
    }

    case "processing":
      // Neither cancellable nor refundable while settling. Do NOT mark terminal —
      // payment_intent.succeeded will re-drive this row once Stripe settles.
      return { released: "deferred" };

    case "canceled":
      return { released: "cancelled" };

    default:
      // requires_payment_method / requires_action — never authorized, nothing held.
      return { released: "nothing" };
  }
}

/**
 * A capture that returned without error should come back `succeeded`. Since
 * December 2026 Link is captured after the reservation too, and Link's bank option
 * (Instant Bank Payments) has never been captured this way here: if a capture
 * ever returns `processing` (or anything else), the reservation is live and the
 * money has not settled yet. Report only, one Sentry issue per PaymentIntent:
 * the booking goes ahead exactly as before, and a person checks that the
 * payment settles (if it fails, the reservation is unpaid).
 */
function reportCaptureNotSucceeded(
  captured: Stripe.PaymentIntent,
  reservationNumber: string,
  inventorySource: "reslab" | "direct"
): void {
  if (captured.status === "succeeded") return;
  capturePaymentError(
    new Error(
      `Capture of ${captured.id} returned status "${captured.status}", not "succeeded", with reservation ${reservationNumber} live. The booking went ahead; check in Stripe that the payment settles. If it fails, the reservation is unpaid: cancel it or collect the money.`
    ),
    {
      stripePaymentIntentId: captured.id,
      amount: captured.amount / 100,
      inventorySource,
      fingerprint: ["capture-not-succeeded", captured.id],
      ownDataOnly: true,
    }
  );
}

// =============================================================================
// What a later caller tells the customer once the payment's fate is settled
// =============================================================================
//
// When a booking fails definitively, the caller that got there first releases
// the payment (cancels the hold, or refunds a payment that was already
// captured) and then writes a release status. Every other caller — usually the
// customer's browser while the webhook does the work — sees the payment already
// released, and used to say the wrong thing (2026-12-04 plan, part C):
//   - Stripe refunds a hold's uncaptured amount when it is cancelled, so the
//     charge reports `amount_refunded == amount` and Step 1 read a released
//     hold as "refunded" → "This payment was refunded and can't be used for a
//     booking";
//   - /api/reservations/complete never reached the engine for a `canceled`
//     PaymentIntent → "Your payment wasn't completed … try a different payment
//     method" — wrong advice when the lot refused.
// The release statuses are written only after the matching release: a
// cancelled hold, a full refund, or a direct-lot capture that found the hold
// already cancelled. So each message is true by the status's definition.
// Between the release and that write (~100 ms) the row is still `processing`
// under a fresh claim: the answer is then `in_progress`, and the page asks
// again instead of being told something final and wrong (PR 1 review).

const REFUNDED_IN_FULL =
  "We've refunded your payment in full — refunds take 5–10 business days to appear on your statement.";
const RESTART_NOT_CHARGED = "You have not been charged — please start your booking again.";
const RESTART_REFUNDED = `${REFUNDED_IN_FULL} Please start your booking again.`;
const RELEASED_NOT_CHARGED = `This booking couldn't be completed. ${RESTART_NOT_CHARGED}`;
const RELEASED_REFUNDED = `This booking couldn't be completed. ${RESTART_REFUNDED}`;
const SOLD_OUT_REFUNDED = `This parking option sold out while you were checking out. ${REFUNDED_IN_FULL} Please start a new search.`;
// The fast "system seems down" refusal (isPropertyDown): chosen after the
// release, so the money words are true. ResLab's own "choose a different
// property" never reaches the customer.
const PROPERTY_DOWN_LEAD = "The parking facility couldn't accept this booking right now.";
const PROPERTY_DOWN_NEXT = "Please choose a different lot or different times.";
const PROPERTY_DOWN_NOT_CHARGED = `${PROPERTY_DOWN_LEAD} You have not been charged. ${PROPERTY_DOWN_NEXT}`;
const PROPERTY_DOWN_REFUNDED = `${PROPERTY_DOWN_LEAD} ${REFUNDED_IN_FULL} ${PROPERTY_DOWN_NEXT}`;
/**
 * How the property-down release begins its `last_error`. A later caller (the
 * browser polling after the webhook won the claim) reads it to give the same
 * "choose a different lot" answer, not "start your booking again" at a lot
 * whose system is down. Changing it orphans rows already written.
 */
const PROPERTY_DOWN_STORED = "ResLab lot system down";
/** What the release did, in the words of the Sentry title and `last_error`. */
const PROPERTY_DOWN_MONEY_WORDS: Record<PropertyDownMoney, string> = {
  released: "payment released",
  refunded: "payment refunded",
  nothing: "no payment to release",
};

/**
 * The property-down answer for a row that a property-down release settled;
 * null for any other row (the caller then answers from the status alone).
 */
function propertyDownSettled(status: PendingStatus, lastError: string | null | undefined): SettledOutcome | null {
  if (typeof lastError !== "string" || !lastError.startsWith(PROPERTY_DOWN_STORED)) return null;
  if (status === "released_failed") {
    return { kind: "failed", reason: "payment already released: lot system down", userMessage: PROPERTY_DOWN_NOT_CHARGED };
  }
  if (status === "refunded_failed") {
    return { kind: "failed", reason: "payment already refunded: lot system down", userMessage: PROPERTY_DOWN_REFUNDED };
  }
  return null;
}

/** What a later caller can answer from the pending row's status alone. */
export type SettledOutcome = Extract<
  CreateBookingResult,
  { kind: "failed" | "sold_out" | "suspected_duplicate" | "needs_reconciliation" }
>;

/**
 * Sold out, after the release. `sold_out` only for a released hold: both routes
 * word it "You have not been charged". A refunded customer (an already-captured
 * payment) gets `failed` with the refund wording instead.
 */
function soldOutOutcome(refunded: boolean): SettledOutcome {
  return refunded
    ? { kind: "failed", reason: "sold out; payment refunded", userMessage: SOLD_OUT_REFUNDED }
    : { kind: "sold_out" };
}

/**
 * The answer for a pending row whose payment another caller has already dealt
 * with; null when the status alone does not say (the caller decides). Every
 * status is listed: a new one is a compile error here until its answer is
 * chosen, so it cannot silently fall back to a wrong sentence.
 */
export function outcomeForSettledStatus(status: PendingStatus): SettledOutcome | null {
  switch (status) {
    case "released_failed":
      return { kind: "failed", reason: "payment already released: released_failed", userMessage: RELEASED_NOT_CHARGED };
    case "refunded_failed":
      return { kind: "failed", reason: "payment already released: refunded_failed", userMessage: RELEASED_REFUNDED };
    case "released_sold_out":
      return soldOutOutcome(false);
    case "refunded_sold_out":
      return soldOutOutcome(true);
    // This payment lost its cart to another one and was released: both routes
    // word it "check your email for the original confirmation".
    case "suspected_duplicate":
      return { kind: "suspected_duplicate" };
    // A person has this payment: the answer is the reconciliation one.
    case "needs_reconciliation":
    case "capture_ambiguous":
      return { kind: "needs_reconciliation", reason: `pending row already terminal: ${status}`, retryable: false };
    // The status alone does not settle it: Step 1 decides by the money, Step 5
    // by its own checks.
    case "pending":
    case "processing":
    case "completed":
    case "expired":
    case "failed":
    case "refunded_after_capture":
      return null;
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

/** Bounded: this read decides only the wording (review-lessons 4). */
const ROW_ANSWER_READ_MS = 3_000;

/**
 * Read-only: the answer for a PaymentIntent from its pending row. `in_progress`
 * while a fulfilment holds a fresh claim (the release may be in flight); null
 * when there is no row, the status does not settle it, or the read failed or
 * timed out (the caller then gives its own answer). Never writes, never moves
 * money.
 */
export async function answerFromPendingRow(
  piId: string
): Promise<SettledOutcome | Extract<CreateBookingResult, { kind: "in_progress" }> | null> {
  let row: Pick<PendingRow, "status" | "claimed_at" | "last_error"> | null;
  try {
    const supabase = await createAdminClient();
    const { data, error } = await supabase
      .from("pending_bookings")
      .select("status, claimed_at, last_error")
      .eq("stripe_payment_intent_id", piId)
      .abortSignal(AbortSignal.timeout(ROW_ANSWER_READ_MS))
      .maybeSingle();
    if (error) throw new Error(error.message);
    row = (data as Pick<PendingRow, "status" | "claimed_at" | "last_error"> | null) ?? null;
  } catch (err) {
    // Only the wording is lost: the caller gives its own answer.
    capturePaymentError(
      new Error(
        `Could not read the pending row for ${piId} to word the customer's answer (${
          err instanceof Error ? err.message : String(err)
        }); the customer got the caller's own answer`
      ),
      { stripePaymentIntentId: piId, fingerprint: ["settled-answer-read-failed"], ownDataOnly: true }
    );
    return null;
  }
  if (!row) return null;
  if (heldByLiveFulfilment(row)) return { kind: "in_progress" };
  return propertyDownSettled(row.status, row.last_error) ?? outcomeForSettledStatus(row.status);
}

// =============================================================================
// Durable state helpers
// =============================================================================

/**
 * The pending_bookings lifecycle, defined in ONE place.
 *
 * These values are mirrored by the CHECK constraint in migration 015. Writing a
 * status outside the list raises a Postgres check_violation (23514) in the middle
 * of fulfilment — after money may already have moved — so this union exists to
 * make a typo a compile error instead of a runtime money event. Add a value here
 * and you must add it to the migration's CHECK, and vice versa.
 */
export const PENDING_STATUS = [
  "pending",
  "processing",
  "completed",
  "expired",
  "failed",
  "suspected_duplicate",
  "needs_reconciliation",
  "capture_ambiguous",
  "refunded_sold_out",
  "refunded_failed",
  "refunded_after_capture",
  "released_sold_out",
  "released_failed",
] as const;

export type PendingStatus = (typeof PENDING_STATUS)[number];

/** The only two statuses from which fulfilment may still proceed. */
const NON_TERMINAL = ["pending", "processing"] as const;
export type TerminalStatus = Exclude<PendingStatus, (typeof NON_TERMINAL)[number]>;

/**
 * Derived, not hand-listed. A new status added to PENDING_STATUS is treated as
 * terminal by default — the safe direction, since an unrecognised status must
 * never be re-fulfilled.
 */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(
  PENDING_STATUS.filter(
    (s): s is TerminalStatus => !(NON_TERMINAL as readonly string[]).includes(s)
  )
);

/**
 * A durable-state write or read failed.
 *
 * Distinct from every other error because a DB fault must never be mistaken for
 * a business outcome: "the mutex is held by someone else" and "the database is
 * down" produce identical-looking empty results, and treating the second as the
 * first is how a customer ends up charged with no booking and no alert.
 */
export class DurableStateError extends Error {
  constructor(operation: string, cause: string) {
    super(`pending_bookings ${operation} failed: ${cause}`);
    this.name = "DurableStateError";
  }
}

interface PendingRow extends DirectPendingColumns {
  stripe_payment_intent_id: string;
  status: PendingStatus;
  reslab_reservation_number: string | null;
  claimed_at: string | null;
  last_error?: string | null;
  reslab_attempt_started_at?: string | null;
  email_sent: boolean;
  livemode: boolean;
  // Fulfilment payload columns. The ResLab ids are NULL on a direct row (034
  // CHECK); payloadFromPendingRow Zod-validates them, so a null is refused there.
  location_id: number | null;
  costs_token: string | null;
  from_date: string;
  to_date: string;
  parking_type_id: number | null;
  customer: BookingPayload["customer"];
  vehicle: BookingPayload["vehicle"];
  extra_fields: Record<string, string> | null;
  location_name: string | null;
  location_address: string | null;
  airport_code: string | null;
  subtotal: string | number | null;
  tax_total: string | number | null;
  fees_total: string | number | null;
  grand_total: string | number | null;
  triply_service_fee: string | number | null;
  user_id: string | null;
  has_protection_plan: boolean;
  /** Park Guard tier ('A' | 'B' | 'C') or null. NULL with has_protection_plan
   *  = true on rows staged by the pre-tier code — see resolvePendingTier.
   *  Optional so a read that predates migration 021 is detectable (undefined)
   *  rather than mistaken for a contradiction. */
  protection_plan_code?: string | null;
  /** Parsed triply_attr cookie captured at stage time (migration 023). Optional
   *  so a pre-migration read is `undefined`, not a type lie. */
  attribution?: Attribution | null;
}

/**
 * Coerce a Postgres numeric (PostgREST returns DECIMAL as a string) to a number.
 *
 * A NULL column legitimately yields undefined. A column that holds a value we
 * cannot parse does NOT — that would flow into `x ?? y ?? 0` downstream and book
 * a $0 grand_total silently, which is the same silent-zero class that produced
 * the RTL753241 due_at_location incident. Unparseable is loud.
 */
function num(
  v: string | number | null | undefined,
  field: string,
  pi: string
): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = typeof v === "number" ? v : parseFloat(v);
  if (!Number.isFinite(n)) {
    captureBookingError(
      new Error(
        `pending_bookings.${field} held an unparseable value (${JSON.stringify(
          v
        )}) for ${pi} — treating as absent; downstream money math may fall back to 0`
      ),
      { step: "checkout" }
    );
    return undefined;
  }
  return n;
}

/** A pending row's JSONB/TEXT columns can't be reconstructed into a booking
 *  payload the schema accepts — corrupt customer/vehicle JSONB, a drifted date
 *  format. On the dead-browser paths (webhook/sweep/complete) there is no client
 *  to have caught it, and this row is the SOLE fulfilment source, so it must be
 *  validated, not trusted verbatim. */
class InvalidPendingRowError extends Error {
  constructor(pi: string, detail: string) {
    super(`pending_bookings row for ${pi} is not a valid booking payload: ${detail}`);
    this.name = "InvalidPendingRowError";
  }
}

/**
 * Which Park Guard tier a staged row says it is for. Advisory: the PaymentIntent
 * (resolveChargedProtection) is what fulfilment books; this is what the row and
 * the client claimed, and a disagreement is alerted on.
 *
 * `protection_plan_code` wins when present. A row with `has_protection_plan =
 * true` and no code was staged by the pre-tier code (migration 021's backfill
 * only covered rows that existed when it ran; the old bundle kept staging such
 * rows until the tier deploy). Plan A was the only tier, so "A" is a data fact
 * about that row, not a default; it is still flagged so ops can count the
 * deploy-window rows. The reverse (a code on a row that says no protection)
 * and an unknown code are contradictions we refuse to fulfil from.
 */
function resolvePendingTier(row: PendingRow): ProtectionPlanCode | null {
  const pi = row.stripe_payment_intent_id;
  const code = row.protection_plan_code;
  if (code === undefined) {
    // The column is missing from the read: migration 021 has not been applied
    // yet, or PostgREST's schema cache hasn't caught up with it. That is
    // TRANSIENT — it resolves itself once the migration lands — so it must be
    // RETRYABLE (DurableStateError → releaseForRetry → Stripe redelivers, the
    // sweep re-drives), never a terminal needs_reconciliation that would retire
    // every dead-browser booking in the window for good.
    throw new DurableStateError(
      "pending row read",
      "pending_bookings.protection_plan_code is missing from the row — has migration 021 been applied?"
    );
  }
  if (code !== null) {
    if (!isProtectionPlanCode(code)) {
      throw new InvalidPendingRowError(
        pi,
        `protection_plan_code=${JSON.stringify(code)} is not a known tier`
      );
    }
    if (!row.has_protection_plan) {
      throw new InvalidPendingRowError(
        pi,
        `protection_plan_code=${code} but has_protection_plan=false`
      );
    }
    return code;
  }
  if (row.has_protection_plan) {
    captureBookingError(
      new Error(
        `pending_bookings row for ${pi} was staged by the pre-tier code (has_protection_plan=true, no protection_plan_code) — Plan A was the only tier; the PaymentIntent decides the charged premium`
      ),
      { step: "checkout" }
    );
    return "A";
  }
  return null;
}

/**
 * The protection the customer actually PAID for — from the PaymentIntent's
 * metadata pair, never from the client payload or the staged row.
 *
 * Why not the row: it is staged on the FIRST Pay Now attempt. If the card is
 * declined and the customer changes their tier before retrying, the row's tier
 * is stale while Stripe holds the new amount; booking the row would enrol the
 * wrong tier or charge for protection never recorded. Why not the live
 * constant for the price: retail changes (Plan A has moved four times); the
 * price the customer agreed to is the one stamped when the amount was set, and
 * recording it is what keeps the booking row reconciling to Stripe.
 *
 * `null` = no protection. A pre-tier PaymentIntent (price only, no code) is
 * Plan A at the charged premium — the only tier that could have been sold —
 * and is flagged so the deploy-window volume is visible. An inconsistent pair
 * is refused: nothing downstream may guess on a money path.
 */
function resolveChargedProtection(
  pi: Stripe.PaymentIntent,
  payload: Pick<BookingPayload, "protectionPlanCode">
): { ok: true; charged: ChargedProtection | null } | { ok: false; detail: string } {
  const meta = readProtectionMetadata(pi.metadata);
  let charged: ChargedProtection | null;
  switch (meta.kind) {
    case "none":
      charged = null;
      break;
    case "tier":
      charged = { plan: PROTECTION_PLANS[meta.code], premium: meta.premium };
      break;
    case "legacy_plan_a":
      captureBookingError(
        new Error(
          `${pi.id} is a pre-tier PaymentIntent (protectionPlanPrice only) — fulfilling as Plan A at the charged $${meta.premium.toFixed(2)}`
        ),
        { step: "checkout" }
      );
      charged = { plan: PROTECTION_PLANS.A, premium: meta.premium };
      break;
    case "invalid":
      return { ok: false, detail: meta.detail };
  }

  // The staged/client tier is advisory. The pending route refreshes the row on
  // every Pay Now attempt, so a disagreement here means a bug or a tampered
  // request — alert, and book what was charged.
  const chargedCode = charged?.plan.code ?? null;
  if (payload.protectionPlanCode !== chargedCode) {
    capturePaymentError(
      new Error(
        `Protection tier mismatch on ${pi.id}: staged/client payload says ${
          payload.protectionPlanCode ?? "none"
        }, PaymentIntent metadata says ${chargedCode ?? "none"} — fulfilling what was charged`
      ),
      { stripePaymentIntentId: pi.id, amount: pi.amount / 100 }
    );
  }
  // Retail moved between checkout and fulfilment (or a deploy-window PI).
  // Informational: the charged premium is what gets recorded.
  if (charged && charged.premium !== charged.plan.price) {
    captureBookingError(
      new Error(
        `${pi.id} was charged $${charged.premium.toFixed(2)} for ${charged.plan.pgPlanCode}; current retail is $${charged.plan.price.toFixed(2)} — recording the charged premium`
      ),
      { step: "checkout" }
    );
  }
  return { ok: true, charged };
}

function payloadFromPendingRow(row: PendingRow): BookingPayload {
  const pi = row.stripe_payment_intent_id;
  const candidate = {
    locationId: row.location_id,
    costsToken: row.costs_token ?? "",
    fromDate: row.from_date,
    toDate: row.to_date,
    parkingTypeId: row.parking_type_id,
    customer: row.customer,
    vehicle: row.vehicle,
    extraFields: row.extra_fields ?? undefined,
    locationName: row.location_name ?? undefined,
    locationAddress: row.location_address ?? undefined,
    airportCode: row.airport_code ?? undefined,
    subtotal: num(row.subtotal, "subtotal", pi),
    taxTotal: num(row.tax_total, "tax_total", pi),
    feesTotal: num(row.fees_total, "fees_total", pi),
    grandTotal: num(row.grand_total, "grand_total", pi),
    triplyServiceFee: num(row.triply_service_fee, "triply_service_fee", pi),
    userId: row.user_id,
    stripePaymentIntentId: pi,
    protectionPlanCode: resolvePendingTier(row),
  };

  // Validate at this boundary (CLAUDE.md: Zod at boundaries). The DB read-back on
  // a browserless path is exactly such a boundary — a malformed row would flow
  // straight into createReslabReservation.
  const parsed = reservationSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new InvalidPendingRowError(pi, parsed.error.issues[0]?.message ?? "unknown");
  }
  return parsed.data;
}

/**
 * Cart IDENTITY.
 *
 * Deliberately excludes amount — toggling Park Guard or a ResLab price refresh
 * changes the amount while the cart is plainly the same cart.
 *
 * INCLUDES livemode. Triply-prod is one Postgres instance shared by staging
 * (Stripe TEST) and production (Stripe LIVE), and the uniqueness index is
 * table-wide. Without this, a staging test booking sharing an email + lot + dates
 * with a real production booking inside the 30-minute window collides — and since
 * a test PI id never equals a live PI id, the "is this our own re-drive?" check
 * fails and a REAL customer's payment gets released as a duplicate.
 */
export function cartKey(payload: BookingPayload, livemode: boolean): string {
  return [
    livemode ? "live" : "test",
    payload.customer.email.trim().toLowerCase(),
    payload.locationId,
    payload.fromDate,
    payload.toDate,
    payload.parkingTypeId,
  ].join("|");
}

/**
 * NOTE ON EVERY HELPER BELOW: they THROW on a database error rather than
 * returning an empty result.
 *
 * A DB fault and a business outcome are indistinguishable in Supabase's return
 * shape — `{ data: null }` means both "no row matched" and "the query failed".
 * Conflating them is how a degraded database silently became "another caller
 * holds the mutex", leaving a charged customer with no booking and no alert
 * while the UI told them not to rebook. Callers catch DurableStateError and
 * route it to needs_reconciliation.
 */
async function readPendingRow(pi: string): Promise<PendingRow | null> {
  const supabase = await createAdminClient();
  const { data, error } = await supabase
    .from("pending_bookings")
    .select("*")
    .eq("stripe_payment_intent_id", pi)
    .maybeSingle();
  if (error) throw new DurableStateError("read", error.message);
  return (data as PendingRow | null) ?? null;
}

/**
 * Step 4.5: reopen a row a declined attempt marked `failed`, now that a retry
 * on the same PaymentIntent was authorized. Returns the row as it now stands —
 * revived by this call, or by a concurrent caller that got there first.
 */
async function reviveDeclinedRow(
  pi: string,
  row: PendingRow,
  paymentIntent: Stripe.PaymentIntent
): Promise<{ kind: "row"; row: PendingRow } | { kind: "result"; result: CreateBookingResult }> {
  const piStatus = paymentIntent.status;
  // Worked on by a caller (claimed) or a ResLab attempt began: not a plain
  // decline — a late payment_failed event flipped a live row.
  if (row.claimed_at || row.reslab_attempt_started_at) {
    const claimAge = row.claimed_at ? Date.now() - Date.parse(row.claimed_at) : Number.POSITIVE_INFINITY;
    if (!row.reslab_attempt_started_at && claimAge < STALE_CLAIM_MS) {
      // A caller may still be finishing it: let it, and ask to be re-driven.
      return { kind: "result", result: { kind: "in_progress" } };
    }
    const reason = `pending row is 'failed' but was claimed${
      row.reslab_attempt_started_at ? " and a ResLab attempt began" : ""
    } — a late payment_failed event flipped a row in fulfilment; PaymentIntent is ${piStatus}`;
    capturePaymentError(
      new Error(
        `${reason}. NOT reopened automatically (a ResLab reservation may exist). Check ResLab for ${pi} and capture or release the authorization by hand.`
      ),
      { stripePaymentIntentId: pi, amount: paymentIntent.amount / 100, fingerprint: ["failed-row-holds-money", pi] }
    );
    // Alert first, then move it into the reconciliation queue — otherwise the
    // sweep's declined-retry scan re-alerts on it every tick.
    await markTerminal(pi, "needs_reconciliation", reason, ["failed"]);
    return { kind: "result", result: { kind: "needs_reconciliation", reason, retryable: false } };
  }

  const supabase = await createAdminClient();
  const { data, error } = await supabase
    .from("pending_bookings")
    .update({
      status: "pending",
      last_error: `revived: PaymentIntent ${piStatus} after an earlier failed attempt (${row.last_error ?? "no detail"})`.slice(0, 2000),
    })
    .eq("stripe_payment_intent_id", pi)
    .eq("status", "failed")
    .is("reslab_reservation_number", null)
    .is("claimed_at", null)
    .is("reslab_attempt_started_at", null)
    .select("*")
    .maybeSingle();
  if (error) throw new DurableStateError("revive declined row", error.message);
  if (data) {
    // Informational: how often customers succeed on a second card is worth
    // seeing, and this path was silently losing those bookings before.
    captureBookingError(
      new Error(
        `Pending row for ${pi} was 'failed' by an earlier declined attempt; the PaymentIntent is now ${piStatus} — reopened for fulfilment`
      ),
      { step: "checkout" }
    );
    return { kind: "row", row: data as PendingRow };
  }
  // Another caller revived (and maybe claimed) it first.
  const current = await readPendingRow(pi);
  if (!current) throw new DurableStateError("revive declined row", "the row disappeared");
  return { kind: "row", row: current };
}

/**
 * Atomic mutex claim. A single UPDATE ... RETURNING — never SELECT-then-UPDATE,
 * which would let two callers both observe `pending` and both proceed.
 *
 * Claimable when the row is fresh (`pending`) or when a previous claim has gone
 * stale (the caller died mid-fulfilment). Stealing a stale claim is what lets
 * Stripe's webhook retry finish a job the browser abandoned.
 *
 * That covers the common case but NOT all of it, so it does not remove the need
 * for a sweep — an earlier version of this comment claimed it did, wrongly.
 * Stripe's retry budget is finite (~3 days), the client `deferred` path has no
 * webhook at all if the tab closes, and nothing else ever retires an abandoned
 * `pending` row. /api/cron/sweep-pending-bookings covers those.
 */
async function claimPendingRow(pi: string): Promise<PendingRow | null> {
  const supabase = await createAdminClient();
  const staleBefore = new Date(Date.now() - STALE_CLAIM_MS).toISOString();

  // TWO atomic single-condition UPDATEs, deliberately NOT one `.or()` UPDATE.
  //
  // Real PostgREST rejects `.or()` on an UPDATE with "column ... does not exist"
  // (it parses fine on a SELECT). The original single-statement claim therefore
  // matched ZERO rows on every call — the mutex never fired, createBooking
  // always returned `in_progress`, and every booking stalled until the client
  // gave up. This was invisible to the unit tests because the in-memory fake
  // implemented `.or()`-on-update, so it was more permissive than the database.
  //
  // The claim is still atomic and race-safe. Each UPDATE re-evaluates its WHERE
  // under a row lock, and the two target DISJOINT statuses:
  //   1. a FRESH pending row, or
  //   2. a stale `processing` row whose owner died.
  // Two callers racing (1) — Postgres serializes; only one matches `pending`.
  // Two callers racing (2) — the first sets claimed_at=now, so the second's
  // `claimed_at < staleBefore` no longer holds and it matches nothing.

  const claimNow = { status: "processing", claimed_at: new Date().toISOString() };

  // 1. Claim a fresh row.
  const fresh = await supabase
    .from("pending_bookings")
    .update(claimNow)
    .eq("stripe_payment_intent_id", pi)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();
  if (fresh.error) throw new DurableStateError("claim(pending)", fresh.error.message);
  if (fresh.data) return fresh.data as PendingRow;

  // 2. Steal a stale claim.
  const stolen = await supabase
    .from("pending_bookings")
    .update(claimNow)
    .eq("stripe_payment_intent_id", pi)
    .eq("status", "processing")
    .lt("claimed_at", staleBefore)
    .select("*")
    .maybeSingle();
  if (stolen.error) throw new DurableStateError("claim(stale)", stolen.error.message);

  return (stolen.data as PendingRow | null) ?? null;
}

/**
 * Terminal transition, guarded on still holding the claim.
 *
 * Returns false when another caller already moved the row — in which case this
 * caller must NOT also act on money. Every money-releasing branch pairs with one
 * of these so a release can fire at most once.
 */
async function markTerminal(
  pi: string,
  status: TerminalStatus,
  lastError?: string,
  /** Statuses this transition may move FROM. Defaults to `processing` only —
   *  i.e. only the caller currently holding the mutex may finish the job, which
   *  is what makes every money-releasing branch fire at most once.
   *
   *  Widened to include `pending` for transitions that run BEFORE the mutex is
   *  claimed (the refund gate and the already-booked short-circuit). Without
   *  that, those rows would be left non-terminal forever and would surface as
   *  false "stuck booking" alerts even though nothing is wrong. */
  fromStatuses: PendingStatus[] = ["processing"]
): Promise<boolean> {
  return (await markTerminalRow(pi, status, lastError, fromStatuses)) !== null;
}

/** The alert columns from the row as this caller claimed it. */
function alertRowFromClaim(row: PendingRow): ReconciliationAlertRow {
  return {
    livemode: row.livemode,
    customer: row.customer,
    location_name: row.location_name,
    airport_code: row.airport_code,
    from_date: row.from_date,
    to_date: row.to_date,
    reslab_reservation_number: row.reslab_reservation_number,
    inventory_source: row.inventory_source ?? null,
  };
}

/**
 * markTerminal, returning the row as the transition left it (the alert
 * columns), or null when another caller already moved it. For a caller that
 * alerts on its own transition and needs the row's details to do so.
 */
async function markTerminalRow(
  pi: string,
  status: TerminalStatus,
  lastError?: string,
  fromStatuses: PendingStatus[] = ["processing"],
  opts: {
    /** Written in the same statement, so the alert's row carries it (a
     *  reservation ResLab created whose number could not be recorded alone). */
    reslabReservationNumber?: string;
    /** Abort the write after this long (it then throws DurableStateError). */
    timeoutMs?: number;
  } = {}
): Promise<ReconciliationAlertRow | null> {
  const supabase = await createAdminClient();
  let query = supabase
    .from("pending_bookings")
    .update({
      status,
      ...(lastError ? { last_error: lastError.slice(0, 2000) } : {}),
      ...(opts.reslabReservationNumber ? { reslab_reservation_number: opts.reslabReservationNumber } : {}),
    })
    .eq("stripe_payment_intent_id", pi)
    .in("status", fromStatuses)
    // RETURNING what the alert below needs, so it never re-reads the row.
    .select(RECONCILIATION_ALERT_COLUMNS);
  if (opts.timeoutMs) query = query.abortSignal(AbortSignal.timeout(opts.timeoutMs));
  const { data, error } = await query.maybeSingle();

  // A swallowed error here (notably a 23514 check_violation from an invalid
  // status) left the row in `processing`, whereupon the sweep or a webhook
  // redelivery re-drove a fulfilment that had already completed.
  if (error) throw new DurableStateError(`markTerminal(${status})`, error.message);

  // null: no row matched, so another caller already moved it.
  const row = (data as ReconciliationAlertRow | null) ?? null;
  // The row just became a human's problem: say so NOW (Discord + one customer
  // email), not in tomorrow's reconciliation digest. Only on the transition
  // (a row came back), so three racing callers alert once. Scheduled after the
  // response (never inside this route's budget); never throws.
  if (row && (status === "needs_reconciliation" || status === "capture_ambiguous")) {
    await scheduleReconciliationAlert({
      stripePaymentIntentId: pi,
      status,
      reason: lastError ?? "",
      source: "engine",
      row,
    });
  }
  return row;
}

/**
 * Hand the mutex back and ask to be re-driven. The counterpart to markTerminal.
 *
 * Use for TRANSIENT failures — a database blip, a ResLab 502 on a GET, a booking
 * insert that failed for reasons unrelated to the booking itself. Writing a
 * terminal status in those cases is what turns a recoverable situation into a
 * permanent one: the row short-circuits at step 5 on every later attempt, so the
 * redelivery we asked Stripe for is guaranteed to be useless, and a booking that
 * would have completed on its own becomes a manual-ops ticket.
 *
 * The rule: terminal means "this can never succeed". Anything else releases.
 */
async function releaseForRetry(
  piId: string,
  reason: string,
  /** Also clear the "ResLab attempt began" mark, pinned to the claim this
   *  caller took (its `claimed_at`): only where ResLab was certainly not called
   *  (the mark's own write failed, or its reply was lost). */
  opts: { clearAttemptMarkOfClaim?: string | null } = {}
): Promise<CreateBookingResult> {
  // claimPendingRow always sets claimed_at; without one to pin to, the mark is kept.
  const clearMarkOf = opts.clearAttemptMarkOfClaim ?? null;
  try {
    const supabase = await createAdminClient();
    let handBack = supabase
      .from("pending_bookings")
      .update({
        status: "pending",
        claimed_at: null,
        last_error: reason.slice(0, 2000),
        ...(clearMarkOf ? { reslab_attempt_started_at: null } : {}),
      })
      .eq("stripe_payment_intent_id", piId)
      .eq("status", "processing");
    // As in handBackWhileSettling: a late hand-back must never erase the mark
    // of a create another caller began after stealing the claim.
    if (clearMarkOf) handBack = handBack.eq("claimed_at", clearMarkOf);
    // Bounded: a caller that alerted from its claimed row just before this
    // hand-back must answer, or after() never sends that alert (pass-2 review).
    // A late commit matches only a row still processing (and, when clearing
    // the mark, still this claim; other hand-backs are not pinned to it).
    const { error } = await handBack.abortSignal(AbortSignal.timeout(RESLAB_ATTEMPT_WRITE_TIMEOUT_MS));
    if (error) throw new Error(error.message);
  } catch (releaseError) {
    // Couldn't hand it back — most likely the same fault we're recovering from.
    // Not fatal: the claim goes stale after STALE_CLAIM_MS and the next caller
    // steals it. If the mark was meant to be cleared it may still be set, and
    // that caller's guard (Step 6.5) would hold a payment ResLab never saw.
    captureBookingError(
      new Error(
        `Could not release the claim on ${piId} for retry (${
          releaseError instanceof Error ? releaseError.message : String(releaseError)
        }); falling back to the stale-claim timeout${
          clearMarkOf
            ? ". ResLab was NOT called for this payment: if it is later held as 'an earlier ResLab attempt … has no recorded outcome', it is safe to retry"
            : ""
        }`
      ),
      { step: "checkout" }
    );
  }
  return { kind: "needs_reconciliation", reason, retryable: true };
}

/**
 * Each write around a ResLab create (the attempt mark, the new reservation
 * number, the parking and ambiguous writes, the guard's hold, the hand-back)
 * gives up after this long: the codebase's database bound (review lesson 4);
 * the number's tries cover a slow first call. A route that is still waiting at
 * the 60 s kill never answers, so the alerts it queued with after() never go.
 * The number is tried three times, after these pauses.
 *
 * Worst case after a create: ~11 s of tries, ~16 s with the Sentry flush and
 * the final write. That is NOT guaranteed to fit the route's 60 s after a slow
 * create and Step 8. A kill in that window leaves the log line (and, after the
 * first failed try, a Sentry event) with the number, and the mark with no
 * number, so the next caller's guard (Step 6.5) holds the payment.
 */
const RESLAB_ATTEMPT_WRITE_TIMEOUT_MS = 3_000;
const RECORD_NUMBER_PAUSES_BEFORE_TRY_MS = [0, 500, 1_500] as const;

/** 23505: the number is already on another pending row. Retrying cannot help.
 *  Not a DurableStateError: the outer catch must mark the row, not hand it back. */
class ReservationNumberTakenError extends Error {
  constructor(reservationNumber: string, pi: string) {
    super(`ResLab reservation ${reservationNumber} is already recorded on another pending row (${pi}) — reconcile manually`);
    this.name = "ReservationNumberTakenError";
  }
}

async function recordReslabNumber(pi: string, reservationNumber: string) {
  const supabase = await createAdminClient();
  const { error } = await supabase
    .from("pending_bookings")
    .update({ reslab_reservation_number: reservationNumber })
    .eq("stripe_payment_intent_id", pi)
    .abortSignal(AbortSignal.timeout(RESLAB_ATTEMPT_WRITE_TIMEOUT_MS));

  // This write is what makes a crash a moment later recoverable: the next
  // caller RESUMES from a recorded number. Without it the row keeps the mark
  // and no number, and the next caller's guard holds a booking that worked
  // (before the guard, it created a SECOND reservation: ResLab has no
  // idempotency key).
  if (error) {
    // 23505: another row already holds this number (partial UNIQUE, 034).
    // Retrying cannot help and the reservation is live — reconcile by hand.
    if ((error as { code?: string }).code === "23505") {
      throw new ReservationNumberTakenError(reservationNumber, pi);
    }
    throw new DurableStateError("recordReslabNumber", error.message);
  }
}

/**
 * Record a reservation ResLab has just CREATED. Returns null once the number is
 * on the row (carry on to capture), or the caller's answer when it cannot be.
 * A 23505 is rethrown (ReservationNumberTakenError) for the outer catch.
 *
 * The write is idempotent, so a lost reply or a short database blip is tried
 * again in place and the booking goes ahead. Handing the row back instead would
 * make the next caller find the mark with no number, and the guard would hold a
 * booking that had in fact worked.
 *
 * When every try fails, the number must not be lost: it is in the log line
 * below, in a Sentry event from the first failed try, then in a Sentry error
 * per payment (flushed before the next write), then written with the row's
 * move to needs_reconciliation (one statement, so the team alert shows it). If
 * that write fails too, the team is alerted from the claimed row with the
 * number, and the DurableStateError carrying it goes to the outer catch's
 * hand-back (last_error, when that write succeeds), where the next caller's
 * guard keeps it ("Before: …").
 */
async function recordNewReservationNumber(
  pi: Stripe.PaymentIntent,
  row: PendingRow,
  reservationNumber: string
): Promise<Extract<CreateBookingResult, { kind: "needs_reconciliation" }> | null> {
  const piId = pi.id;
  // Before any write, so Vercel's runtime logs have it (for their retention
  // window) even if the function is killed a moment later. A reservation number
  // and a PaymentIntent id: no customer details.
  console.info(`[booking] ResLab reservation ${reservationNumber} created for ${piId}`);

  let failures = 0;
  let lastFault = "";
  for (const pauseMs of RECORD_NUMBER_PAUSES_BEFORE_TRY_MS) {
    if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    try {
      await recordReslabNumber(piId, reservationNumber);
      return null;
    } catch (e) {
      // 23505: the outer catch marks the row needs_reconciliation.
      if (e instanceof ReservationNumberTakenError) throw e;
      lastFault = e instanceof Error ? e.message : String(e);
      if (++failures === 1) {
        // Sentry has the number from the FIRST failure, not only after every
        // try: a slow create can leave this function seconds before the 60 s
        // kill. One shared issue, since most of these recover on the next try.
        capturePaymentError(
          new Error(`Recording ResLab reservation ${reservationNumber} for ${piId} failed once (${lastFault}); trying again`),
          { stripePaymentIntentId: piId, amount: pi.amount / 100, fingerprint: ["reslab-number-write-retry"], ownDataOnly: true }
        );
      }
    }
  }

  const message = `ResLab reservation ${reservationNumber} was CREATED for ${piId} but could not be recorded (${lastFault}). Do NOT create it again: adopt it (runbook § 32).`;
  // Alert first, then write. One Sentry issue per payment.
  capturePaymentError(new Error(message), {
    stripePaymentIntentId: piId,
    amount: pi.amount / 100,
    fingerprint: ["reslab-number-not-recorded", piId],
    ownDataOnly: true,
  });
  await Sentry.flush(2_000).catch(() => {});

  try {
    // A null answer (another caller moved the row first) needs nothing more:
    // the number is in Sentry, and only the write that moves the row alerts.
    await markTerminalRow(piId, "needs_reconciliation", message, ["processing"], {
      reslabReservationNumber: reservationNumber,
      timeoutMs: RESLAB_ATTEMPT_WRITE_TIMEOUT_MS,
    });
  } catch (writeError) {
    // The write may have committed with only its reply lost (aborted on a slow
    // database). Then the row is needs_reconciliation, the hand-back below
    // matches nothing, and no later caller would ever alert. So alert now, from
    // the row as claimed, with the number. If the write really failed, the
    // guard's later transition alerts nothing more: the alert goes out once per
    // payment (a flag on the Stripe payment).
    await scheduleReconciliationAlert({
      stripePaymentIntentId: piId,
      status: "needs_reconciliation",
      reason: message,
      source: "engine",
      row: { ...alertRowFromClaim(row), reslab_reservation_number: reservationNumber },
    });
    throw new DurableStateError(
      "needs_reconciliation with the new reservation number",
      `${message} Then: ${writeError instanceof Error ? writeError.message : String(writeError)}`
    );
  }
  return {
    kind: "needs_reconciliation",
    reason: "ResLab reservation created but its number could not be recorded",
    retryable: false,
  };
}

/** Claim the cart. Returns false when another PaymentIntent already owns it. */
async function claimCart(
  key: string,
  pi: string,
  livemode: boolean
): Promise<boolean> {
  const supabase = await createAdminClient();

  // Expire stale claims first. now() cannot live in an index predicate, so the
  // time-scoping of the unique constraint happens here.
  //
  // But wall-clock alone must NOT govern this. The 30-minute window was sized for
  // a 3-D Secure retry loop; an async bank-backed payment can sit in `processing`
  // for DAYS. Expiring a claim whose PaymentIntent is still legitimately in
  // flight lets a second PI take the cart, complete, and release it — and when
  // the first finally settles it books the same cart a second time. So: only
  // expire claims whose owning PaymentIntent is actually finished with.
  const expiredBefore = new Date(Date.now() - CART_CLAIM_WINDOW_MS).toISOString();
  const { data: staleClaims, error: staleError } = await supabase
    .from("cart_claims")
    .select("id, stripe_payment_intent_id, claimed_at")
    .eq("cart_key", key)
    .is("released_at", null)
    .lt("claimed_at", expiredBefore);

  if (staleError) {
    // A silent failure here leaves the stale claim live, the insert below 23505s,
    // the ownership lookup returns the OTHER PI, and we cancel or refund a
    // legitimate payment as a duplicate — telling the customer to check their
    // email for an original confirmation that does not exist.
    throw new DurableStateError("cart_claims stale scan", staleError.message);
  }

  for (const claim of staleClaims ?? []) {
    if (claim.stripe_payment_intent_id === pi) continue;

    const { data: owner, error: ownerError } = await supabase
      .from("pending_bookings")
      .select("status")
      .eq("stripe_payment_intent_id", claim.stripe_payment_intent_id)
      .maybeSingle();

    if (ownerError) {
      throw new DurableStateError("cart_claims owner lookup", ownerError.message);
    }

    // No pending row, or a terminal one, means that PaymentIntent will never
    // fulfil this cart. Anything still `pending`/`processing` keeps its claim
    // however long it takes to settle — EXCEPT past the hard expiry, so a row
    // that nothing ever moves to a terminal status cannot lock a cart forever
    // and refund every subsequent booking of it as a duplicate.
    const hardExpired =
      Date.parse(claim.claimed_at) < Date.now() - CART_CLAIM_HARD_EXPIRY_MS;
    const ownerFinished = !owner || TERMINAL_STATUSES.has(owner.status);
    if (!ownerFinished && !hardExpired) continue;

    const { error: releaseError } = await supabase
      .from("cart_claims")
      .update({ released_at: new Date().toISOString() })
      .eq("id", claim.id)
      .is("released_at", null);
    if (releaseError) {
      throw new DurableStateError("cart_claims expiry", releaseError.message);
    }
  }

  const { error } = await supabase
    .from("cart_claims")
    .insert({ cart_key: key, stripe_payment_intent_id: pi, livemode });

  if (!error) return true;

  // 23505 = the partial unique index fired: a live claim exists. If it's OURS
  // (a re-drive of the same PI), that's not a duplicate cart.
  if ((error as { code?: string }).code === "23505") {
    const { data, error: lookupError } = await supabase
      .from("cart_claims")
      .select("stripe_payment_intent_id")
      .eq("cart_key", key)
      .is("released_at", null)
      .maybeSingle();

    // Fail OPEN, matching the policy below. A swallowed error here made `data`
    // null, so the ownership check returned false and the caller refunded or
    // cancelled the customer's OWN re-drive as a duplicate — while the alert
    // said "duplicate cart detected", pointing ops at a race that never happened.
    if (lookupError) {
      captureBookingError(
        new Error(
          `cart_claims ownership check failed for ${pi} (${lookupError.message}) — proceeding rather than releasing a possibly-legitimate payment`
        ),
        { step: "checkout" }
      );
      return true;
    }

    return data?.stripe_payment_intent_id === pi;
  }

  // Any other DB error: fail OPEN on the duplicate check rather than blocking a
  // legitimate booking. A duplicate is recoverable (refund); a wrongly-refused
  // booking on a healthy cart is a lost customer.
  captureBookingError(
    new Error(`cart_claims insert failed: ${(error as Error).message}`),
    { step: "checkout" }
  );
  return true;
}

async function releaseCart(pi: string) {
  const supabase = await createAdminClient();
  const { error } = await supabase
    .from("cart_claims")
    .update({ released_at: new Date().toISOString() })
    .eq("stripe_payment_intent_id", pi)
    .is("released_at", null)
    // Bounded: on the "system seems down" path it runs after an after() alert,
    // which goes only once the route answers (pass-3 review). A late commit
    // releases the same claim.
    .abortSignal(AbortSignal.timeout(RESLAB_ATTEMPT_WRITE_TIMEOUT_MS));

  // Non-fatal: the booking itself is already settled by the time we release. But
  // a stuck claim blocks this customer from re-booking the same lot and dates for
  // the next 30 minutes, so it must not vanish silently.
  if (error) {
    captureBookingError(
      new Error(`cart_claims release failed for ${pi}: ${error.message}`),
      { step: "checkout" }
    );
  }
}

async function markEmailSent(pi: string) {
  const supabase = await createAdminClient();
  const { error } = await supabase
    .from("pending_bookings")
    .update({ email_sent: true })
    .eq("stripe_payment_intent_id", pi);

  // Non-fatal — the booking exists and the customer HAS their email. A failure
  // here only risks a duplicate confirmation on a later re-drive, which is far
  // better than the alternative, so it is recorded rather than raised.
  if (error) {
    captureBookingError(
      new Error(`email_sent flag not persisted for ${pi}: ${error.message}`),
      { step: "checkout" }
    );
  }
}

// =============================================================================
// The engine
// =============================================================================

export async function createBooking(
  input: CreateBookingInput
): Promise<CreateBookingResult> {
  try {
    return await createBookingInner(input);
  } catch (err) {
    // A durable-state failure means the database could not tell us what is true.
    // It must NEVER surface as a benign business outcome — that is how a degraded
    // Supabase became "another caller holds the mutex" while a charged customer
    // got no booking and no alert. Deliberately does not attempt a further write:
    // the store we would write to is the one that just failed.
    if (err instanceof DurableStateError) {
      capturePaymentError(err, {
        ...(input.stripePaymentIntentId && {
          stripePaymentIntentId: input.stripePaymentIntentId,
        }),
      });
      // RETRYABLE. We failed to read or write our own state — that says nothing
      // about whether the booking can be completed, and the webhook must keep
      // asking Stripe to redeliver until it can.
      return {
        kind: "needs_reconciliation",
        reason: err.message,
        retryable: true,
      };
    }
    throw err;
  }
}

async function createBookingInner(
  input: CreateBookingInput
): Promise<CreateBookingResult> {
  const { source, stripePaymentIntentId } = input;

  // --- Step 0: dev bypass. No PI, no payment state machine. ------------------
  if (!stripePaymentIntentId) {
    if (!input.payload) {
      throw new Error("createBooking requires a payload when there is no PaymentIntent");
    }
    return fulfilOnly(input.payload);
  }

  const pi = await stripe.paymentIntents.retrieve(stripePaymentIntentId, {
    expand: ["latest_charge"],
  });

  // --- Step 0b: route by inventory source (4b plan §3.2, §9 H-A, §9.3) -------
  // Decided from the PaymentIntent — the money authority — never the client
  // payload; the claimed row must agree (checked after the claim). A source
  // this engine does not know is refused before any write.
  const piSource = pi.metadata?.inventorySource ?? "reslab";
  if ((piSource !== "reslab" && piSource !== "direct") || (piSource === "direct" && !DIRECT_ENGINE_READY)) {
    capturePaymentError(
      new Error(
        `createBooking refused PaymentIntent ${stripePaymentIntentId} with inventorySource=${JSON.stringify(piSource)} (source=${source}) — ${
          piSource === "direct" ? "the direct-lot engine is not enabled" : "unknown inventory source"
        }`
      ),
      { stripePaymentIntentId, amount: pi.amount / 100 }
    );
    // Money is held and nothing will transition a row for it: alert from here
    // (deduped on the PaymentIntent by the alert itself).
    await scheduleReconciliationAlert({
      stripePaymentIntentId,
      status: "needs_reconciliation",
      reason: `PaymentIntent inventory source ${piSource} is not fulfillable here`,
      source,
      row: null,
      fallback: { customerEmail: pi.metadata?.customerEmail ?? null, livemode: pi.livemode },
    });
    return {
      kind: "needs_reconciliation",
      reason: `PaymentIntent inventory source ${piSource} is not fulfillable here`,
      retryable: false,
    };
  }
  const isDirect = piSource === "direct";
  if (isDirect && input.payload) {
    // H-A: a direct booking is fulfilled ONLY from its staged row. A payload
    // here is a client posting a ResLab-shaped body for a direct payment.
    capturePaymentError(
      new Error(`createBooking ignored a client payload for direct PaymentIntent ${stripePaymentIntentId} (source=${source})`),
      { stripePaymentIntentId, amount: pi.amount / 100 }
    );
  }
  const clientPayload = isDirect ? undefined : input.payload;

  // --- Step 1: refund gate (G1) ---------------------------------------------
  // A refund can succeed and the process die before the terminal DB write lands.
  // Without this read, a re-drive would find freed inventory and hand a booking
  // to someone who has already had their money returned.
  const refundState = paymentIntentRefundState(pi);

  // A CANCELLED PaymentIntent was never captured (Stripe cannot cancel a
  // captured one), so the customer was not charged — whatever the row says,
  // and although its charge reads as fully refunded (Stripe refunds a hold's
  // uncaptured amount on cancel). Never fulfilled, never recorded as a refund:
  // the row is left to whoever is moving it (the caller that released the
  // hold, the payment_intent.canceled webhook, or the sweep). Part C.
  if (pi.status === "canceled") {
    const known = await answerFromPendingRow(stripePaymentIntentId);
    if (known?.kind === "in_progress") return known; // the release is being written
    await releaseCart(stripePaymentIntentId);
    return known ?? { kind: "failed", reason: "PaymentIntent canceled before fulfilment", userMessage: RELEASED_NOT_CHARGED };
  }

  if (refundState === "refunded") {
    // A captured payment that carries a refund. If another caller refunded it
    // as a teardown, its row says why (or it is still writing it).
    const known = await answerFromPendingRow(stripePaymentIntentId);
    if (known?.kind === "in_progress") return known;
    if (known) {
      await releaseCart(stripePaymentIntentId);
      return known;
    }
    await markTerminal(
      stripePaymentIntentId,
      "refunded_after_capture",
      "PaymentIntent carries a refund; refusing to fulfil",
      ["pending", "processing"]
    );
    await releaseCart(stripePaymentIntentId);
    return { kind: "already_refunded" };
  }

  if (refundState === "unknown") {
    // Refuse to fulfil — but assert NOTHING. Writing `refunded_after_capture`
    // here would record, permanently and terminally, that money was captured and
    // returned, on the basis of a read that failed. A customer who then completes
    // 3-D Secure and pays would be blocked from their booking forever.
    capturePaymentError(
      new Error(
        `Refund state undeterminable for ${stripePaymentIntentId} (status=${pi.status}, no latest_charge) — refusing to fulfil, leaving the row re-drivable`
      ),
      { stripePaymentIntentId, amount: pi.amount / 100 }
    );
    return {
      kind: "needs_reconciliation",
      reason: "refund state undeterminable",
      retryable: true,
    };
  }

  // --- Step 2: PI must be in an authorized state -----------------------------
  const FULFILLABLE = ["requires_capture", "processing", "succeeded"];
  if (!FULFILLABLE.includes(pi.status)) {
    throw new PaymentNotConfirmedError(pi.status);
  }

  // --- Step 3: idempotency — does a booking already exist? -------------------
  const supabase = await createAdminClient();
  const { data: existing, error: existingError } = await supabase
    .from("bookings")
    .select("reslab_reservation_number")
    .eq("stripe_payment_intent_id", stripePaymentIntentId)
    .maybeSingle();

  // A DB fault here previously read as "no booking exists" and sent the engine on
  // toward a SECOND ResLab reservation. The webhook already applies the correct
  // rule — if you can't tell whether a booking exists, retry rather than risk
  // creating another one.
  if (existingError) {
    throw new DurableStateError("bookings idempotency read", existingError.message);
  }

  if (existing) {
    // A direct booking's lot notice and customer email are re-driven here: a
    // function that died between the insert and the sends would otherwise
    // lose them for good (§9 H-B). But while the main path still holds a fresh
    // claim it is mid-send: leave the sends — and the terminal write — to it.
    // ResLab is unchanged.
    if (isDirect) {
      const live = await readPendingRow(stripePaymentIntentId);
      if (heldByLiveFulfilment(live)) return { kind: "in_progress" };
      await redriveDirectSends(pi, live);
    }
    // Backfill the reservation number as we close the row out. Without it a
    // concurrent caller reaching Step 5 finds `completed` with a NULL number and
    // has to go re-read bookings itself.
    await supabase
      .from("pending_bookings")
      .update({ reslab_reservation_number: existing.reslab_reservation_number })
      .eq("stripe_payment_intent_id", stripePaymentIntentId)
      .is("reslab_reservation_number", null);

    await markTerminal(stripePaymentIntentId, "completed", undefined, [
      "pending",
      "processing",
    ]);
    await releaseCart(stripePaymentIntentId);
    return {
      kind: "already_exists",
      reservationNumber: existing.reslab_reservation_number,
    };
  }

  // --- Step 4: locate or self-create the durable pending row -----------------
  let row = await readPendingRow(stripePaymentIntentId);

  if (!row && isDirect) {
    // Step-4 self-create is REFUSED for a direct payment (§9 H-A, §10 F-10):
    // the staged row is its only source, and the card was confirmed without
    // one (a tampered or broken client). No number exists; release the hold.
    // Alert AFTER the release, saying what actually happened: nothing else will
    // ever look at this payment (no row for the sweep; the webhook's no-row
    // branch never calls the engine).
    let release: ReleaseOutcome;
    try {
      release = await releasePayment(pi);
    } catch (releaseError) {
      const detail = releaseError instanceof Error ? releaseError.message : String(releaseError);
      capturePaymentError(
        new Error(
          `No pending_bookings row for direct PaymentIntent ${stripePaymentIntentId} (source=${source}) and the payment could NOT be released: ${detail} — release or refund it by hand`
        ),
        { stripePaymentIntentId, amount: pi.amount / 100, inventorySource: "direct" }
      );
      await scheduleReconciliationAlert({
        stripePaymentIntentId,
        status: "needs_reconciliation",
        reason: `direct payment with no staged row could not be released: ${detail}`,
        source,
        row: null,
        fallback: { customerEmail: pi.metadata?.customerEmail ?? null, livemode: pi.livemode },
      });
      return { kind: "needs_reconciliation", reason: `direct payment with no staged row could not be released: ${detail}`, retryable: false };
    }
    if (release.released === "deferred") return { kind: "deferred" };
    capturePaymentError(
      new Error(`No pending_bookings row for direct PaymentIntent ${stripePaymentIntentId} (source=${source}) — payment ${release.released}`),
      { stripePaymentIntentId, amount: pi.amount / 100, inventorySource: "direct" }
    );
    return {
      kind: "failed",
      reason: "direct booking was never staged",
      userMessage:
        release.released === "refunded"
          ? REFUNDED_MESSAGE
          : "We couldn't complete this booking and have released your payment — you have not been charged. Please try again.",
    };
  }

  if (!row) {
    if (!clientPayload) {
      // Nothing to fulfil from. The customer's card is authorized (or charged)
      // and we cannot reconstruct the reservation: PI metadata carries no
      // vehicle, name, or phone. Escalate loudly rather than guess.
      capturePaymentError(
        new Error(
          `No pending_bookings row for ${stripePaymentIntentId} (source=${source}); cannot fulfil without a payload`
        ),
        { stripePaymentIntentId, amount: pi.amount / 100 }
      );
      // Nothing staged → no row to transition → markTerminal never alerts.
      // Non-retryable, so a redelivery cannot repeat this.
      await scheduleReconciliationAlert({
        stripePaymentIntentId,
        status: "needs_reconciliation",
        reason: "no pending row and no payload",
        source,
        row: null,
        fallback: { customerEmail: pi.metadata?.customerEmail ?? null, livemode: pi.livemode },
      });
      return {
        kind: "needs_reconciliation",
        reason: "no pending row and no payload",
        retryable: false,
      };
    }
    // Client path with an older bundle that never staged the row. Self-create so
    // the mutex and resume logic still apply.
    const payloadToStage = clientPayload;
    try {
      noteUnstagedPayment(pi);
    } catch {
      // Report-only (payment-compare.ts): decides nothing, and must never reach the booking.
    }
    const { error: selfCreateError } = await supabase.from("pending_bookings").insert({
      stripe_payment_intent_id: stripePaymentIntentId,
      location_id: payloadToStage.locationId,
      costs_token: payloadToStage.costsToken,
      from_date: payloadToStage.fromDate,
      to_date: payloadToStage.toDate,
      parking_type_id: payloadToStage.parkingTypeId,
      customer: payloadToStage.customer,
      vehicle: payloadToStage.vehicle,
      extra_fields: payloadToStage.extraFields ?? null,
      location_name: payloadToStage.locationName ?? null,
      location_address: payloadToStage.locationAddress ?? null,
      airport_code: payloadToStage.airportCode ?? null,
      subtotal: payloadToStage.subtotal ?? null,
      tax_total: payloadToStage.taxTotal ?? null,
      fees_total: payloadToStage.feesTotal ?? null,
      grand_total: payloadToStage.grandTotal ?? null,
      triply_service_fee: payloadToStage.triplyServiceFee ?? null,
      user_id: payloadToStage.userId ?? null,
      has_protection_plan: payloadToStage.protectionPlanCode !== null,
      protection_plan_code: payloadToStage.protectionPlanCode,
      attribution: input.attribution ?? null,
      livemode: pi.livemode,
      status: "pending",
    });

    // 23505 means a concurrent caller staged it first — benign, re-read below.
    if (selfCreateError && (selfCreateError as { code?: string }).code !== "23505") {
      throw new DurableStateError("pending row self-create", selfCreateError.message);
    }

    row = await readPendingRow(stripePaymentIntentId);
    if (!row) {
      await scheduleReconciliationAlert({
        stripePaymentIntentId,
        status: "needs_reconciliation",
        reason: "pending row self-create failed",
        source,
        row: null,
        fallback: { customerEmail: pi.metadata?.customerEmail ?? null, livemode: pi.livemode },
      });
      return {
        kind: "needs_reconciliation",
        reason: "pending row self-create failed",
        retryable: false,
      };
    }
  }

  // --- Step 4.5: a declined attempt on THIS PaymentIntent, now authorized ----
  // A declined card fires payment_intent.payment_failed, which marks the row
  // `failed`; the PaymentIntent goes back to requires_payment_method and the
  // checkout page lets the customer try another card on the SAME
  // PaymentIntent. When that card is authorized, `failed` is stale: no
  // reservation was made and the customer has now paid. Short-circuiting on it
  // left a live hold, no booking and no alert (fixed 2026-10-11). Reopen the
  // row — only `failed`, only with no reservation number, only while the
  // PaymentIntent holds money — and fulfil it normally. Conditional, so
  // concurrent callers revive it once; the claim below still lets exactly one
  // of them fulfil.
  //
  // A row that was ever CLAIMED is not a plain decline: the engine claims only
  // after authorization, so a `failed` row with a claim means a late or
  // duplicate payment_failed event flipped a row a caller was working on. A
  // second caller reviving that could book a second ResLab reservation or
  // release the first caller's payment. Never revive it (see reviveDeclinedRow).
  if (
    row.status === "failed" &&
    !row.reslab_reservation_number &&
    (pi.status === "requires_capture" || pi.status === "succeeded" || pi.status === "processing")
  ) {
    const revived = await reviveDeclinedRow(stripePaymentIntentId, row, pi);
    if (revived.kind !== "row") return revived.result;
    row = revived.row;
  }

  // --- Step 5: terminal short-circuit ----------------------------------------
  if (TERMINAL_STATUSES.has(row.status)) {
    // Another caller already settled the payment (usually the webhook, a
    // moment earlier, after this caller read the PaymentIntent): say what
    // happened to the money (part C). Before, released_failed / refunded_failed
    // fell to `default` ("If you were charged, our team will contact you") and
    // refunded_sold_out told a refunded customer "You have not been charged".
    const settled = propertyDownSettled(row.status, row.last_error) ?? outcomeForSettledStatus(row.status);
    if (settled) return settled;
    switch (row.status) {
      case "completed": {
        // The booking succeeded — another caller finished it between our Step-3
        // read and this line, which is the exact race three concurrent callers
        // exist to survive. Omitting this case fell through to `default` and told
        // a paying customer whose booking WORKED that it had failed, as a
        // terminal screen with no retry.
        if (row.reslab_reservation_number) {
          return {
            kind: "already_exists",
            reservationNumber: row.reslab_reservation_number,
          };
        }
        // NEVER fabricate the number with `?? ""` — that is the silent-default
        // anti-pattern, and it builds `/confirmation/?lot=…`, sending a paying
        // customer to a broken URL. A `completed` row can legitimately lack the
        // number (the Step-3 short-circuit marks completed from a bookings hit),
        // so go and read it.
        const { data: booked, error: bookedError } = await supabase
          .from("bookings")
          .select("reslab_reservation_number")
          .eq("stripe_payment_intent_id", stripePaymentIntentId)
          .maybeSingle();
        if (bookedError) {
          throw new DurableStateError(
            "completed-row booking lookup",
            bookedError.message
          );
        }
        if (booked?.reslab_reservation_number) {
          return {
            kind: "already_exists",
            reservationNumber: booked.reslab_reservation_number,
          };
        }
        capturePaymentError(
          new Error(
            `pending_bookings row for ${stripePaymentIntentId} is 'completed' but carries no reservation number and has no bookings row`
          ),
          { stripePaymentIntentId, amount: pi.amount / 100 }
        );
        // Into the reconciliation queue, like the expired/failed cases: the
        // transition is what fires the alert ONCE (every finishing-page poll
        // and both webhook events re-run the engine, so a direct alert here
        // would repeat).
        await markTerminal(stripePaymentIntentId, "needs_reconciliation", "completed row has no reservation number and no bookings row", ["completed"]);
        return {
          kind: "needs_reconciliation",
          reason: "completed row has no reservation number",
          retryable: false,
        };
      }
      case "expired": {
        // `expired` means "no money was ever taken". If that is false — the
        // PaymentIntent has since succeeded or is holding an authorization — then
        // whatever retired this row was WRONG, and a customer has paid. Never let
        // that pass as a quiet `failed`, which returns 200 and stops Stripe
        // redelivering, leaving a charged customer with no booking and no alert.
        //
        // Defence in depth: the sweep now only expires PaymentIntents that
        // genuinely cannot succeed. This catches the case where that is ever
        // wrong again.
        if (pi.status === "succeeded" || pi.status === "requires_capture") {
          capturePaymentError(
            new Error(
              `PaymentIntent ${stripePaymentIntentId} is ${pi.status} but its pending row was retired as 'expired' — the customer HAS paid and has no booking. Recover manually.`
            ),
            { stripePaymentIntentId, amount: pi.amount / 100 }
          );
          // Into the reconciliation queue (the Sentry event above fired first;
          // markTerminal can throw), exactly like the `failed`-row case below —
          // and that transition is what fires the team + customer alert.
          await markTerminal(stripePaymentIntentId, "needs_reconciliation", "expired row for a PaymentIntent that carries money", ["expired"]);
          return {
            kind: "needs_reconciliation",
            reason: "expired row for a PaymentIntent that carries money",
            retryable: false,
          };
        }
        return {
          kind: "failed",
          reason: "checkout expired",
          userMessage:
            "This checkout expired and was not completed. You have not been charged — please search again.",
        };
      }
      case "failed": {
        // Still `failed` after Step 4.5 while the PaymentIntent holds money:
        // a reservation number was already recorded, or the row was worked on
        // when a late payment_failed flipped it. Never a quiet "failed" (which
        // stops Stripe redelivering): the customer has paid and has no booking.
        if (pi.status === "requires_capture" || pi.status === "succeeded" || pi.status === "processing") {
          capturePaymentError(
            new Error(
              `PaymentIntent ${stripePaymentIntentId} is ${pi.status} but its pending row is 'failed'${
                row.reslab_reservation_number ? ` with ResLab reservation ${row.reslab_reservation_number} recorded` : ""
              } — the customer HAS paid and has no booking. Recover manually (adopt or cancel the reservation, then capture or release).`
            ),
            { stripePaymentIntentId, amount: pi.amount / 100, fingerprint: ["failed-row-holds-money", stripePaymentIntentId] }
          );
          // Into the reconciliation queue (alert first: markTerminal can throw).
          await markTerminal(stripePaymentIntentId, "needs_reconciliation", "failed row for a PaymentIntent that holds money", ["failed"]);
          return {
            kind: "needs_reconciliation",
            reason: "failed row for a PaymentIntent that holds money",
            retryable: false,
          };
        }
        return {
          kind: "failed",
          reason: `pending row already terminal: ${row.status}`,
          userMessage:
            "This booking could not be completed. If you were charged, our team will contact you.",
        };
      }
      // released_failed, refunded_failed, released_sold_out, refunded_sold_out,
      // suspected_duplicate, needs_reconciliation and capture_ambiguous are
      // answered above by outcomeForSettledStatus.
      case "refunded_after_capture":
        return { kind: "already_refunded" };
      default:
        return {
          kind: "failed",
          reason: `pending row already terminal: ${row.status}`,
          userMessage:
            "This booking could not be completed. If you were charged, our team will contact you.",
        };
    }
  }

  // --- Step 6: claim the mutex ------------------------------------------------
  const claimed = await claimPendingRow(stripePaymentIntentId);
  if (!claimed) {
    // Someone else is mid-fulfilment. The webhook caller MUST surface this as a
    // retryable failure so Stripe redelivers — that redelivery is what finishes
    // the job if the current holder dies. (It covers the common case; the sweep
    // cron covers the rest — abandoned rows and post-retry-budget stragglers.)
    return { kind: "in_progress" };
  }

  // The row and the PaymentIntent must name the same source. The column is
  // NOT NULL DEFAULT 'reslab' since 034; `undefined` only arises from a row
  // object without it (test fakes / a partial select).
  const rowSource = claimed.inventory_source ?? "reslab";
  if (rowSource !== piSource) {
    const reason = `pending row inventory_source=${rowSource} but the PaymentIntent says ${piSource}`;
    capturePaymentError(new Error(`Fulfilment refused for ${stripePaymentIntentId}: ${reason}`), {
      stripePaymentIntentId,
      amount: pi.amount / 100,
    });
    await markTerminal(stripePaymentIntentId, "needs_reconciliation", reason);
    return { kind: "needs_reconciliation", reason, retryable: false };
  }

  try {
    if (isDirect) return await fulfilClaimedDirect(pi, claimed, source);
    // Inside the try: a client payload is already Zod-validated, but a payload
    // reconstructed from the pending row may be invalid (corrupt JSONB, drifted
    // dates). A throw here lands in the catch below and, being neither a
    // DurableStateError nor otherwise self-healing, is marked terminal
    // needs_reconciliation (non-retryable) — the correct outcome for a row that
    // will never parse.
    const payload = withChargedServiceFee(clientPayload ?? payloadFromPendingRow(claimed), pi);
    // Both ids are SERVER-derived (the routes overwrite the client's userId
    // from the session, and the row was staged from the session too). Prefer
    // whichever one actually saw a session: a lapse between staging and
    // completion (sign-out in another tab, a refresh-token blip) must not
    // downgrade a signed-in booking to a guest one. Neither value can come
    // from the client, so this cannot reopen the takeover hole.
    payload.userId = claimed.user_id ?? payload.userId ?? null;
    try {
      compareRequestWithPayment(pi, claimed, payload, clientPayload);
    } catch {
      // Report-only (payment-compare.ts): decides nothing, and must never reach the booking.
    }
    return await fulfilClaimed(pi, claimed, payload, source, input.attribution ?? null);
  } catch (unexpected) {
    // Any escape from the fulfilment path leaves money in an unknown state.
    // Do NOT release blindly — a reservation may exist.
    const err =
      unexpected instanceof Error ? unexpected : new Error(String(unexpected));

    // ALERT FIRST, THEN WRITE. markTerminal can itself throw (it is one of the
    // helpers that raises DurableStateError), and when the underlying cause was
    // a degraded database it reliably does — which previously meant the alert
    // below never ran and the real cause, including "CHARGED with a live ResLab
    // reservation", never reached Sentry.
    capturePaymentError(err, {
      stripePaymentIntentId,
      amount: pi.amount / 100,
    });

    // A DATABASE fault says nothing about whether the booking can succeed, so it
    // must NOT be written terminal — doing so made the 503 we return pointless,
    // because the redelivery would short-circuit at step 5 on the very status we
    // just wrote. Release and let Stripe re-drive it.
    if (err instanceof DurableStateError) {
      return releaseForRetry(stripePaymentIntentId, err.message);
    }

    try {
      await markTerminal(
        stripePaymentIntentId,
        "needs_reconciliation",
        err.message
      );
    } catch (markError) {
      // The row is stuck in `processing`, so any monitor keyed on
      // needs_reconciliation will miss it. Say so explicitly.
      capturePaymentError(
        new Error(
          `Could not mark ${stripePaymentIntentId} needs_reconciliation after: ${err.message}. The row is STUCK in 'processing' and will not appear in the reconciliation queue.`
        ),
        { stripePaymentIntentId, amount: pi.amount / 100 }
      );
    }

    return { kind: "needs_reconciliation", reason: err.message, retryable: false };
  }
}

/**
 * Step 6.5's hold: an earlier ResLab create for this payment began and never
 * recorded an outcome. Money untouched (a hold stays a hold), the cart claim
 * kept until it expires, no ResLab, price or Stripe call. The team alert and
 * the customer's one email go out from the transition (markTerminal).
 */
async function holdUnrecordedAttempt(
  pi: Stripe.PaymentIntent,
  row: PendingRow
): Promise<CreateBookingResult> {
  const piId = pi.id;
  const lastError =
    `An earlier ResLab attempt (started ${row.reslab_attempt_started_at}) has no recorded outcome; ResLab was not called again` +
    (row.last_error ? `. Before: ${row.last_error}` : "");
  // Alert first, then write. One Sentry issue per payment; the lot from the
  // row (the browser's payload is never the source of a report).
  const report = { stripePaymentIntentId: piId, amount: pi.amount / 100, fingerprint: ["reslab-unrecorded-attempt", piId], ownDataOnly: true };
  capturePaymentError(new Error(`Unrecorded ResLab attempt for ${piId}: not re-booking (lot ${row.location_id})`), report);
  try {
    await markTerminalRow(piId, "needs_reconciliation", lastError, ["processing"], {
      timeoutMs: RESLAB_ATTEMPT_WRITE_TIMEOUT_MS,
    });
  } catch (writeError) {
    // Hand back WITHOUT replacing last_error: it can be the row's only copy of a
    // created reservation's number ("… RTL… was CREATED …"). The mark stays, so
    // the next caller is held again and ResLab is never called. The write may
    // instead have committed with only its reply lost, after which no caller
    // would alert: alert now, from the row as claimed (once per payment).
    capturePaymentError(
      new Error(
        `Could not hold ${piId} for a person (${
          writeError instanceof Error ? writeError.message : String(writeError)
        }); handed back with its mark, ResLab not called`
      ),
      report
    );
    await scheduleReconciliationAlert({
      stripePaymentIntentId: piId,
      status: "needs_reconciliation",
      reason: lastError,
      source: "engine",
      row: alertRowFromClaim(row),
    });
    return releaseForRetry(piId, row.last_error || lastError);
  }
  return {
    kind: "needs_reconciliation",
    reason: "an earlier ResLab attempt has no recorded outcome",
    retryable: false,
  };
}

/**
 * Everything after the mutex is held. Split out so the caller can wrap it in a
 * single catch that always lands the row on a terminal status.
 */
async function fulfilClaimed(
  pi: Stripe.PaymentIntent,
  row: PendingRow,
  payload: BookingPayload,
  source: BookingSource,
  /** Cookie attribution from the CLIENT route. The row is the durable source;
   *  this is the fallback when the row carries none — `undefined` (read before
   *  migration 023) OR `null` (staged with no cookie, e.g. by a bundle that
   *  predates capture, or before the fire-and-forget capture POST landed).
   *  Both fall through deliberately: the client cookie was set by the same
   *  browser moments later, so it can only add what the row lacks. */
  clientAttribution: Attribution | null = null
): Promise<CreateBookingResult> {
  const piId = pi.id;
  const attribution: Attribution | null = row.attribution ?? clientAttribution;

  // --- Step 6.5: never call ResLab twice for one payment ----------------------
  // The mark is written just before every create and the number just after. A
  // row claimed with the mark and no number had a create that may have booked:
  // the function was cut off mid-call, or the write of its result (the number,
  // or the ambiguous answer) failed and the row was handed back. ResLab has no
  // idempotency key, so starting over could make a SECOND reservation, and
  // Step 8's fresh price could answer "sold out" (our own first reservation took
  // the space) and release the money of a customer who holds a reservation.
  // Hold the payment for a person instead (holdUnrecordedAttempt).
  const resuming = !!row.reslab_reservation_number;
  if (!resuming && row.reslab_attempt_started_at) return holdUnrecordedAttempt(pi, row);

  // --- Step 7: resume, or claim the cart --------------------------------------
  //
  // The cart claim is taken FIRST — before the settlement deferral below — and
  // deliberately so. It is a lightweight insert with no money and no ResLab side
  // effects, and holding it is what stops a second PaymentIntent fulfilling the
  // same cart while this one is still settling.
  //
  // Claiming AFTER the deferral reopened the Nadia/Jordan double-charge: an async
  // payment would defer without a claim, the impatient customer would rebook on a
  // new PI, that PI would claim the cart, complete, and RELEASE it on success —
  // and when the original payment finally settled, the webhook found the cart free
  // and created a second real reservation and a second charge.
  if (!resuming) {
    const gotCart = await claimCart(cartKey(payload, pi.livemode), piId, pi.livemode);
    if (!gotCart) {
      const release = await releasePayment(pi);
      if (release.released === "deferred") {
        // This PaymentIntent is itself still settling, so it can be neither
        // cancelled nor refunded yet. Leave it non-terminal and hand the mutex
        // back — holding it would stall the next caller for STALE_CLAIM_MS for no
        // reason. When this PI settles it re-drives, and step 7.9 catches the
        // duplicate durably even if the cart claim has since been released.
        return releaseForRetry(
          piId,
          "lost the cart-claim race while still settling; will re-resolve on settlement"
        );
      }
      await markTerminal(
        piId,
        "suspected_duplicate",
        "another PaymentIntent already owns this cart"
      );
      // No customer details in a Sentry title (they are on the pending row,
      // found by the PaymentIntent id).
      capturePaymentError(
        new Error(
          `Duplicate cart detected — ${piId} ${release.released} (lot ${payload.locationId}, ${payload.fromDate} to ${payload.toDate})`
        ),
        { stripePaymentIntentId: piId, amount: pi.amount / 100 }
      );
      return { kind: "suspected_duplicate" };
    }
  }

  // --- Step 7.5: defer the rest while the payment is still settling ------------
  // Everything past this point is irreversible — a real ResLab reservation, a
  // capture, a booking row, emails. None of it may happen until the money is
  // known to be arriving. Previously this check sat AFTER the ResLab call, so an
  // async (bank-backed) payment created a billable reservation before settlement,
  // and if the payment then failed nothing released it: `payment_failed` only
  // inspects `bookings`, and no booking row exists on this path.
  //
  // The cart claim above is KEPT while deferred — that is what reserves this cart
  // for this PaymentIntent until it settles. It expires on its own after
  // CART_CLAIM_WINDOW_MS, and `payment_intent.canceled` / `payment_failed`
  // release it explicitly.
  if (pi.status === "processing") return handBackWhileSettling(piId, row);

  // NOTE — no timing-independent "already booked this cart?" auto-refund here.
  //
  // A previous revision matched any confirmed booking with the same
  // email + lot + dates within a 7-day window and auto-cancelled/refunded the
  // new PaymentIntent as a duplicate. But email + lot + dates CANNOT tell "the
  // same cart settling twice" from "a genuine second purchase" — every
  // reservation is number_of_spots: 1, so a family parking two cars MUST check
  // out twice with that identical tuple. It refunded those real customers, and
  // had no livemode filter (bookings had no environment column then), so a
  // staging test booking could refund a live customer.
  //
  // Prevention stays where it belongs: the cart_claims lock (CART_CLAIM_WINDOW_MS)
  // stops the realistic rapid double-submit. The only case it misses — an async
  // payment settling AFTER its claim expired and re-booking — is NOT reachable
  // today (no async/BNPL methods are enabled; cards resolve to requires_capture,
  // not a multi-day `processing`). If it ever becomes reachable, the
  // duplicateBookings monitor (detect-payment-anomalies, plate-aware) surfaces it
  // for MANUAL review — an alert, never an automatic refund on a heuristic match.

  // --- Step 7.7: what the customer actually paid for -------------------------
  // Decided from the PaymentIntent before anything irreversible, and threaded
  // through the price refresh, the booking row, the PG capture and the emails
  // so all four describe the same tier at the same premium. Sits AFTER the
  // settlement deferral above so a still-settling PI never reaches
  // releasePayment from here (that path would hold the row mutex).
  const chargedResolution = resolveChargedProtection(pi, payload);
  if (!chargedResolution.ok) {
    const detail = `PaymentIntent protection metadata is inconsistent: ${chargedResolution.detail}`;
    if (resuming) {
      // A reservation already exists; releasing the money now would strand it.
      // Escalate (outer catch → needs_reconciliation) rather than guess.
      throw new Error(`${detail} (on resume)`);
    }
    const release = await releasePayment(pi);
    // Unreachable in practice (Step 7.5 already deferred a processing PI), kept
    // so the exhaustive release result stays type-checked.
    if (release.released === "deferred") return { kind: "deferred" };
    // Alert first, then write: markTerminal can throw DurableStateError.
    capturePaymentError(new Error(`Fulfilment blocked before booking: ${detail}`), {
      stripePaymentIntentId: piId,
      amount: pi.amount / 100,
    });
    await markTerminal(
      piId,
      release.released === "refunded" ? "refunded_failed" : "released_failed",
      detail
    );
    await releaseCart(piId);
    return {
      kind: "failed",
      reason: detail,
      userMessage: `We couldn't verify your protection selection. ${
        release.released === "refunded" ? RESTART_REFUNDED : RESTART_NOT_CHARGED
      }`,
    };
  }
  const charged = chargedResolution.charged;

  // --- Step 7.8: the lot's currency, as stamped on the PaymentIntent ---------
  // A lot ResLab prices in Canadian dollars was charged in US dollars at the
  // rate stamped at checkout; every ResLab figure below is converted with THAT
  // rate, never the current one. "absent" is a PaymentIntent from before the
  // stamp existed (only US lots were sold then): no conversion, as before. A
  // stamp that cannot be trusted is never guessed at. On a first attempt it is
  // refused here, before ResLab is called, while refusing still costs the
  // customer nothing; on a resume the reservation already exists, so it
  // goes to reconciliation instead.
  const fxStamp = readFxStamp(pi.metadata);
  if (fxStamp.kind === "invalid") {
    const detail = "PaymentIntent currency stamp is unusable";
    if (resuming) {
      // A reservation already exists; releasing the money now would strand it.
      throw new Error(`${detail} (on resume)`);
    }
    const release = await releasePayment(pi);
    if (release.released === "deferred") return { kind: "deferred" };
    // Alert first, then write: markTerminal can throw DurableStateError.
    capturePaymentError(new Error(`Fulfilment blocked before booking: ${detail}`), {
      stripePaymentIntentId: piId,
      amount: pi.amount / 100,
    });
    await markTerminal(
      piId,
      release.released === "refunded" ? "refunded_failed" : "released_failed",
      detail
    );
    await releaseCart(piId);
    return {
      kind: "failed",
      reason: detail,
      userMessage: `We couldn't verify this booking's price. ${
        release.released === "refunded" ? RESTART_REFUNDED : RESTART_NOT_CHARGED
      }`,
    };
  }
  const fxRate: FxRate | null = fxStamp.kind === "cad" ? fxStamp.rate : null;

  // --- Step 8: price + inventory refresh --------------------------------------
  // Whether a promo stamp was checked against a fresh price here; when not,
  // Step 9.5 checks it against the reservation before capture.
  let stampChecked = false;
  if (!resuming) {
    const check = await refreshCost(pi, payload, charged, fxRate);
    if (check.blocked) {
      const release = await releasePayment(pi);
      if (release.released === "deferred") return { kind: "deferred" };
      const terminal =
        release.released === "refunded"
          ? check.soldOut
            ? "refunded_sold_out"
            : "refunded_failed"
          : check.soldOut
          ? "released_sold_out"
          : "released_failed";
      // Alert first, then write: markTerminal can throw DurableStateError.
      capturePaymentError(
        new Error(`Fulfilment blocked before booking: ${check.reason}`),
        { stripePaymentIntentId: piId, amount: pi.amount / 100, ...(check.fingerprint && { fingerprint: check.fingerprint }) }
      );
      await markTerminal(piId, terminal, check.reason);
      await releaseCart(piId);
      return check.soldOut
        ? soldOutOutcome(release.released === "refunded")
        : {
            kind: "failed",
            reason: check.reason,
            // A refunded customer is told so (sold out too: soldOutOutcome).
            userMessage: release.released === "refunded" ? check.userMessage.refunded : check.userMessage.released,
          };
    }
    if (check.freshToken) payload.costsToken = check.freshToken;
    stampChecked = check.stampChecked;
  }

  // --- Step 9: ResLab reservation ---------------------------------------------
  let reservation: ReslabReservation;

  if (resuming) {
    // A previous attempt created the reservation but died before capture. Adopt
    // it — re-creating would double-book, since ResLab has no idempotency key.
    //
    // RE-FETCH rather than fabricate. This used to construct a two-field stub and
    // cast it to ReslabReservation, which left `history` undefined — so the
    // booking row stored due_at_location = $0, the confirmation email told the
    // customer $0 was due at the lot, and Park Guard enrolment ALWAYS skipped
    // (its address fields come only from history.location). getReservation is a
    // GET and therefore safe to repeat, unlike the POST this path is avoiding.
    try {
      reservation = await reslab.getReservation(row.reslab_reservation_number!);
    } catch (refetchError) {
      // We know a reservation exists but cannot read it back, so we can neither
      // bill it correctly nor enrol Park Guard. Do not guess at the amounts.
      //
      // RETRYABLE, not terminal. This is a GET on a path that never calls
      // createReservation, so re-attempting carries zero double-booking risk —
      // the textbook retryable case. ResLab's transient 502s are documented on
      // this codebase (2026-06-29), and marking terminal here poisoned a fully
      // recoverable booking (reservation live, authorization held) into manual
      // ops while the hold quietly expired.
      capturePaymentError(
        new Error(
          `Resume could not re-read ResLab reservation ${row.reslab_reservation_number} for ${piId}. The reservation EXISTS; do NOT re-create it. Retrying.`
        ),
        { stripePaymentIntentId: piId, amount: pi.amount / 100 }
      );
      return releaseForRetry(
        piId,
        `resume re-fetch failed for ${row.reslab_reservation_number}: ${
          refetchError instanceof Error ? refetchError.message : String(refetchError)
        }`
      );
    }
  } else {
    // Record that a ResLab attempt began BEFORE making it. Reopening a declined
    // row (reviveDeclinedRow, the pending route's re-stage) refuses a row with
    // this set, because a reservation may exist. A failed or missed write used
    // to go unnoticed and the create went ahead without it (Dec 10, 2026 review,
    // Medium): now nothing is sent to ResLab, so nothing can exist, and the claim
    // is handed back for a retry.
    const supabase = await createAdminClient();
    let markWrite = supabase
      .from("pending_bookings")
      .update({ reslab_attempt_started_at: new Date().toISOString() })
      .eq("stripe_payment_intent_id", piId)
      .eq("status", "processing");
    // Pinned to this caller's claim, like the hand-back below: once the mark's
    // write is abandoned at its timeout, the hand-back can reach the database
    // first, and a late mark must not land on the handed-back row (the next
    // caller's guard would hold a payment ResLab never saw). It also stops a
    // create by a caller whose claim was taken.
    if (row.claimed_at) markWrite = markWrite.eq("claimed_at", row.claimed_at);
    const marker = await markWrite
      .select("stripe_payment_intent_id")
      // Bounded, so a stalled write ends in the hand-back below (mark cleared)
      // rather than in the 60 s kill (mark maybe set: a needless guard hold).
      .abortSignal(AbortSignal.timeout(RESLAB_ATTEMPT_WRITE_TIMEOUT_MS))
      .maybeSingle();
    if (marker.error || !marker.data) {
      const why = marker.error ? marker.error.message : "no row matched (not this caller's claim)";
      capturePaymentError(
        new Error(
          `Could not record that a ResLab attempt began for ${piId} (${why}). ResLab was NOT called; the claim was handed back for a retry.`
        ),
        { stripePaymentIntentId: piId, amount: pi.amount / 100, fingerprint: ["reslab-attempt-marker-failed"], ownDataOnly: true }
      );
      // The write may have committed with only its reply lost. ResLab was not
      // called, and Step 6.5 proved the mark was empty when this caller claimed
      // the row, so clear it (pinned to this claim): else the next caller's
      // guard would hold a payment that never reached ResLab.
      return releaseForRetry(piId, `could not record the ResLab attempt marker: ${why}`, {
        clearAttemptMarkOfClaim: row.claimed_at,
      });
    }

    // Timed for the "system seems down" rule: only a fast answer is a definite no.
    const attemptStartedAt = performance.now();
    try {
      reservation = await createReslabReservation(payload);
    } catch (reslabError) {
      const elapsedMs = performance.now() - attemptStartedAt;
      const failure = classifyReslabError(reslabError, elapsedMs);

      if (!failure.definitive) {
        // AMBIGUOUS. A reservation may exist. Do not retry, do not release —
        // cancelling a hold for a reservation that DID commit means we owe
        // ResLab with no way to collect. Leave the authorization live and let
        // ops resolve inside the hold window.
        // Alert first, then write: markTerminal can throw DurableStateError.
        // The Sentry title carries no customer details (TRIPLY-3P showed an
        // email): the pending row has them, by PI id.
        // One Sentry issue per lot (Dec 10, 2026 review, Medium): grouped by
        // stack trace, every lot's ambiguous failure folded into one old,
        // resolved issue and could raise no new-issue alert.
        capturePaymentError(
          new Error(
            `AMBIGUOUS ResLab failure for ${piId} — reservation may or may not exist. Authorization left INTACT for manual reconciliation. Lot ${payload.locationId}, ${payload.fromDate} to ${payload.toDate}; ResLab answered in ${Math.round(elapsedMs)} ms`
          ),
          { stripePaymentIntentId: piId, amount: pi.amount / 100, fingerprint: ["reslab-ambiguous", String(payload.locationId)], ownDataOnly: true }
        );
        // Stored redacted, as on the definitive path below: ResLab's body can
        // echo the customer's email, plate or phone, and last_error is read by
        // the daily digest and the team alert. The body is unbounded (a WAF
        // page) and the email pattern slows sharply on a long unbroken run, so
        // the input is bounded first — at twice what is kept, then the REDACTED
        // text is cut: an address cut in half at the first bound no longer
        // matches the pattern, but it can only reach the kept 2,000 if
        // redaction shrank the text by over 2,000 characters (pass-2 review).
        const rawAmbiguous = reslabError instanceof Error ? reslabError.message : String(reslabError);
        // Only ResLab's text is redacted: our own prefix carries no customer
        // details, and the redaction reads a timestamp's "13T10" as a plate.
        const ambiguousError =
          `ResLab ambiguous failure after ${Math.round(elapsedMs)} ms: ${redactForDigest(rawAmbiguous.slice(0, 4000))}`.slice(0, 2000);
        try {
          await markTerminalRow(piId, "needs_reconciliation", ambiguousError, ["processing"], {
            timeoutMs: RESLAB_ATTEMPT_WRITE_TIMEOUT_MS,
          });
        } catch (writeError) {
          // As after the number's writes: this write may have saved with only
          // its reply lost, and then no caller would ever alert. Alert now from
          // the row as claimed (once per payment). If it really failed, the
          // outer catch hands the row back with its mark, and the next
          // caller's guard holds it.
          await scheduleReconciliationAlert({
            stripePaymentIntentId: piId,
            status: "needs_reconciliation",
            reason: ambiguousError,
            source: "engine",
            row: alertRowFromClaim(row),
          });
          // Carries ResLab's (redacted) answer into the hand-back's last_error,
          // where the next caller's guard keeps it ("Before: …").
          throw new DurableStateError(
            "needs_reconciliation after an ambiguous ResLab answer",
            `${ambiguousError} Then: ${writeError instanceof Error ? writeError.message : String(writeError)}`
          );
        }
        return {
          kind: "needs_reconciliation",
          reason: "ResLab ambiguous failure",
          retryable: false,
        };
      }

      // DEFINITIVE rejection — nothing was created, money can be released safely.
      const release = await releasePayment(pi);
      if (release.released === "deferred") return { kind: "deferred" };

      if (failure.propertyDown) {
        // The lot's system was down (isPropertyDown): a definite no since PR 2
        // of the 2026-12-04 plan. What the customer, the row and the team are
        // told is chosen here, from what the release did.
        const money: PropertyDownMoney = release.released === "cancelled" ? "released" : release.released;
        const moneyWords = PROPERTY_DOWN_MONEY_WORDS[money];
        const terminal = money === "refunded" ? "refunded_failed" : "released_failed";
        // ONE Sentry issue per lot; it replaces the generic "rejected" event
        // below for this case. Alert first, then write.
        capturePaymentError(
          new Error(
            `ResLab lot ${payload.locationId} refused a booking: property system down (${moneyWords}; ResLab answered in ${Math.round(elapsedMs)} ms)`
          ),
          {
            stripePaymentIntentId: piId,
            amount: pi.amount / 100,
            fingerprint: ["reslab-property-down", String(payload.locationId)],
            ownDataOnly: true,
          }
        );
        const alertWith = (alertRow: ReconciliationAlertRow): PropertyDownAlertInput => ({
          stripePaymentIntentId: piId,
          lotId: payload.locationId,
          money,
          amountCents: pi.amount,
          currency: pi.currency,
          usdLabel: fxStamp.kind === "cad",
          elapsedMs,
          livemode: pi.livemode,
          fallbackEmail: pi.metadata?.customerEmail ?? null,
          row: alertRow,
        });
        const answer: CreateBookingResult = {
          kind: "failed",
          reason: "ResLab property system down",
          userMessage: money === "refunded" ? PROPERTY_DOWN_REFUNDED : PROPERTY_DOWN_NOT_CHARGED,
        };
        let moved: ReconciliationAlertRow | null;
        try {
          moved = await markTerminalRow(piId, terminal, `${PROPERTY_DOWN_STORED}: ${moneyWords} — ${failure.detail}`, ["processing"], {
            timeoutMs: RESLAB_ATTEMPT_WRITE_TIMEOUT_MS,
          });
        } catch (writeError) {
          // The money is released but the row could not say so, and every later
          // caller finds the payment already released and stops: nobody else
          // would tell the customer. Tell them (and the team) from the claimed
          // row now — the email's idempotency key stops a second copy — and give
          // this caller the true answer. Not rethrown: the money is settled, so a
          // retry has nothing to do, and the outer catch would answer "please
          // don't rebook". The row stays `processing` under this claim; the sweep
          // closes it (`expired`, PI canceled) once the claim goes stale.
          capturePaymentError(
            new Error(
              `Payment for ${piId}: ${moneyWords} after lot ${payload.locationId}'s system was down, but the row could not be marked ${terminal} (${
                writeError instanceof Error ? writeError.message : String(writeError)
              }). The customer and the team are told from the claimed row.`
            ),
            { stripePaymentIntentId: piId, amount: pi.amount / 100, fingerprint: ["reslab-property-down-row-write", piId], ownDataOnly: true }
          );
          await schedulePropertyDownAlert(alertWith(alertRowFromClaim(row)));
          await releaseCart(piId);
          return answer;
        }
        // Only the caller whose write moved the row tells the team and the
        // customer, after the response; a racing caller alerts nothing.
        if (moved) await schedulePropertyDownAlert(alertWith(moved));
        await releaseCart(piId);
        return answer;
      }

      const terminal =
        release.released === "refunded"
          ? failure.soldOut
            ? "refunded_sold_out"
            : "refunded_failed"
          : failure.soldOut
          ? "released_sold_out"
          : "released_failed";
      // What we STORE and ALERT is redacted: ResLab's message can echo the
      // customer's email/plate/phone, and last_error is read by the daily
      // digest and Sentry. The customer still sees the unredacted userMessage.
      const storedReason = redactForDigest(
        failure.detail ? `${failure.userMessage} — ${failure.detail}` : failure.userMessage
      );

      if (!failure.soldOut) {
        // A definitive non-sold-out rejection is a lost sale that is usually OUR
        // payload (a field the lot names differently), not inventory. Loud, and
        // ALERT FIRST, THEN WRITE: markTerminal can throw DurableStateError and
        // the alert must not depend on the database being healthy.
        capturePaymentError(
          new Error(`ResLab rejected the reservation (auth released): ${storedReason}`),
          { stripePaymentIntentId: piId, amount: pi.amount / 100 }
        );
      }
      await markTerminal(piId, terminal, storedReason);
      await releaseCart(piId);
      return failure.soldOut
        ? soldOutOutcome(release.released === "refunded")
        : {
            kind: "failed",
            reason: "ResLab rejected the reservation",
            userMessage: failure.userMessage,
          };
    }

    // Record it at once (tried in place; on total failure the row is parked
    // with the number), so a crash a moment later resumes instead of holding.
    const unrecorded = await recordNewReservationNumber(pi, row, reservation.reservation_number);
    if (unrecorded) return unrecorded;
  }

  // From here on, the source-neutral view of the reservation. Converted ONLY
  // now — after the number is recorded and outside both try blocks — so a
  // conversion fault cannot leave a live reservation unrecorded (the next
  // caller's guard would then hold a booking that worked; review lesson 19).
  // fromReslab itself never throws — with a rate it converts the
  // reservation's Canadian-dollar figures; when it cannot, it nulls the money
  // and says so in `fx` (Step 9.4 reports it).
  let fr = fromReslab(reservation, fxRate);
  // Once per NEW reservation: a resume adopts one that was already compared.
  if (!resuming) {
    try {
      compareReservationWithPayment(pi, fr, charged);
    } catch {
      // Report-only (payment-compare.ts): decides nothing, and must never reach the booking.
    }
  }

  // --- Step 9.4: the reservation's currency against the stamp — BEFORE capture
  // The reservation says which currency its lot is priced in. If that is not
  // the currency the PaymentIntent was stamped (and charged) for, or the
  // figures of a converted lot would not convert, the amount on the card is
  // not known to be right: the reservation is live, so it goes to the
  // reconciliation queue with the authorization intact, like a refused promo
  // stamp below. A payment that is already captured (a Link payment created
  // before Link got manual capture, one made with DISABLE_MANUAL_CAPTURE on, or
  // one an earlier attempt captured) has no hold left to keep: it books, the
  // problem is reported per PaymentIntent,
  // and the reservation's figures — known to be in the wrong currency — are
  // NOT written anywhere: the row and the emails fall back to the checkout
  // page's figures, which are what the card was charged. (The create
  // response's `dueNow`, which nothing reads, then leaves out the parking.)
  const currencyProblem = currencyMismatch(fxStamp, fr);
  if (currencyProblem) {
    const detail = `reservation currency check failed before capture: ${currencyProblem}`;
    capturePaymentError(
      new Error(
        pi.status === "requires_capture"
          ? `${detail}. ResLab reservation ${fr.number} is LIVE; payment NOT captured — authorization left intact. Reconcile by hand.`
          : `${detail}. ResLab reservation ${fr.number} is live and the payment was ALREADY captured — check the amount charged by hand.`
      ),
      {
        stripePaymentIntentId: piId,
        amount: pi.amount / 100,
        fingerprint: ["reslab-currency", "before-capture", piId],
      }
    );
    if (pi.status === "requires_capture") {
      await markTerminal(piId, "needs_reconciliation", detail);
      return { kind: "needs_reconciliation", reason: detail, retryable: false };
    }
    fr = {
      ...fr,
      money: { subtotal: null, taxTotal: null, feesTotal: null, grandTotal: null, dueAtLocation: null, longTermDiscount: null },
    };
  }

  // --- Step 9.5: a promo stamp Step 8 did not check — BEFORE the capture -----
  // A resume skips Step 8, and Step 8 proceeds when ResLab is unreachable or
  // its price unreadable. A stamp refused here must not be captured and then
  // recorded by a fallback rule: the reservation is live, so it goes to the
  // reconciliation queue (Discord + customer email, PR #133) with the
  // authorization intact — the same route as an ambiguous ResLab failure.
  // Only while the authorization is still uncaptured. A PaymentIntent already
  // `succeeded` — auto-captured on the FIRST attempt (a Link payment created
  // before Link got manual capture, or manual capture switched off by
  // DISABLE_MANUAL_CAPTURE), or captured by an earlier attempt
  // whose booking insert failed — has nothing left to protect, and refusing
  // here would strand a paid customer with no booking row. That case books,
  // and appliedPromoDiscount bounds the stamp against this reservation (or
  // the checked checkout figures), records the discount from the charge when
  // it refuses, and the refusal is reported per PaymentIntent.
  if (!stampChecked && pi.status === "requires_capture") {
    const refused = stampRefusedBeforeCapture(pi, payload, fr, charged);
    if (refused) {
      const detail = `promo discount stamp refused before capture (${refused.cause}): ${refused.detail}`;
      // Alert first, then write: markTerminal can throw DurableStateError.
      capturePaymentError(
        new Error(
          `${detail}. ResLab reservation ${fr.number} is LIVE; payment NOT captured — authorization left intact. Reconcile by hand.`
        ),
        {
          stripePaymentIntentId: piId,
          amount: pi.amount / 100,
          // One issue per PaymentIntent: each is a live reservation on a held
          // card that a person must resolve (runbook § 32).
          fingerprint: ["promo-discount-stamp", "before-capture", refused.cause, piId],
        }
      );
      await markTerminal(piId, "needs_reconciliation", detail);
      return { kind: "needs_reconciliation", reason: detail, retryable: false };
    }
  }

  // --- Step 10: CAPTURE — the customer's money moves here, and only here ------
  if (pi.status === "requires_capture") {
    let captured: Stripe.PaymentIntent | null = null;
    try {
      captured = await capturePaymentIntent(piId);
    } catch (captureError) {
      // Stripe can capture successfully and then fail to return the response.
      // Re-retrieve before deciding anything — rolling back on an ambiguous
      // capture result is how you charge someone and delete their booking.
      const fresh = await stripe.paymentIntents
        .retrieve(piId)
        .catch(() => null);

      if (fresh?.status === "succeeded") {
        // The capture actually worked. Carry on; do NOT roll back.
      } else if (fresh?.status === "requires_capture") {
        // Definitively not captured. The reservation exists but is unpaid.
        await markTerminal(
          piId,
          "capture_ambiguous",
          `Capture failed with reservation ${fr.number} live`
        );
        capturePaymentError(
          new Error(
            `CAPTURE FAILED after ResLab reservation ${fr.number} was created (${piId}). Reservation is live and UNPAID — cancel it or re-attempt capture within the hold window.`
          ),
          { stripePaymentIntentId: piId, amount: pi.amount / 100 }
        );
        return {
          kind: "needs_reconciliation",
          reason: "capture failed after reservation created",
          retryable: false,
        };
      } else {
        await markTerminal(
          piId,
          "capture_ambiguous",
          `Capture result unknown for reservation ${fr.number}`
        );
        capturePaymentError(
          new Error(
            `CAPTURE RESULT UNKNOWN for ${piId} with reservation ${fr.number} live. Do not roll back without checking Stripe manually.`
          ),
          { stripePaymentIntentId: piId, amount: pi.amount / 100 }
        );
        return {
          kind: "needs_reconciliation",
          reason: "capture result unknown",
          retryable: false,
        };
      }
    }
    // Report only (null = the capture threw and the re-read said `succeeded`).
    if (captured) reportCaptureNotSucceeded(captured, fr.number, "reslab");
  }
  // pi.status === "succeeded" — already captured: by an earlier attempt of this
  // engine that died before the booking insert (the common case), a Link
  // payment created before Link got manual capture, the DISABLE_MANUAL_CAPTURE
  // break-glass, or a pre-cutover automatic PI. Nothing to do; fall through to
  // persistence.
  //
  // `processing` cannot reach here: it returns `deferred` at step 6.5, before
  // anything irreversible happens.

  // --- Step 11: persist -------------------------------------------------------
  // Carry the promo through from PI metadata so the booking records the discount
  // that was actually charged (migration 016). `promoCode` is stamped as typed;
  // uppercase it to match promo_codes.code. `discountPercent` is present only for
  // a valid, applied promo — clamp defensively. `discountCents`, when stamped,
  // is the authority (appliedPromoDiscount checks it against this reservation).
  const rawDiscountPercent = parseFloat(pi.metadata?.discountPercent ?? "0");
  const promo: AppliedPromo = {
    code: redeemedPromoCode(pi),
    discountPercent:
      Number.isFinite(rawDiscountPercent) &&
      rawDiscountPercent > 0 &&
      rawDiscountPercent <= 100
        ? rawDiscountPercent
        : 0,
    stampedDiscount: readStampedDiscount(pi.metadata),
    checkoutFigures: checkedCheckoutFigures(pi, charged),
    // The real charge, in cents — the source of truth for what the customer
    // paid, so the stored discount reconciles to Stripe exactly.
    chargedCents: pi.amount,
  };
  // The emails' (and the response's) discount comes from the same pure
  // derivation persistBooking uses — NOT from its result: a persistence failure
  // must never zero the discount in a permanent email (cost-breakdown plan v2 §3).
  // Derived BEFORE the insert so its warnings are reported even if this
  // invocation dies inside persistBooking (a Park Guard timeout after the row
  // is written would otherwise lose them: the re-drive finds the row and never
  // gets here again).
  const appliedDiscount = appliedPromoDiscount(payload, fr, charged, promo);
  // Reported once here (the derivation is pure and runs for the row too). The
  // money has moved, so a doubtful stamp cannot refuse the booking any more —
  // the row and receipt follow appliedPromoDiscount's rule, and we look. A
  // refused stamp reaches here only on a payment captured before Step 9.5
  // could check it (auto-capture with ResLab's price unreadable, or a
  // captured resume); each one needs its row repaired, so it gets its own
  // Sentry issue per PaymentIntent. A price that moved is not a fault: warning.
  for (const warning of appliedDiscount.stampWarnings) {
    if (warning.kind === "price_moved") {
      captureBookingError(
        new Error(`Promo discountCents price_moved on ${piId} (reservation ${fr.number}): ${warning.detail}`),
        { step: "checkout", airportCode: payload.airportCode, fingerprint: ["promo-discount-stamp", "price_moved"], level: "warning" }
      );
      continue;
    }
    capturePaymentError(
      new Error(`Promo discountCents ${warning.kind} on ${piId} (reservation ${fr.number}): ${warning.detail}`),
      {
        stripePaymentIntentId: piId,
        amount: pi.amount / 100,
        // Per PaymentIntent where the row itself may need a look.
        fingerprint:
          warning.kind === "refused" || warning.kind === "unverified"
            ? ["promo-discount-stamp", warning.kind, piId]
            : ["promo-discount-stamp", warning.kind],
      }
    );
  }
  const persisted = await persistBooking(payload, fr, charged, pi.livemode, promo, attribution);

  if (persisted.duplicatePaymentIntent) {
    // 23505 on the insert. Look the booking up by PaymentIntent: a row for THIS
    // payment is a concurrent caller's success — report ITS number. No row means
    // a different UNIQUE fired (the reservation number on another booking):
    // money is captured and the reservation is live, so reconcile by hand.
    const existingNumber = await bookingNumberForPi(piId);
    if (existingNumber) {
      await markTerminal(piId, "completed");
      await releaseCart(piId);
      return { kind: "already_exists", reservationNumber: existingNumber };
    }
    capturePaymentError(
      new Error(
        `CHARGED with a live ResLab reservation (${fr.number}) but the booking insert hit a UNIQUE that is not this payment's (${piId}) — reservation number already stored on another booking. Repair manually.`
      ),
      { stripePaymentIntentId: piId, amount: pi.amount / 100 }
    );
    await markTerminal(piId, "needs_reconciliation", "bookings insert 23505 with no row for this PaymentIntent");
    await releaseCart(piId);
    return { kind: "needs_reconciliation", reason: "booking insert hit another booking's reservation number", retryable: false };
  }

  if (persisted.bookingInsertFailed) {
    // Money is captured and the reservation is live. A refund here would strand
    // a real ResLab booking the customer will try to use. Escalate instead.
    capturePaymentError(
      new Error(
        `CHARGED with a live ResLab reservation (${fr.number}) but no bookings row for ${piId}. Customer WILL arrive at the lot. Retrying; repair manually if it does not clear.`
      ),
      { stripePaymentIntentId: piId, amount: pi.amount / 100 }
    );

    // A constraint violation will be rejected identically on every redelivery.
    // Retrying it burns Stripe's whole ~3-day budget and then parks the row at
    // `pending` with nothing left to re-drive it — and its cart claim stays live,
    // so the customer's next attempt at that lot and those dates gets refunded as
    // a duplicate. Go terminal so the reconciliation queue picks it up instead.
    if (persisted.bookingInsertPermanent) {
      await markTerminal(
        piId,
        "needs_reconciliation",
        "booking row insert rejected permanently (constraint violation) after capture"
      );
      await releaseCart(piId);
      return {
        kind: "needs_reconciliation",
        reason: "booking insert rejected permanently after capture",
        retryable: false,
      };
    }

    // Otherwise RETRYABLE. persistBooking reports Supabase failures as a flag
    // rather than throwing, so the purest database-fault class in the flow never
    // becomes a DurableStateError and used to be written terminal — leaving a
    // charged customer with a real parking spot, no confirmation email, and no
    // admin visibility, repairable only by hand. The architecture already
    // recovers this on a re-drive: step 7 resumes onto the recorded reservation,
    // step 9 re-fetches over a GET, step 10 skips capture because the PI is
    // already succeeded, and step 11 retries the insert.
    return releaseForRetry(piId, "booking row insert failed after capture");
  }

  // --- Step 12: emails — only on a genuinely new booking ----------------------
  if (!row.email_sent) {
    const { customerEmailSent } = await sendBookingEmails(
      // The admin notification prints the airport; the client's value is
      // "RESLAB" (lot-id prefix), so report the code the row actually got.
      persisted.airportCode ? { ...payload, airportCode: persisted.airportCode } : payload,
      fr,
      persisted.pgSyncStatus,
      charged,
      {
        // What Stripe charged — the anchor the email's breakdown must add up to.
        anchorChargedCents: promo.chargedCents,
        promoDiscount: appliedDiscount.discountAmount,
        promoCode: appliedDiscount.promoCode,
        discountPercent: promo.discountPercent,
        stampedDiscount: promo.stampedDiscount,
      }
    );
    if (customerEmailSent) await markEmailSent(piId);
  }

  await markTerminal(piId, "completed");
  await releaseCart(piId);

  captureBookingSuccessBreadcrumb(source, fr.number);

  return {
    kind: "created",
    reservationNumber: fr.number,
    reservation: buildReservationResponse(
      payload,
      fr,
      persisted.pgIdentifier,
      charged,
      appliedDiscount.discountAmount
    ),
  };
}

/**
 * Step 7.5: the payment is still settling. Hand the pending-row mutex back —
 * nothing irreversible has happened, so the next caller must not wait out
 * STALE_CLAIM_MS — and keep the cart claim, which reserves this cart for this
 * PaymentIntent until it settles.
 */
async function handBackWhileSettling(piId: string, row: PendingRow): Promise<CreateBookingResult> {
  // Hand the pending-row mutex back, though. Nothing irreversible has happened,
  // so there is no reason to make the next caller wait out the full
  // STALE_CLAIM_MS (90s) to steal a claim we are no longer using — that stalled
  // every async-payment booking and burned a webhook redelivery.
  const supabase = await createAdminClient();
  let handBack = supabase
    .from("pending_bookings")
    .update({ status: "pending", claimed_at: null })
    .eq("stripe_payment_intent_id", piId)
    .eq("status", "processing");

  // Pin to the claim WE took, so we cannot hand back a claim another caller
  // legitimately stole in the meantime. That requires an invocation to outlive
  // STALE_CLAIM_MS (90s), which every route's maxDuration=60 prevents — but the
  // guarantee belongs in the query, not in an undocumented coupling between two
  // constants in different files. claimPendingRow always sets claimed_at, so
  // the null branch is unreachable; it degrades to the status-only guard rather
  // than sending an empty string to a timestamptz column.
  if (row.claimed_at) {
    handBack = handBack.eq("claimed_at", row.claimed_at);
  }

  const { error } = await handBack;
  if (error) throw new DurableStateError("defer claim release", error.message);
  return { kind: "deferred" };
}

/** What a blocked refresh tells the customer — chosen by what happened to the
 *  payment: an already-captured PaymentIntent (a Link payment created before
 *  Link got manual capture, the break-glass, or pre-cutover) is REFUNDED, not released, and
 *  must never be told "You have not been charged". */
interface BlockedMessages {
  released: string;
  refunded: string;
}

type RefreshResult =
  | {
      blocked: false;
      freshToken?: string;
      /** True when a `discountCents` stamp was checked against a fresh ResLab
       *  price here. False on every path that did not (no stamp, ResLab
       *  unreachable or unreadable): Step 9.5 then checks the stamp against the
       *  reservation itself before capture. */
      stampChecked: boolean;
    }
  | {
      blocked: true;
      soldOut: boolean;
      reason: string;
      userMessage: BlockedMessages;
      /** Sentry grouping for a promo-stamp refusal (one issue per cause). */
      fingerprint?: string[];
    };

// RESTART_NOT_CHARGED / RESTART_REFUNDED are declared with the settled answers
// near the top of this file (one copy of each customer sentence).

/** The customer's wording per refusal cause (promo plan Part 1 review, fix 5). */
const STAMP_REFUSAL_WORDING: Record<StampRefusalCause, string> = {
  stamp_invalid: "We couldn't read the promo discount on your payment.",
  stamp_inconsistent: "The promo discount on your payment doesn't match the amount authorized.",
  stamp_exceeds_checkout_online_parking:
    "Your promo discount is more than the parking you'd pay online for this booking, so it can't be applied here.",
};

function stampBlocked(cause: StampRefusalCause, detail: string): Extract<RefreshResult, { blocked: true }> {
  const wording = STAMP_REFUSAL_WORDING[cause];
  return {
    blocked: true,
    soldOut: false,
    reason: `promo discount stamp refused (${cause}): ${detail}`,
    userMessage: { released: `${wording} ${RESTART_NOT_CHARGED}`, refunded: `${wording} ${RESTART_REFUNDED}` },
    fingerprint: ["promo-discount-stamp", "refresh", cause],
  };
}

/**
 * The parking paid online dropped below a stamped discount that checkout's own
 * figures vouch for. Not a block: the drift guard is one-directional — the
 * customer pays what they authorized, which is MORE than the new price, and
 * the discount still never came out of the service fee at checkout's price.
 * Seen, once per class, below error level.
 */
function reportStampPriceDrop(pi: Stripe.PaymentIntent, payload: BookingPayload, detail: string): void {
  captureBookingError(
    new Error(`Promo discountCents exceeds the current online parking on ${pi.id} (${detail}) — a price drop; booking at the authorized amount`),
    {
      step: "checkout",
      airportCode: payload.airportCode,
      fingerprint: ["promo-discount-stamp", "price_drop_below_stamp"],
      level: "warning",
    }
  );
}

/**
 * Step 9.4. Why the reservation's own currency disagrees with the stamp the
 * PaymentIntent was charged under, or null when they agree. A reservation that
 * does not state its currency (null) is not a disagreement.
 */
export function currencyMismatch(stamp: FxStamp, fr: ReslabFulfilledReservation): string | null {
  const actual = fr.sourceCurrency;
  if (stamp.kind === "cad") {
    if (actual !== null && actual !== "CAD") return `charged as a CAD lot at rate ${stamp.rate.id}, but the reservation is priced in ${actual}`;
    if (fr.fx === null) return `the reservation was not converted, though the PaymentIntent is stamped CAD at rate ${stamp.rate.id}`;
    if (!fr.fx.converted) return `the reservation's CAD figures could not be converted at rate ${stamp.rate.id} (${fr.fx.reason})`;
    // A converted lot is sold only with everything paid online: an amount the
    // lot collects (in Canadian dollars) was never shown to the customer.
    if ((fr.money.dueAtLocation ?? 0) > 0) return `the reservation has an amount due at the lot (${fr.money.dueAtLocation} USD converted), which a converted lot is never sold with`;
    return null;
  }
  if (stamp.kind === "invalid") return "the PaymentIntent's currency stamp is unusable";
  // "usd", or "absent" (a PaymentIntent from before the stamp): charged one for one.
  if (actual !== null && actual !== "USD") return `charged as a USD lot with no conversion, but the reservation is priced in ${actual}`;
  return null;
}

/** What the customer is told when the price moved (or stopped converting) between checkout and booking. */
const PRICE_CHANGED: BlockedMessages = {
  released:
    "The price for this parking option changed while you were checking out. You have not been charged — please search again.",
  refunded:
    "The price for this parking option changed while you were checking out. We've refunded your payment in full — refunds take 5–10 business days to appear on your statement. Please search again.",
};

/**
 * Price and inventory revalidation before we commit.
 *
 * Non-blocking when ResLab is merely unreachable and the existing costs token is
 * still usable — a ResLab wobble shouldn't reject an otherwise-good booking that
 * the customer has already authorized. Blocking when ResLab positively tells us
 * the option is gone, when the price has risen ABOVE what we authorized
 * (booking at a higher price than the customer agreed to is never acceptable),
 * or, for a lot priced in Canadian dollars, when the fresh price will not
 * convert at the stamped rate.
 */
async function refreshCost(
  pi: Stripe.PaymentIntent,
  payload: BookingPayload,
  charged: ChargedProtection | null,
  // The rate stamped on the PaymentIntent for a lot priced in Canadian dollars; null for a US lot.
  fxRate: FxRate | null
): Promise<RefreshResult> {
  // What we would charge now, in the same shape /api/checkout/lot computed it.
  // The premium is the one the PaymentIntent was CHARGED (from its metadata),
  // not the live retail: a retail change after authorization is not price
  // drift, and using the constant here blocked every in-flight booking
  // across a Plan A price change with a bogus "the price changed".
  const protectionPremium = charged?.premium ?? 0;

  // A `discountCents` stamp (promo plan Part 1) is checked against the
  // PaymentIntent ALONE first — no ResLab needed, so an unusable stamp is
  // refused here even when ResLab is down, while refusing still costs the
  // customer nothing. Exact, on checkout's own figures, which must be stamped
  // beside it (see checkStampAgainstCharge).
  const stamped = readStampedDiscount(pi.metadata);
  let stamp: { cents: number; checkout: CheckoutFiguresPresent } | null = null;
  if (stamped.kind !== "absent") {
    const check = checkStampAgainstCharge(pi.metadata, stamped, {
      premiumCents: Math.round(protectionPremium * 100),
      piAmountCents: pi.amount,
    });
    if (!check.ok) return stampBlocked(check.cause, check.detail);
    stamp = { cents: check.cents, checkout: check.checkout };
  }

  try {
    const rawCost = await reslab.getCost(payload.locationId, [
      {
        type: "parking",
        reservation_type: "parking",
        type_id: payload.parkingTypeId,
        from_date: payload.fromDate,
        to_date: payload.toDate,
        number_of_spots: 1,
      },
    ]);

    if (rawCost.reservation.sold_out) {
      // Not shown: a sold-out block is answered by soldOutOutcome after the
      // release. Kept true anyway, so it can never be shown wrongly.
      return {
        blocked: true,
        soldOut: true,
        reason: "ResLab reports the option sold out at fulfilment time",
        userMessage: {
          released: "This parking option sold out while you were checking out. You have not been charged.",
          refunded: SOLD_OUT_REFUNDED,
        },
      };
    }

    // A lot priced in Canadian dollars: the fresh price in US dollars at the
    // rate the customer was CHARGED at. A fresh price that will not convert
    // (its parts no longer add up, or the lot now collects at the counter) is
    // not a price we can book at: blocked before any reservation exists, the
    // same way as a price that rose.
    let cost = rawCost;
    if (fxRate !== null) {
      const converted = convertCost(rawCost, fxRate);
      if (!converted.ok) {
        return {
          blocked: true,
          soldOut: false,
          reason: `fresh ResLab price could not be converted to USD at fulfilment (${converted.reason})`,
          userMessage: PRICE_CHANGED,
        };
      }
      cost = converted.value;
    }

    // The promo discount MUST be reapplied here. /api/checkout/lot validates a
    // promo code server-side and subtracts `sub_total * pct/100` BEFORE creating
    // the PaymentIntent, so a recomputation without it always comes out higher
    // than the authorized amount — which tripped the drift guard below and
    // blocked EVERY promo-code booking with a bogus "the price changed" message.
    // Read from PI metadata, not the payload: that is what the charge was based on.
    //
    // A `discountCents` stamp is the authority: expected = the pre-discount
    // online total − that, in cents; the percent beside it (if any) is
    // display-only and NOT reapplied (a fixed code has none; a capped percent
    // code's percent does not reproduce it).
    let freshCents: number;
    let stampChecked = false;
    if (stamp !== null) {
      const grand = cost.reservation.grand_total;
      const due = cost.reservation.due_at_location;
      if (!Number.isFinite(grand) || !Number.isFinite(due)) {
        // ResLab's price is unreadable — not a stamp problem. Proceed on the
        // existing token exactly as when ResLab is unreachable (below); Step
        // 9.5 checks the stamp against the reservation before any capture.
        captureBookingError(
          new Error(
            `getCost at fulfilment returned an unreadable price for ${pi.id} (grand_total ${JSON.stringify(grand)}, due_at_location ${JSON.stringify(
              due
            )}) — proceeding on the existing token; the promo stamp is checked against the reservation before capture`
          ),
          { step: "checkout", airportCode: payload.airportCode, fingerprint: ["promo-discount-stamp", "reslab_cost_unreadable"] }
        );
        return { blocked: false, stampChecked: false };
      }
      const freshOnlineParkingCents = Math.round((grand - due) * 100);
      // Checkout's figures already bound the stamp (checkStampAgainstCharge).
      // A fresh online parking BELOW it is a price drop, not a refusal.
      if (freshOnlineParkingCents < stamp.cents) {
        reportStampPriceDrop(pi, payload, `fresh online parking ${freshOnlineParkingCents}, discountCents ${stamp.cents}, at checkout ${stamp.checkout.onlineParkingCents}`);
      }
      // The service fee the PaymentIntent was CHARGED (checkStampAgainstCharge
      // proved preDiscountOnline − onlineParking = metadata.serviceFee), never
      // the payload's page-load figure, which a price move between the page
      // and the PaymentIntent leaves stale.
      const chargedFeeCents = stamp.checkout.preDiscountOnlineCents - stamp.checkout.onlineParkingCents;
      freshCents = freshOnlineParkingCents + chargedFeeCents + Math.round(protectionPremium * 100) - stamp.cents;
      stampChecked = true;
    } else {
      // No stamp: a PaymentIntent from before `discountCents` — the percent rule.
      const rawDiscount = pi.metadata?.discountPercent;
      let discountPercent = 0;
      if (rawDiscount != null && rawDiscount !== "") {
        const parsed = parseFloat(rawDiscount);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          // Silently coercing this to 0 would inflate the recomputed total, trip
          // the drift guard below, and tell the customer "the price changed" while
          // releasing their payment — with no signal to us. Same silent-coercion
          // class that num() alerts on above.
          captureBookingError(
            new Error(
              `PI ${pi.id} metadata.discountPercent is unusable (${JSON.stringify(
                rawDiscount
              )}) — the price-drift guard will block this booking`
            ),
            { step: "checkout", airportCode: payload.airportCode }
          );
        } else {
          discountPercent = parsed;
        }
      }
      const promoDiscount =
        discountPercent > 0
          ? cost.reservation.sub_total * (discountPercent / 100)
          : 0;

      const freshDueNow =
        cost.reservation.grand_total +
        (payload.triplyServiceFee || 0) -
        promoDiscount -
        cost.reservation.due_at_location +
        protectionPremium;
      freshCents = Math.round(freshDueNow * 100);
      try {
        comparePriceCheck(pi, payload, cost, promoDiscount, protectionPremium, freshCents);
      } catch {
        // Report-only (payment-compare.ts): decides nothing, and must never reach the booking.
      }
    }

    // One cent of tolerance for rounding. Anything above the authorized amount
    // means the customer would be booked at a price they never agreed to.
    if (freshCents > pi.amount + 1) {
      return {
        blocked: true,
        soldOut: false,
        reason: `price drift: fresh ${freshCents} cents exceeds authorized ${pi.amount} cents`,
        userMessage: PRICE_CHANGED,
      };
    }

    return { blocked: false, freshToken: cost.costs_token, stampChecked };
  } catch (costError) {
    // ResLab unreachable. The customer already has an authorization and a valid
    // token from checkout; proceed and let createReservation be the real test.
    // This is a deliberate non-blocking catch on a money path — documented per
    // the CLAUDE.md error-handling rule. It cannot mask a sold-out lot, because
    // createReservation rejects definitively in that case and releases payment.
    // A promo stamp is checked against the reservation at Step 9.5 instead.
    captureBookingError(
      new Error(
        `getCost refresh failed at fulfilment (proceeding on existing token): ${
          costError instanceof Error ? costError.message : String(costError)
        }`
      ),
      { step: "checkout", airportCode: payload.airportCode }
    );
    return { blocked: false, stampChecked: false };
  }
}

/**
 * Step 9.5: a `discountCents` stamp that Step 8 did NOT check against a fresh
 * price — a resume (Step 8 is skipped), or ResLab unreachable / unreadable at
 * Step 8 — is checked here, BEFORE any capture. Returns why it is refused, or
 * null (no stamp, or it holds).
 *
 * The PaymentIntent's own arithmetic on checkout's figures (required beside a
 * stamp) is the authority; a reservation priced below the stamp is a price
 * drop — reported, not refused.
 */
function stampRefusedBeforeCapture(
  pi: Stripe.PaymentIntent,
  payload: BookingPayload,
  fr: ReslabFulfilledReservation,
  charged: ChargedProtection | null
): { cause: StampRefusalCause; detail: string } | null {
  const stamped = readStampedDiscount(pi.metadata);
  if (stamped.kind === "absent") return null;
  const check = checkStampAgainstCharge(pi.metadata, stamped, {
    premiumCents: Math.round((charged?.premium ?? 0) * 100),
    piAmountCents: pi.amount,
  });
  if (!check.ok) return { cause: check.cause, detail: check.detail };
  const { grandTotal, dueAtLocation } = fr.money;
  const onlineParkingCents =
    grandTotal === null || dueAtLocation === null ? Number.NaN : Math.round((grandTotal - dueAtLocation) * 100);
  if (Number.isSafeInteger(onlineParkingCents) && onlineParkingCents < check.cents) {
    reportStampPriceDrop(pi, payload, `reservation ${fr.number} online parking ${onlineParkingCents}, discountCents ${check.cents}, at checkout ${check.checkout.onlineParkingCents}`);
  }
  return null;
}

/**
 * Checkout's figures for the backstop (`appliedPromoDiscount`), but only once
 * they have passed the same check as Steps 8 and 9.5. A captured payment can
 * reach the backstop with neither having run (a `succeeded` resume skips
 * both), and the backstop measures the charge against these figures: figures
 * that don't add up would otherwise record the stamp with no warning. Failed
 * figures come back `invalid`, so the stamp is refused, the discount derived
 * from this reservation, and the PaymentIntent reported.
 */
function checkedCheckoutFigures(pi: Stripe.PaymentIntent, charged: ChargedProtection | null): CheckoutFigures {
  const figures = readCheckoutFigures(pi.metadata);
  const stamped = readStampedDiscount(pi.metadata);
  if (figures.kind !== "figures" || stamped.kind === "absent") return figures;
  // An unusable stamp fails first (stamp_invalid, with its raw value), and
  // figures beside it are then unchecked too.
  const check = checkStampAgainstCharge(pi.metadata, stamped, {
    premiumCents: Math.round((charged?.premium ?? 0) * 100),
    piAmountCents: pi.amount,
  });
  return check.ok ? figures : { kind: "invalid", detail: `${check.cause}: ${check.detail}` };
}

/**
 * The booking payload with the service fee a STAMPED PaymentIntent charged
 * (chargedServiceFeeCents), whichever path supplied it — the browser's body
 * or the staged row both carry the checkout page's page-load fee. Everything
 * downstream (Step 8, the backstop, the booking row, the emails, the
 * response, and so a later standard cancel) then agrees with Stripe. An
 * unstamped payment keeps today's fee unchanged.
 */
function withChargedServiceFee(payload: BookingPayload, pi: Stripe.PaymentIntent): BookingPayload {
  const feeCents = chargedServiceFeeCents(pi.metadata);
  return feeCents === null ? payload : { ...payload, triplyServiceFee: feeCents / 100 };
}

/** DEV_SKIP_PAYMENT path — no PaymentIntent, so no payment state machine. */
async function fulfilOnly(
  payload: BookingPayload
): Promise<CreateBookingResult> {
  // No PaymentIntent to read the charged premium from — the live retail is the
  // only price there is on this dev-only path.
  const plan = getProtectionPlan(payload.protectionPlanCode);
  const charged: ChargedProtection | null = plan ? { plan, premium: plan.price } : null;
  // No PaymentIntent, so no stamped rate: this dev-only path does not sell
  // lots priced in Canadian dollars (their figures would be stored raw).
  const fr = fromReslab(await createReslabReservation(payload), null);
  // livemode false: no charge exists on this dev-only path, but the row lands in
  // the shared prod table, so it must not count as live revenue.
  const persisted = await persistBooking(payload, fr, charged, false);
  // No PaymentIntent: no anchor and no promo, so the emails use the fallback layout.
  await sendBookingEmails(payload, fr, persisted.pgSyncStatus, charged, {
    anchorChargedCents: null,
    promoDiscount: 0,
    promoCode: null,
    discountPercent: 0,
    stampedDiscount: { kind: "absent" },
  });
  return {
    kind: "created",
    reservationNumber: fr.number,
    reservation: buildReservationResponse(
      payload,
      fr,
      persisted.pgIdentifier,
      charged,
      0 // no PaymentIntent, no promo
    ),
  };
}

function captureBookingSuccessBreadcrumb(
  source: BookingSource,
  reservationNumber: string
) {
  // Which entry point actually completed the booking is the key soak metric for
  // this rehaul: a rising share of `webhook` completions means browsers are
  // dying and the guarantee is doing its job.
  if (source === "webhook" || source === "complete" || source === "sweep") {
    captureBookingError(
      new Error(
        source === "sweep"
          ? `Booking ${reservationNumber} completed by the SWEEP — neither the browser nor the webhook finished it. Investigate why.`
          : `Booking ${reservationNumber} completed via ${source} path (browser did not finish it)`
      ),
      { step: "checkout" }
    );
  }
}

// =============================================================================
// Direct lots (4b plan §3.2) — the engine path for a Triply-owned lot.
//
// Same order of operations as ResLab (stage → authorize → reserve → CAPTURE),
// where "reserve" is issuing and recording our own TRP- number. Fulfilled ONLY
// from the claimed pending row + the PaymentIntent (§9 H-A): no client payload,
// no CMS read (B9), no vendor call. Nothing external exists until capture, so a
// block before capture releases the payment: it cancels the authorization, or —
// on a resume that finds the PaymentIntent already captured — refunds it.
// =============================================================================

const MAX_NUMBER_ATTEMPTS = 3;
const MAX_DIRECT_CAPTURE_ATTEMPTS = 3;

/**
 * Pending-row columns a direct booking adds (migrations 034/036/038). Only
 * `inventory_source` and `capture_attempts` are trusted as typed; everything
 * else is re-validated from `unknown` by `directPayloadFromRow`.
 */
interface DirectPendingColumns {
  /** NOT NULL DEFAULT 'reslab' since 034; absent only on a fake / partial row object. */
  inventory_source?: "reslab" | "direct";
  direct_lot_id?: string | null;
  lot_snapshot?: unknown;
  vehicle_size?: string | null;
  vehicle_size_label?: string | null;
  vehicle_surcharge_cents?: number | null;
  vehicle_surcharge_tax_cents?: number | null;
  vehicle_size_source?: string | null;
  capture_attempts?: number;
}

/** Sentry context for every direct-engine alert (§9.3: tagged `inventory_source:direct`). */
function directAlert(pi: { id: string; amount?: number }) {
  return {
    stripePaymentIntentId: pi.id,
    ...(pi.amount !== undefined && { amount: pi.amount / 100 }),
    inventorySource: "direct" as const,
  };
}

/**
 * Issue a TRP- number and record it on the claimed row BEFORE capture (D6).
 * Conditional on the column still being NULL, so a re-drive can never replace
 * a number another attempt recorded. 23505 = a collision with another row's
 * number (partial UNIQUE, migration 034) → regenerate.
 */
async function issueAndRecordNumber(piId: string): Promise<{ ok: true; number: string } | { ok: false }> {
  const supabase = await createAdminClient();
  for (let attempt = 0; attempt < MAX_NUMBER_ATTEMPTS; attempt++) {
    const number = issueConfirmationNumber();
    const { data, error } = await supabase
      .from("pending_bookings")
      .update({ reslab_reservation_number: number })
      .eq("stripe_payment_intent_id", piId)
      .is("reslab_reservation_number", null)
      .select("stripe_payment_intent_id")
      .maybeSingle();
    if (error) {
      if (error.code === "23505") continue;
      throw new DurableStateError("issue direct number", error.message);
    }
    if (data) return { ok: true, number };
    // Matched nothing: a number is already recorded (a stale-claim thief got
    // there first). Adopt it — never issue a second one.
    const row = await readPendingRow(piId);
    if (row?.reslab_reservation_number) return { ok: true, number: row.reslab_reservation_number };
    throw new DurableStateError("issue direct number", "the conditional update matched no row");
  }
  return { ok: false };
}

/**
 * A recorded number collided with an existing BOOKING (bookings UNIQUE) — swap
 * it for a fresh one with a conditional replace, never clear-then-set (§9.3).
 */
async function replaceDirectNumber(piId: string, current: string): Promise<string | null> {
  const supabase = await createAdminClient();
  for (let attempt = 0; attempt < MAX_NUMBER_ATTEMPTS; attempt++) {
    const next = issueConfirmationNumber();
    const { data, error } = await supabase
      .from("pending_bookings")
      .update({ reslab_reservation_number: next })
      .eq("stripe_payment_intent_id", piId)
      .eq("reslab_reservation_number", current)
      .select("stripe_payment_intent_id")
      .maybeSingle();
    if (error) {
      if (error.code === "23505") continue;
      throw new DurableStateError("replace direct number", error.message);
    }
    if (data) return next;
    throw new DurableStateError("replace direct number", "the recorded number changed underneath us");
  }
  return null;
}

/** The confirmation number of the booking already stored for this PaymentIntent, if any. */
async function bookingNumberForPi(piId: string): Promise<string | null> {
  const supabase = await createAdminClient();
  const { data, error } = await supabase
    .from("bookings")
    .select("reslab_reservation_number")
    .eq("stripe_payment_intent_id", piId)
    .maybeSingle();
  if (error) throw new DurableStateError("bookings lookup by PaymentIntent", error.message);
  return (data as { reslab_reservation_number: string } | null)?.reslab_reservation_number ?? null;
}

/**
 * Claim the customer email (§10 F-1): flip `email_sent` false→true atomically
 * BEFORE sending, so concurrent re-drives (webhook, /checkout/complete polling,
 * the sweep) send at most once. "error" is a database fault — NOT "someone
 * else has it": nothing was sent, `email_sent` stays false, and the sweep's
 * direct backstop re-sends it.
 */
async function claimCustomerEmail(piId: string): Promise<"claimed" | "taken" | "error"> {
  const supabase = await createAdminClient();
  const { data, error } = await supabase
    .from("pending_bookings")
    .update({ email_sent: true })
    .eq("stripe_payment_intent_id", piId)
    .eq("email_sent", false)
    .select("stripe_payment_intent_id")
    .maybeSingle();
  if (error) {
    capturePaymentError(
      new Error(`Customer paid but the confirmation-email claim failed for ${piId} (${error.message}) — not sent now; the sweep re-sends it`),
      directAlert({ id: piId })
    );
    return "error";
  }
  return data ? "claimed" : "taken";
}

async function unclaimCustomerEmail(piId: string): Promise<void> {
  const supabase = await createAdminClient();
  const { error } = await supabase.from("pending_bookings").update({ email_sent: false }).eq("stripe_payment_intent_id", piId);
  if (error) {
    // The customer's email failed AND the flag says it went: nothing will re-send it.
    capturePaymentError(
      new Error(`Confirmation email failed for ${piId} and email_sent could not be reset (${error.message}) — resend it by hand`),
      directAlert({ id: piId })
    );
  }
}

/**
 * Claim, send, and hand the claim back if the send did not go (F-1). A claim
 * that errored is "failed" (nothing sent, a database fault — reported), never
 * "not_claimed", which means someone else holds it or it already went.
 */
async function sendCustomerEmailOnce(piId: string, send: () => Promise<boolean>): Promise<"sent" | "not_claimed" | "failed"> {
  const claim = await claimCustomerEmail(piId);
  if (claim === "error") return "failed";
  if (claim === "taken") return "not_claimed";
  if (await send()) return "sent";
  await unclaimCustomerEmail(piId);
  return "failed";
}

/** The one place a direct booking's FulfilledReservation is built. */
function directFulfilled(dp: DirectBookingPayload, number: string, money: DirectMetadataMoney): DirectFulfilledReservation {
  return fromSnapshot({
    number,
    directLotId: dp.directLotId,
    snapshot: dp.snapshot,
    money,
    fromDate: dp.fromDate,
    toDate: dp.toDate,
    vehicleSize: dp.vehicleSize,
    vehicleSizeLabel: dp.vehicleSizeLabel,
    vehicleSurchargeCents: dp.vehicleSurchargeCents,
    vehicleSurchargeTaxCents: dp.vehicleSurchargeTaxCents,
  });
}

/** The direct booking's view, from the row + the PaymentIntent. */
function directViewFromRow(
  pi: Stripe.PaymentIntent,
  row: PendingRow,
  number: string
): { ok: true; dp: DirectBookingPayload; fr: DirectFulfilledReservation } | { ok: false; error: string } {
  const parsed = directPayloadFromRow(row);
  if (!parsed.ok) return { ok: false, error: `pending row is not a valid direct booking: ${parsed.detail}` };
  const money = readDirectMetadataMoney(pi.metadata ?? {}, pi.amount);
  if (!money.ok) return { ok: false, error: `PaymentIntent money metadata: ${money.detail}` };
  return { ok: true, dp: parsed.payload, fr: directFulfilled(parsed.payload, number, money.money) };
}

/**
 * The promo code the customer redeemed, as stamped on the PaymentIntent
 * (typed by the customer), trimmed and upper-cased to match promo_codes.code.
 * Callers record / show it only when a discount actually applied.
 */
function redeemedPromoCode(pi: Stripe.PaymentIntent): string | null {
  return pi.metadata?.promoCode ? pi.metadata.promoCode.trim().toUpperCase() : null;
}

/**
 * A direct booking's promo for its emails: the code, the percent stamped on
 * the PaymentIntent (0 when absent or unusable — the email breakdown then
 * falls back if a discount was taken), and the `discountCents` stamp, which
 * the breakdown checks the promo line against instead of the percent when
 * present. readDirectMetadataMoney has already refused a malformed or
 * out-of-range percent, and an unusable or out-of-range stamp, before
 * anything was booked or re-sent.
 */
function directEmailPromo(pi: Stripe.PaymentIntent): DirectEmailPromo {
  const percent = Number(pi.metadata?.discountPercent ?? "");
  return {
    code: redeemedPromoCode(pi),
    percent: Number.isFinite(percent) && percent > 0 && percent <= 100 ? percent : 0,
    stampedDiscount: readStampedDiscount(pi.metadata),
  };
}

function lotNoticeContent(
  dp: DirectBookingPayload,
  fr: DirectFulfilledReservation,
  charged: ChargedProtection | null,
  urgent: boolean
): LotBookingNoticeContent {
  return {
    number: fr.number,
    lotName: fr.snapshot.name,
    customerName: `${dp.customer.firstName} ${dp.customer.lastName}`,
    customerPhone: dp.customer.phone,
    vehicle: dp.vehicle,
    vehicleSizeLabel: dp.vehicleSizeLabel,
    atLotCents: dp.vehicleSurchargeCents + dp.vehicleSurchargeTaxCents,
    fromDate: dp.fromDate,
    toDate: dp.toDate,
    parkGuard: charged !== null,
    urgent,
  };
}

/**
 * When the card was authorized: the latest charge's creation time (expanded at
 * Step 0). Falls back to the PaymentIntent's creation — always EARLIER — which
 * can only make the "authorized after check-in" release less likely, never
 * invent one.
 */
function authorizedAtMs(pi: Stripe.PaymentIntent): number {
  const charge = pi.latest_charge;
  if (charge && typeof charge === "object" && typeof charge.created === "number") return charge.created * 1000;
  return pi.created * 1000;
}

function stalenessFor(dp: DirectBookingPayload, pi: Stripe.PaymentIntent, nowMs: number = Date.now()) {
  return directStaleness({
    fromDate: dp.fromDate,
    toDate: dp.toDate,
    timezone: dp.snapshot.timezone,
    authorizedAtMs: authorizedAtMs(pi),
    nowMs,
  });
}

// heldByLiveFulfilment (./claim-freshness): a direct booking's main path still
// running means Step 3 must leave the sends (and the terminal write) to it — a
// re-send racing it would win the customer email with a Park Guard status read
// before enrolment finished (pass-1 review).

/** The customer confirmation's part in a direct re-drive. */
export type CustomerEmailOutcome =
  /** Sent now (it had not gone before). */
  | "sent"
  /** Someone else holds the email claim (it is being sent elsewhere). */
  | "not_claimed"
  /** The claim or the send failed; nothing confirmed sent — the sweep tries again. */
  | "failed"
  /** It had already gone; not sent again. */
  | "already_sent";

/** Why a direct re-drive attempted nothing. */
export type DirectRedriveSkipReason =
  | "not_direct"
  | "refunded"
  | "held"
  | "no_number"
  | "unreadable"
  | "not_confirmed"
  | "mid_cancel";

/**
 * What a direct re-drive did (6b): the sweep ignores it; the admin "Retry lot
 * notice" action shows it. `skipped` says why nothing was attempted; `error`
 * is an unexpected throw, which can land AFTER the lot notice was attempted —
 * so it never claims "nothing sent".
 */
export type DirectRedriveResult =
  | { kind: "attempted"; notice: LotNoticeOutcome; customerEmail: CustomerEmailOutcome }
  | { kind: "skipped"; reason: DirectRedriveSkipReason }
  | { kind: "error" };

/**
 * Step 3 for a DIRECT booking that already exists (§9 H-B): a function that
 * died between the booking insert and the sends must not lose the lot's only
 * notice or the customer's confirmation for good. Runs the outstanding sends —
 * lot notice FIRST — each behind its own claim, and only while the booking is
 * still `confirmed`. Never throws; a send that fails here is picked up again by
 * the sweep's direct backstop.
 */
async function redriveDirectSends(pi: Stripe.PaymentIntent, row: PendingRow | null): Promise<DirectRedriveResult> {
  const piId = pi.id;
  try {
    if (!row?.reslab_reservation_number) return { kind: "skipped", reason: "no_number" };
    const view = directViewFromRow(pi, row, row.reslab_reservation_number);
    if (!view.ok) {
      capturePaymentError(new Error(`Direct re-send skipped for ${piId}: ${view.error}`), directAlert({ id: piId }));
      return { kind: "skipped", reason: "unreadable" };
    }
    const { dp, fr } = view;
    const resolution = resolveChargedProtection(pi, { protectionPlanCode: resolvePendingTier(row) });
    const charged = resolution.ok ? resolution.charged : null;

    // The booking as it stands NOW: no notice or confirmation for one that has
    // since been cancelled, and the Park Guard line as enrolment recorded it.
    const supabase = await createAdminClient();
    const { data, error } = await supabase
      .from("bookings")
      .select("status, pg_sync_status, created_at, cancel_state, cancel_claimed_at")
      .eq("stripe_payment_intent_id", piId)
      .maybeSingle();
    if (error || !data) {
      capturePaymentError(
        new Error(`Direct re-send skipped for ${piId}: could not read the booking (${error?.message ?? "no row"}) — the sweep retries`),
        directAlert({ id: piId })
      );
      return { kind: "skipped", reason: "unreadable" };
    }
    const booked = data as {
      status: string;
      pg_sync_status: PgSyncStatus;
      created_at: string;
      cancel_state: string | null;
      cancel_claimed_at: string | null;
    };
    // Not for a booking that is no longer — or is in the middle of no longer
    // being — a booking: a cancel in progress, or one whose status write
    // failed after the refund, still reads `confirmed`.
    if (booked.status !== "confirmed") return { kind: "skipped", reason: "not_confirmed" };
    if (booked.cancel_state || booked.cancel_claimed_at) return { kind: "skipped", reason: "mid_cancel" };

    // URGENT is judged as of when the booking was STORED, not now: a re-send
    // must rebuild the identical notice (same Resend key, same body), never a
    // second one that turned urgent while it waited.
    const storedAt = Date.parse(booked.created_at);
    const urgent = stalenessFor(dp, pi, Number.isFinite(storedAt) ? storedAt : Date.now()).kind === "late";
    const notice = await sendLotBookingNotice(piId, lotNoticeContent(dp, fr, charged, urgent));
    const customerEmail: CustomerEmailOutcome = row.email_sent
      ? "already_sent"
      : await sendCustomerEmailOnce(piId, () =>
          sendDirectCustomerConfirmation(dp, fr, booked.pg_sync_status, charged, directEmailPromo(pi))
        );
    return { kind: "attempted", notice, customerEmail };
  } catch (err) {
    captureBookingError(
      new Error(`Direct re-send for ${piId} failed: ${err instanceof Error ? err.message : String(err)}`),
      { step: "checkout", inventorySource: "direct" }
    );
    return { kind: "error" };
  }
}

/**
 * The sweep's direct backstop (4b plan §9 H-B), and the admin "Retry lot
 * notice" action (6b §6): re-run ONLY the outstanding sends for an existing
 * direct booking — not the whole engine, whose refund gate (Step 1) would
 * skip a booking that merely had a partial goodwill refund and is still
 * `confirmed`. Leaves a booking whose main path still holds a fresh claim
 * alone. Throws on a Stripe or database read failure before anything is sent
 * (the sweep counts and reports it; the admin route answers 502).
 */
export async function redriveDirectBookingSends(piId: string): Promise<DirectRedriveResult> {
  const pi = await stripe.paymentIntents.retrieve(piId, { expand: ["latest_charge"] });
  if (pi.metadata?.inventorySource !== "direct") return { kind: "skipped", reason: "not_direct" };
  // A FULL refund means the booking is over even if its row has not caught
  // up yet; a partial (goodwill) refund leaves it standing and still sends.
  const charge = pi.latest_charge;
  if (charge && typeof charge === "object" && charge.amount > 0 && charge.amount_refunded >= charge.amount) {
    return { kind: "skipped", reason: "refunded" };
  }
  const row = await readPendingRow(piId);
  if (heldByLiveFulfilment(row)) return { kind: "skipped", reason: "held" };
  return redriveDirectSends(pi, row);
}

/** What `buildDirectResendView` returns: the email's inputs, or why nothing can be re-sent. */
export type DirectResendView =
  | {
      ok: true;
      dp: DirectBookingPayload;
      fr: DirectFulfilledReservation;
      pgSyncStatus: PgSyncStatus;
      charged: ChargedProtection | null;
      promo: DirectEmailPromo;
    }
  | {
      ok: false;
      reason: "no_row" | "other_mode" | "no_number" | "not_direct" | "refunded" | "unreadable" | "not_confirmed" | "mid_cancel" | "unsent";
    };

/**
 * Everything the admin "Re-send customer confirmation" action (6b §6) needs to
 * rebuild a DIRECT booking's confirmation email — the same view the re-drive
 * builds (`redriveDirectSends`), without sending anything or touching the
 * `email_sent` claim. The Stripe mode is checked from the staged row BEFORE the
 * PaymentIntent is retrieved: the other environment's key cannot read it (a
 * 404), and the booking belongs to that environment's admin anyway.
 * `ok: false` names why nothing can be re-sent — `unsent` when the original
 * confirmation hasn't gone yet (the checkout/re-drive path still owns it and
 * retries it; a re-send would race it); a Stripe or database READ failure
 * throws (the caller answers 5xx — "try again", never "nothing to send").
 */
export async function buildDirectResendView(piId: string): Promise<DirectResendView> {
  const row = await readPendingRow(piId);
  if (!row) return { ok: false, reason: "no_row" };
  if (isOtherStripeMode(row.livemode)) return { ok: false, reason: "other_mode" };
  if (!row.reslab_reservation_number) return { ok: false, reason: "no_number" };

  const pi = await stripe.paymentIntents.retrieve(piId, { expand: ["latest_charge"] });
  if (pi.metadata?.inventorySource !== "direct") return { ok: false, reason: "not_direct" };
  const charge = pi.latest_charge;
  if (charge && typeof charge === "object" && charge.amount > 0 && charge.amount_refunded >= charge.amount) {
    return { ok: false, reason: "refunded" };
  }
  const view = directViewFromRow(pi, row, row.reslab_reservation_number);
  if (!view.ok) {
    capturePaymentError(new Error(`Direct confirmation re-send refused for ${piId}: ${view.error}`), directAlert({ id: piId }));
    return { ok: false, reason: "unreadable" };
  }
  // An unreadable protection pair is refused, not sent as "no protection": a
  // deliberate re-send must not tell the customer they have no cover they paid for.
  const resolution = resolveChargedProtection(pi, { protectionPlanCode: resolvePendingTier(row) });
  if (!resolution.ok) {
    capturePaymentError(
      new Error(`Direct confirmation re-send refused for ${piId}: protection metadata ${resolution.detail}`),
      directAlert({ id: piId })
    );
    return { ok: false, reason: "unreadable" };
  }

  const supabase = await createAdminClient();
  const { data, error } = await supabase
    .from("bookings")
    .select("status, pg_sync_status, cancel_state, cancel_claimed_at")
    .eq("stripe_payment_intent_id", piId)
    .abortSignal(AbortSignal.timeout(3_000))
    .maybeSingle();
  if (error) throw new DurableStateError("bookings read for a confirmation re-send", error.message);
  if (!data) return { ok: false, reason: "not_confirmed" };
  const booked = data as {
    status: string;
    pg_sync_status: PgSyncStatus;
    cancel_state: string | null;
    cancel_claimed_at: string | null;
  };
  if (booked.status !== "confirmed") return { ok: false, reason: "not_confirmed" };
  if (booked.cancel_state || booked.cancel_claimed_at) return { ok: false, reason: "mid_cancel" };
  if (!row.email_sent) return { ok: false, reason: "unsent" };
  return {
    ok: true,
    dp: view.dp,
    fr: view.fr,
    pgSyncStatus: booked.pg_sync_status,
    charged: resolution.charged,
    promo: directEmailPromo(pi),
  };
}

const NOT_CHARGED_RETRY = "We couldn't complete this booking and have released your payment — you have not been charged. Please try again.";
const REFUNDED_MESSAGE =
  "We couldn't complete this booking and have refunded your payment in full. Refunds take 5–10 business days to appear on your statement.";

/**
 * Release the payment and finish the row as failed: cancel the authorization,
 * or refund it if a resumed attempt finds it already captured — the customer
 * is then told "refunded", never "not charged". A release that throws (a
 * transient Stripe error) hands the row back so the next caller retries it.
 */
async function blockDirect(pi: Stripe.PaymentIntent, reason: string, userMessage: string): Promise<CreateBookingResult> {
  let release: ReleaseOutcome;
  try {
    release = await releasePayment(pi);
  } catch (releaseError) {
    const detail = releaseError instanceof Error ? releaseError.message : String(releaseError);
    capturePaymentError(
      new Error(`Direct fulfilment blocked (${reason}) but the payment could not be released (${detail}) — handed back for a retry`),
      directAlert(pi)
    );
    return releaseForRetry(pi.id, `${reason}; release failed: ${detail}`);
  }
  if (release.released === "deferred") return releaseForRetry(pi.id, `${reason} (release deferred: PaymentIntent settling)`);
  // Alert first, then write: markTerminal can throw DurableStateError.
  capturePaymentError(new Error(`Direct fulfilment blocked before booking (${release.released}): ${reason}`), directAlert(pi));
  await markTerminal(pi.id, release.released === "refunded" ? "refunded_failed" : "released_failed", reason);
  await releaseCart(pi.id);
  return { kind: "failed", reason, userMessage: release.released === "refunded" ? REFUNDED_MESSAGE : userMessage };
}

/** A Stripe error that will fail identically on every retry (§10 F-4). */
function isTerminalCaptureError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ("type" in err && err.type === "StripeCardError") return true;
  const code = "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : null;
  return code !== null && code >= 400 && code < 500 && code !== 409 && code !== 429;
}

async function bumpCaptureAttempts(piId: string, current: number): Promise<number> {
  const next = current + 1;
  const supabase = await createAdminClient();
  const { error } = await supabase.from("pending_bookings").update({ capture_attempts: next }).eq("stripe_payment_intent_id", piId);
  if (error) throw new DurableStateError("capture_attempts", error.message);
  return next;
}

async function fulfilClaimedDirect(
  pi: Stripe.PaymentIntent,
  row: PendingRow,
  source: BookingSource
): Promise<CreateBookingResult> {
  const piId = pi.id;
  const parsed = directPayloadFromRow(row);
  if (!parsed.ok) {
    // Nothing external exists before capture: release, don't hold it for ops.
    return blockDirect(pi, `pending row is not a valid direct booking: ${parsed.detail}`, NOT_CHARGED_RETRY);
  }
  const dp = parsed.payload;
  const resuming = !!row.reslab_reservation_number;

  // --- Cart claim (B6) — before the settlement deferral, as for ResLab --------
  if (!resuming) {
    const gotCart = await claimCart(directCartKey(dp, pi.livemode), piId, pi.livemode);
    if (!gotCart) {
      let release: ReleaseOutcome;
      try {
        release = await releasePayment(pi);
      } catch (releaseError) {
        const detail = releaseError instanceof Error ? releaseError.message : String(releaseError);
        capturePaymentError(
          new Error(`Duplicate direct cart for ${piId}, but the payment could not be released (${detail}) — handed back for a retry`),
          directAlert(pi)
        );
        return releaseForRetry(piId, `duplicate cart; release failed: ${detail}`);
      }
      if (release.released === "deferred") {
        return releaseForRetry(piId, "lost the cart-claim race while still settling; will re-resolve on settlement");
      }
      await markTerminal(piId, "suspected_duplicate", "another PaymentIntent already owns this cart");
      capturePaymentError(
        // No customer details in a Sentry title (the pending row has them).
        new Error(`Duplicate direct cart detected — ${piId} ${release.released} (direct lot ${dp.directLotId}, ${dp.fromDate} to ${dp.toDate})`),
        directAlert(pi)
      );
      return { kind: "suspected_duplicate" };
    }
  }

  if (pi.status === "processing") return handBackWhileSettling(piId, row);

  // --- Protection: what the PaymentIntent charged ---------------------------
  const chargedResolution = resolveChargedProtection(pi, { protectionPlanCode: resolvePendingTier(row) });
  if (!chargedResolution.ok) {
    return blockDirect(
      pi,
      `PaymentIntent protection metadata is inconsistent: ${chargedResolution.detail}`,
      "We couldn't verify your protection selection. You have not been charged — please start your booking again."
    );
  }
  const charged = chargedResolution.charged;

  // --- Integrity (Step 8 for direct): arithmetic re-check, no CMS read (B9) --
  const money = readDirectMetadataMoney(pi.metadata ?? {}, pi.amount);
  if (!money.ok) return blockDirect(pi, `direct money metadata: ${money.detail}`, NOT_CHARGED_RETRY);
  if (pi.metadata?.directLotId !== String(dp.directLotId)) {
    return blockDirect(pi, `PaymentIntent directLotId ${pi.metadata?.directLotId} != row ${dp.directLotId}`, NOT_CHARGED_RETRY);
  }

  // --- The lot's terms must exist before money moves (§9 M-C) ---------------
  const supabase = await createAdminClient();
  const { data: termsData, error: termsError } = await supabase
    .from("direct_booking_terms")
    .select("direct_lot_id, livemode, lot_recipients")
    .eq("stripe_payment_intent_id", piId)
    .maybeSingle();
  if (termsError) throw new DurableStateError("direct terms read", termsError.message);
  const terms = termsData as { direct_lot_id: string; livemode: boolean; lot_recipients: string[] | null } | null;
  if (
    !terms ||
    terms.direct_lot_id !== String(dp.directLotId) ||
    terms.livemode !== pi.livemode ||
    !Array.isArray(terms.lot_recipients) ||
    terms.lot_recipients.length === 0
  ) {
    return blockDirect(pi, "no matching direct_booking_terms row — the lot could not be paid or told", NOT_CHARGED_RETRY);
  }

  // --- Staleness (§9 M-B) ----------------------------------------------------
  const staleness = stalenessFor(dp, pi);
  if (staleness.kind === "unknown") {
    return blockDirect(pi, `staleness undeterminable: ${staleness.detail}`, NOT_CHARGED_RETRY);
  }
  if (staleness.kind === "release") {
    return blockDirect(
      pi,
      `stale direct booking: ${staleness.reason}`,
      "This booking's dates have already passed, so we released your payment — you have not been charged."
    );
  }

  // --- Issue + record our number BEFORE capture (D6) ------------------------
  let number = row.reslab_reservation_number;
  if (!number) {
    const issued = await issueAndRecordNumber(piId);
    if (!issued.ok) {
      // Three collisions in a row is not chance; nothing external exists yet.
      return blockDirect(pi, "could not issue a unique confirmation number", NOT_CHARGED_RETRY);
    }
    number = issued.number;
  }
  let fr = directFulfilled(dp, number, money.money);

  // --- CAPTURE (§10 F-4: classified; no vendor state, only our number) ------
  if (pi.status === "requires_capture") {
    const attemptsSoFar = row.capture_attempts ?? 0;
    let captured: Stripe.PaymentIntent | null = null;
    try {
      // A fresh idempotency key per attempt: Stripe replays a key's FIRST
      // result for 24 h — a 500 included — so retrying under one key can never
      // recover. A second capture of a captured PaymentIntent errors, and the
      // re-read below sees `succeeded`.
      captured = await capturePaymentIntent(piId, attemptsSoFar);
    } catch (captureError) {
      const fresh = await stripe.paymentIntents.retrieve(piId).catch(() => null);
      if (fresh?.status === "succeeded") {
        // Captured after all. Carry on.
      } else if (fresh?.status === "canceled") {
        await markTerminal(piId, "released_failed", "authorization was cancelled before capture");
        await releaseCart(piId);
        return { kind: "failed", reason: "authorization cancelled", userMessage: NOT_CHARGED_RETRY };
      } else if (isTerminalCaptureError(captureError) && fresh?.status === "requires_capture") {
        return blockDirect(
          fresh,
          `capture refused: ${captureError instanceof Error ? captureError.message : String(captureError)}`,
          "Your card could not be charged, so the booking was not completed. You have not been charged."
        );
      } else if (fresh === null || fresh.status === "requires_capture") {
        // Transient (network / timeout / 5xx), or unknown after a failed
        // re-read — bounded, well inside a card's ~7-day authorization (Stripe
        // publishes no figure for a Link hold).
        const attempts = await bumpCaptureAttempts(piId, attemptsSoFar);
        const detail = captureError instanceof Error ? captureError.message : String(captureError);
        if (attempts >= MAX_DIRECT_CAPTURE_ATTEMPTS) {
          await markTerminal(piId, "capture_ambiguous", `direct capture failed ${attempts} times: ${detail}`);
          capturePaymentError(
            new Error(
              `DIRECT CAPTURE FAILED ${attempts} times for ${piId} (Triply number ${fr.number}; no vendor reservation; last re-read ${
                fresh ? fresh.status : "FAILED"
              }). The authorization may still be held — or captured, if the re-read failed. Check Stripe, then capture or release it by hand.`
            ),
            directAlert(pi)
          );
          return { kind: "needs_reconciliation", reason: "direct capture failed repeatedly", retryable: false };
        }
        return releaseForRetry(piId, `direct capture attempt ${attempts} failed: ${detail}`);
      } else {
        await markTerminal(piId, "capture_ambiguous", `direct capture result unknown (PaymentIntent ${fresh.status})`);
        capturePaymentError(
          new Error(`DIRECT CAPTURE RESULT UNKNOWN for ${piId} (Triply number ${fr.number}; PaymentIntent ${fresh.status}). Check Stripe before acting.`),
          directAlert(pi)
        );
        return { kind: "needs_reconciliation", reason: "direct capture result unknown", retryable: false };
      }
    }
    // Report only (null = the capture threw and the re-read said `succeeded`).
    if (captured) reportCaptureNotSucceeded(captured, fr.number, "direct");
  }

  // --- Persist (§3.3), with the 23505 rule (B7) ------------------------------
  const promoCode = redeemedPromoCode(pi);
  // A stamped discount with no code: the row records the discount but no
  // promo_code, so the use is never counted (promo plan Part 1 review). Seen
  // before the insert, so a failure inside it cannot lose the report.
  if (readStampedDiscount(pi.metadata).kind === "cents" && fr.money.discount > 0 && !promoCode) {
    capturePaymentError(
      new Error(
        `Direct booking ${fr.number} (${piId}) records a stamped discount of ${fr.money.discount.toFixed(2)} with no promoCode — the booking counts as a use of no code`
      ),
      { ...directAlert(pi), fingerprint: ["promo-discount-stamp", "no_code"] }
    );
  }
  const attribution: Attribution | null = row.attribution ?? null;
  let persisted = await persistDirectBooking(dp, fr, charged, pi.livemode, promoCode, attribution);
  for (let attempt = 0; persisted.kind === "unique_violation"; attempt++) {
    // Look up by PaymentIntent FIRST: a row for THIS payment is a genuine
    // duplicate (a concurrent caller won) — report ITS number.
    const existingNumber = await bookingNumberForPi(piId);
    if (existingNumber) {
      await markTerminal(piId, "completed");
      await releaseCart(piId);
      return { kind: "already_exists", reservationNumber: existingNumber };
    }
    // No row for this payment: our number collided with another booking's.
    const next = attempt < MAX_NUMBER_ATTEMPTS ? await replaceDirectNumber(piId, fr.number) : null;
    if (!next) {
      await markTerminal(piId, "needs_reconciliation", "direct booking insert kept colliding on the confirmation number after capture");
      capturePaymentError(
        new Error(`CHARGED for direct booking ${piId} but the booking row could not be stored (number collisions). Create it by hand.`),
        directAlert(pi)
      );
      return { kind: "needs_reconciliation", reason: "direct booking insert collided repeatedly", retryable: false };
    }
    fr = { ...fr, number: next };
    persisted = await persistDirectBooking(dp, fr, charged, pi.livemode, promoCode, attribution);
  }

  if (persisted.kind !== "inserted") {
    const permanent = persisted.kind === "failed" && persisted.permanent;
    capturePaymentError(
      new Error(
        `CHARGED for direct booking ${fr.number} (no vendor reservation) but no bookings row for ${piId}. The lot has NOT been told. ${
          permanent ? "Rejected permanently — create it by hand." : "Retrying; repair manually if it does not clear."
        }`
      ),
      directAlert(pi)
    );
    if (permanent) {
      await markTerminal(piId, "needs_reconciliation", "direct booking row insert rejected permanently (constraint violation) after capture");
      await releaseCart(piId);
      return { kind: "needs_reconciliation", reason: "direct booking insert rejected permanently after capture", retryable: false };
    }
    return releaseForRetry(piId, "direct booking row insert failed after capture");
  }
  const stored = persisted;

  // --- Sends: the LOT first (its only channel), then the customer (§9 H-B) --
  await sendLotBookingNotice(piId, lotNoticeContent(dp, fr, charged, staleness.kind === "late"));
  if (!row.email_sent) {
    await sendCustomerEmailOnce(piId, () => sendDirectCustomerConfirmation(dp, fr, stored.pgSyncStatus, charged, directEmailPromo(pi)));
  }
  await sendDirectAdminNotification(dp, fr, charged, directEmailPromo(pi));

  await markTerminal(piId, "completed");
  await releaseCart(piId);
  captureBookingSuccessBreadcrumb(source, fr.number);

  return {
    kind: "created",
    reservationNumber: fr.number,
    reservation: buildDirectReservationResponse(dp, fr, stored.pgIdentifier, charged),
  };
}
