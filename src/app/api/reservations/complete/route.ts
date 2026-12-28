/**
 * POST /api/reservations/complete
 *
 * Drives fulfilment for a customer returning from an off-site authentication
 * redirect — 3-D Secure card verification, or a BNPL provider. Stripe sends them
 * to `return_url` with `payment_intent` and `payment_intent_client_secret`
 * appended; until this release that URL was a 404, so the booking code never ran
 * and the customer was charged for nothing. This is that fix.
 *
 * AUTH: the customer is a guest and has no session. The `client_secret` Stripe
 * appends to the return URL is the credential — it is unguessable, scoped to
 * exactly one PaymentIntent, and only the paying customer's browser receives it.
 * Compared in constant time against the value Stripe holds.
 */

import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/lib/stripe/client";
import { secretsMatch } from "@/lib/stripe/client-secret";
import { handOffBookingKey } from "@/lib/confirmation/confirmation-link";
import { createAdminClient } from "@/lib/supabase/server";
import {
  answerFromPendingRow,
  createBooking,
  PaymentNotConfirmedError,
  type CreateBookingResult,
} from "@/lib/booking/create-booking";
import { capturePaymentError } from "@/lib/sentry";
import { moneyOnCard } from "@/lib/stripe/money-on-card";

export const maxDuration = 60;

/** True for `sold_out`: the engine returns it only for a released hold (a
 *  refunded sold-out booking comes back as `failed` with the refund wording). */
const SOLD_OUT_MESSAGE =
  "This parking option sold out while you were confirming payment. You have not been charged.";

/** Rebuild the customer's confirmation URL — WITHOUT the guest's email, which
 *  analytics and Sentry would record. The email goes back as `guestEmail`
 *  beside the URL; the finishing page hands it to /confirmation in
 *  sessionStorage (lib/confirmation/guest-email.ts). */
async function buildConfirmationUrl(
  reservationNumber: string,
  piId: string
): Promise<string> {
  const supabase = await createAdminClient();
  const { data } = await supabase
    .from("pending_bookings")
    .select("confirmation_params")
    .eq("stripe_payment_intent_id", piId)
    .maybeSingle();

  const params = new URLSearchParams();
  const stored = (data?.confirmation_params ?? null) as Record<
    string,
    string
  > | null;
  if (stored) {
    for (const [k, v] of Object.entries(stored)) {
      if (k !== "email" && typeof v === "string") params.set(k, v);
    }
  }

  const query = params.toString();
  return `/confirmation/${encodeURIComponent(reservationNumber)}${query ? `?${query}` : ""}`;
}

/**
 * What is on the card NOW, for the needs_support answer — the shared,
 * bounded, post-fulfilment read (src/lib/stripe/money-on-card.ts; it reads
 * AFTER `createBooking`, which captures inside that call). A refunded or
 * unknown state yields no figure, and the page uses its "not final" sentence.
 */
async function moneyForAnswer(
  piId: string
): Promise<{ amountCents: number; currency: string; charge: "hold" | "captured"; usdLabel?: true } | Record<string, never>> {
  const money = await moneyOnCard(piId);
  if (money.kind === "hold" || money.kind === "captured") {
    return {
      amountCents: money.amountCents,
      currency: money.currency,
      charge: money.kind,
      // Only on a Canadian-dollar lot's payment (a US answer is unchanged).
      ...(money.usdLabel && { usdLabel: true as const }),
    };
  }
  return {};
}

export async function POST(request: NextRequest) {
  let piId: string | undefined;

  try {
    const body = await request.json();
    piId = typeof body.paymentIntentId === "string" ? body.paymentIntentId : undefined;
    const clientSecret =
      typeof body.clientSecret === "string" ? body.clientSecret : undefined;

    if (!piId || !clientSecret) {
      return NextResponse.json(
        { error: "Missing payment reference" },
        { status: 400 }
      );
    }

    const pi = await stripe.paymentIntents.retrieve(piId);

    if (!pi.client_secret || !secretsMatch(clientSecret, pi.client_secret)) {
      // Not the paying customer. Do not disclose whether the PI exists.
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // Branch on the status Stripe reports, NEVER on the `redirect_status` query
    // param — that one is attacker-controlled and would let a declined payment
    // render as a success.
    // A `canceled` PaymentIntent may be a hold WE released after the lot
    // refused, or one a person is resolving (2026-12-04 plan, part C): then
    // "try a different payment method" is the wrong advice. Our own row says
    // what happened, and `in_progress` (the release is being written) keeps
    // the page polling. No answer from the row → the old answer below.
    const settled = pi.status === "canceled" ? await answerFromPendingRow(piId) : null;

    if (!settled && (pi.status === "requires_payment_method" || pi.status === "canceled")) {
      return NextResponse.json({
        state: "payment_failed",
        message:
          "Your payment wasn't completed, so we haven't booked anything and you haven't been charged. You can try again with a different payment method.",
      });
    }

    if (pi.status === "requires_action") {
      return NextResponse.json({
        state: "payment_incomplete",
        message:
          "Your payment still needs to be confirmed with your bank. You have not been charged.",
      });
    }

    const outcome: CreateBookingResult =
      settled ??
      (await createBooking({
        source: "complete",
        stripePaymentIntentId: piId,
      }));

    const derivedEmail = (pi.metadata?.customerEmail ?? "").trim();

    switch (outcome.kind) {
      case "created":
      case "already_exists": {
        const reservationNumber = outcome.reservationNumber;
        return NextResponse.json({
          state: "booked",
          reservationNumber,
          confirmationUrl: await buildConfirmationUrl(reservationNumber, piId),
          // The guest's proofs for /confirmation, derived server-side (never
          // taken from the request). The caller already proved it holds this
          // PaymentIntent's client secret, so it gets the signed key too: a
          // customer who has just paid never lands on the capped email path.
          guestEmail: derivedEmail,
          bookingKey: handOffBookingKey(reservationNumber),
        });
      }

      case "in_progress":
      case "deferred":
        // Still working. The page keeps polling.
        return NextResponse.json({ state: "pending" });

      case "sold_out":
        return NextResponse.json({ state: "failed", message: SOLD_OUT_MESSAGE });

      case "suspected_duplicate":
        return NextResponse.json({
          state: "failed",
          message:
            "This booking was already submitted. We've cancelled the duplicate payment — check your email for the original confirmation.",
        });

      case "already_refunded":
        return NextResponse.json({
          state: "failed",
          message:
            "This payment was refunded and can't be used for a booking. Please start a new search.",
        });

      case "needs_reconciliation":
        // `retryable` = we could not READ our own state (a database blip);
        // nothing is known to be wrong with the booking and the webhook / the
        // next poll may well finish it. Keep the page polling (its 90 s
        // ceiling and Sentry event still apply) instead of parking the
        // customer on "our team has been alerted" for a two-second fault.
        if (outcome.retryable) return NextResponse.json({ state: "pending" });
        // Money is held or taken and the booking state is genuinely unknown.
        // The page says what is on the card from Stripe's own figures — never
        // "not charged", never a client-supplied amount.
        return NextResponse.json({
          state: "needs_support",
          message:
            "We're confirming your reservation with the parking facility. Our team has been alerted and will email you as soon as it's resolved.",
          reference: piId,
          ...(await moneyForAnswer(piId)),
        });

      case "failed":
        return NextResponse.json({
          state: "failed",
          message: outcome.userMessage,
        });

      default: {
        // Exhaustiveness guard — see the matching one in /api/reservations.
        const unhandled: never = outcome;
        throw new Error(
          `Unhandled createBooking outcome: ${JSON.stringify(unhandled)}`
        );
      }
    }
  } catch (error) {
    if (error instanceof PaymentNotConfirmedError) {
      return NextResponse.json({
        state: "payment_failed",
        message:
          "Your payment wasn't completed, so we haven't booked anything and you haven't been charged.",
      });
    }

    const wrapped = error instanceof Error ? error : new Error(String(error));
    capturePaymentError(wrapped, { ...(piId && { stripePaymentIntentId: piId }) });

    // Transient — tell the page to keep polling rather than showing a hard
    // failure for what may be a momentary blip on a customer who HAS paid.
    return NextResponse.json({ state: "pending" }, { status: 200 });
  }
}
