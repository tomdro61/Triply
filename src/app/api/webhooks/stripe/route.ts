import { NextRequest, NextResponse } from "next/server";
import { describeRecordedNumber } from "@/lib/direct/confirmation-number";
import { sendLotCancelNotice } from "@/lib/direct/lot-notice";
import { stripe } from "@/lib/stripe/client";
import { createAdminClient } from "@/lib/supabase/server";
import { capturePaymentError, captureParkGuardError, captureNonCheckoutPayment } from "@/lib/sentry";
import { parkGuard, ParkGuardError } from "@/lib/parkguard/client";
import { createBooking, shouldStripeRedeliver } from "@/lib/booking/create-booking";
import { heldByLiveFulfilment } from "@/lib/booking/claim-freshness";
import Stripe from "stripe";
import { recordCancellationReason } from "@/lib/cancellation/reason";
import { handleDisputeChanged, handleDisputeCreated } from "@/lib/disputes/handle-dispute";
import { handleEarlyFraudWarning } from "@/lib/disputes/fraud-warning";

// This handler now CREATES bookings, so it inherits the full fulfilment budget:
// ResLab, capture, Supabase, Park Guard, and two emails.
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const body = await request.text();
  const sig = request.headers.get("stripe-signature");

  if (!sig || !process.env.STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json(
      { error: "Missing signature or webhook secret" },
      { status: 400 }
    );
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(
      body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error("Webhook signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  const supabase = await createAdminClient();

  // Stripe redelivers on any non-2xx. That retry IS the recovery mechanism for a
  // booking whose first fulfilment attempt died mid-flight, so a transient
  // outcome MUST NOT return 2xx. Terminal outcomes must, or Stripe redelivers a
  // settled event for days.
  let retryable = false;

  try {
    switch (event.type) {
    // `amount_capturable_updated` fires when a manual-capture PaymentIntent is
    // authorized — BEFORE any money moves. It is the primary trigger: cards
    // and, since December 2026, Link are held. `succeeded` still fires for a
    // PaymentIntent that was captured at once (a Link payment created before
    // Link got manual capture, the DISABLE_MANUAL_CAPTURE break-glass, or one
    // created before the cutover) and after our own capture, so both drive the
    // same idempotent engine.
    case "payment_intent.succeeded":
    case "payment_intent.amount_capturable_updated": {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;

      const { data: booking, error: lookupErr } = await supabase
        .from("bookings")
        .select("id, status, inventory_source")
        .eq("stripe_payment_intent_id", paymentIntent.id)
        .maybeSingle();

      if (lookupErr) {
        capturePaymentError(
          new Error(`Webhook ${event.type}: lookup failed: ${lookupErr.message}`),
          { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
        );
        // Can't tell whether a booking exists. Retry rather than risk creating
        // a second one.
        retryable = true;
        break;
      }

      if (booking) {
        // Bookings are CREATED with status "confirmed", so an EXISTING booking
        // that is NOT confirmed here was deliberately moved afterward to
        // cancelled / refunded / disputed / completed / payment_failed. A late
        // succeeded event must NOT revert that — the old blind
        // `!== confirmed → confirmed` would silently un-cancel a released,
        // possibly-refunded booking. Alerted for manual review, never overwritten.
        if (booking.status !== "confirmed") {
          capturePaymentError(
            new Error(
              `Webhook ${event.type} fired for booking already in status '${booking.status}' — NOT overwriting to confirmed. If cancelled/refunded, verify the customer's refund.`
            ),
            { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
          );
        } else if (booking.inventory_source === "direct") {
          // A DIRECT booking's lot notice and customer email are sent after the
          // insert; a function that died in between left them unsent. The
          // engine's Step 3 re-runs exactly those (each behind its own claim)
          // — or answers in_progress while the main path is still sending,
          // which asks Stripe to redeliver (4b §9 H-B). A send that fails here
          // is picked up by the sweep's direct backstop.
          try {
            const outcome = await createBooking({ source: "webhook", stripePaymentIntentId: paymentIntent.id });
            retryable = shouldStripeRedeliver(outcome);
          } catch (redriveError) {
            capturePaymentError(
              new Error(
                `Webhook ${event.type}: direct-booking re-send failed: ${
                  redriveError instanceof Error ? redriveError.message : String(redriveError)
                }`
              ),
              { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
            );
          }
        }
        break;
      }

      // A payment that did not come from checkout — a Payment Link sent to a
      // customer, a dashboard charge — lands on this same webhook. Every
      // checkout PaymentIntent is stamped with `lotId` (api/checkout/lot) and
      // has a staged pending row; a non-checkout one has neither. Running the
      // engine on it produced a "cannot fulfil without a payload" ERROR for a
      // payment that needs no fulfilment (TRIPLY-24, a $4.74 Payment Link).
      // Gate on BOTH signals: if a pending row exists we fulfil as normal even
      // without the metadata, so a stamping bug can never strand a real
      // booking — and the sweep cron would still complete it from the row.
      // `customerEmail` is the second checkout-only key; either one marks a
      // checkout, so a future path that drops `lotId` still alerts loudly.
      const looksLikeCheckout = Boolean(
        paymentIntent.metadata?.lotId || paymentIntent.metadata?.customerEmail
      );
      if (!looksLikeCheckout) {
        const { data: staged, error: stagedErr } = await supabase
          .from("pending_bookings")
          .select("stripe_payment_intent_id")
          .eq("stripe_payment_intent_id", paymentIntent.id)
          .maybeSingle();
        if (stagedErr) {
          capturePaymentError(
            new Error(`Webhook ${event.type}: pending_bookings lookup failed: ${stagedErr.message}`),
            { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
          );
          retryable = true;
          break;
        }
        if (!staged) {
          captureNonCheckoutPayment({
            stripePaymentIntentId: paymentIntent.id,
            amount: paymentIntent.amount / 100,
            eventType: event.type,
          });
          break;
        }
      }

      // No booking exists. THIS is the guarantee: create it server-side, from
      // the durable pending row, regardless of what happened to the customer's
      // browser. Replaces the old setTimeout(10s)-then-alert stub, which only
      // ever produced a Sentry event while the customer kept their money gone
      // and their booking non-existent.
      const outcome = await createBooking({
        source: "webhook",
        stripePaymentIntentId: paymentIntent.id,
      });

      // Single source of truth for the redelivery contract (exhaustive; a new
      // outcome variant is a compile error there, not a silent fall-through).
      // A DB-fault needs_reconciliation is retryable; a genuine terminal
      // ambiguity is not — retrying those double-books.
      if (shouldStripeRedeliver(outcome)) {
        retryable = true;
      }
      break;
    }

    // A manual-capture authorization that was cancelled — by us on a teardown
    // path, by Stripe when the hold expired, or from the dashboard. Make sure
    // the pending row doesn't sit in a non-terminal state forever.
    case "payment_intent.canceled": {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;

      const { data: pending, error: pendingErr } = await supabase
        .from("pending_bookings")
        .select("status, reslab_reservation_number, claimed_at")
        .eq("stripe_payment_intent_id", paymentIntent.id)
        .maybeSingle();

      // A DB fault here is not "no pending row" — mirror the bookings reads in
      // this same file and let Stripe redeliver rather than silently skipping
      // the terminal write, the cart release, and the "reservation exists —
      // release manually" alert.
      if (pendingErr) {
        capturePaymentError(
          new Error(`Webhook ${event.type}: pending_bookings lookup failed: ${pendingErr.message}`),
          { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
        );
        retryable = true;
        break;
      }

      if (pending && (pending.status === "pending" || pending.status === "processing")) {
        // Our OWN cancel (a definitive refusal) fires this event while the
        // engine, under a fresh claim, is about to write the release status
        // the customer's answer is read from. Writing `failed` first would
        // lose it (PR 1 review): the claim holder finishes its own row. A
        // stale claim, or a row nobody claimed, is closed here — only if it is
        // still the row that was read (same status, same claim).
        if (!heldByLiveFulfilment(pending)) {
          let close = supabase
            .from("pending_bookings")
            .update({
              status: "failed",
              last_error: "PaymentIntent canceled before fulfilment completed",
            })
            .eq("stripe_payment_intent_id", paymentIntent.id)
            .eq("status", pending.status);
          if (pending.claimed_at) close = close.eq("claimed_at", pending.claimed_at);
          const { error: closeErr } = await close;
          // Not retried (the sweep closes a canceled PaymentIntent's row within
          // ~25 minutes), but never silent.
          if (closeErr) {
            capturePaymentError(
              new Error(`Webhook ${event.type}: could not close the pending row: ${closeErr.message}`),
              { stripePaymentIntentId: paymentIntent.id, ownDataOnly: true }
            );
          }
        }

        // A cancelled authorization with a live ResLab reservation means we hold
        // inventory we can never charge for. Ops must release it.
        if (pending.reslab_reservation_number) {
          capturePaymentError(
            new Error(
              `PaymentIntent ${paymentIntent.id} was canceled but ${describeRecordedNumber(pending.reslab_reservation_number)}.`
            ),
            { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
          );
        }
      }

      // The hold on a payment a PERSON still has to resolve is gone: cancelled
      // by hand, or expired while it waited (a card hold lasts about 7 days;
      // Link's is not published). Nothing here changes the row: whoever
      // resolves it needs to know the money can no longer be captured. One
      // issue per PaymentIntent (2026-12-04 plan, part E).
      if (pending && (pending.status === "needs_reconciliation" || pending.status === "capture_ambiguous")) {
        capturePaymentError(
          new Error(
            `Hold on ${paymentIntent.id} was cancelled or expired (cancellation_reason: ${
              paymentIntent.cancellation_reason ?? "none given"
            }) while its booking waits for a person (pending row '${pending.status}'${
              pending.reslab_reservation_number ? `; ${describeRecordedNumber(pending.reslab_reservation_number)}` : ""
            }). If ResLab created the reservation, we can no longer charge for it: cancel the reservation or collect the money another way. ${
              pending.reslab_reservation_number
                ? "If a person cancelled the hold on purpose, make sure the recorded reservation was cancelled too."
                : "If a person cancelled the hold on purpose, there is nothing more to do."
            }`
          ),
          {
            stripePaymentIntentId: paymentIntent.id,
            amount: paymentIntent.amount / 100,
            fingerprint: ["hold-gone-needs-person", paymentIntent.id],
            // The webhook body is the Stripe event: its metadata holds the
            // customer's email. Send only this report's own data.
            ownDataOnly: true,
          }
        );
      }

      await supabase
        .from("cart_claims")
        .update({ released_at: new Date().toISOString() })
        .eq("stripe_payment_intent_id", paymentIntent.id)
        .is("released_at", null);
      break;
    }

    case "payment_intent.payment_failed": {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      console.error("Payment failed:", paymentIntent.id);

      // The event is a SNAPSHOT from the moment the card was declined, and
      // Stripe guarantees neither order nor single delivery. If the customer has
      // since retried on this same PaymentIntent and it was authorized, this
      // event is stale — acting on it would mark a real booking payment_failed,
      // fail its pending row, or release its cart claim (2026-10-11). Decide on
      // the PaymentIntent as it is NOW.
      let livePi: Stripe.PaymentIntent;
      try {
        livePi = await stripe.paymentIntents.retrieve(paymentIntent.id);
      } catch (retrieveErr) {
        capturePaymentError(
          new Error(
            `Webhook payment_failed: could not read the live PaymentIntent ${paymentIntent.id} — retrying rather than acting on a possibly stale event: ${
              retrieveErr instanceof Error ? retrieveErr.message : String(retrieveErr)
            }`
          ),
          { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
        );
        retryable = true;
        break;
      }
      if (livePi.status === "requires_capture" || livePi.status === "succeeded" || livePi.status === "processing") {
        capturePaymentError(
          new Error(
            `Webhook payment_failed for ${paymentIntent.id} is stale — the PaymentIntent is now ${livePi.status} (a retry on the same payment succeeded); nothing changed`
          ),
          { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
        );
        break;
      }

      const { data: booking, error: lookupErr } = await supabase
        .from("bookings")
        .select("id")
        .eq("stripe_payment_intent_id", paymentIntent.id)
        .single();

      if (lookupErr && lookupErr.code !== "PGRST116") {
        capturePaymentError(
          new Error(`Webhook payment_intent.payment_failed: lookup failed: ${lookupErr.message}`),
          { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
        );
      }

      if (booking) {
        const { error: updateErr } = await supabase
          .from("bookings")
          .update({ status: "payment_failed" })
          .eq("id", booking.id);
        if (updateErr) {
          capturePaymentError(
            new Error(`Webhook payment_intent.payment_failed: status update failed: ${updateErr.message}`),
            { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
          );
        }
        // TODO: a booking can exist here if capture failed AFTER the reservation
        // was created (see the capture_ambiguous status). This only flips status
        // + alerts — it does NOT release the held ResLab spot or cancel Park
        // Guard, so ops must clean up manually. Mirror the charge.refunded branch
        // (reslab.cancelReservation + parkGuard.updateReservation) to automate it.
      }

      // An async payment that failed while deferred has NO booking row — the
      // engine returns `deferred` before creating anything. What it does leave is
      // a pending row and a cart claim, and the claim would otherwise block this
      // customer from re-booking the same lot and dates for 30 minutes right after
      // their payment failed. Release both.
      const { data: failedPending, error: failedPendingErr } = await supabase
        .from("pending_bookings")
        .select("status, reslab_reservation_number")
        .eq("stripe_payment_intent_id", paymentIntent.id)
        .maybeSingle();

      if (failedPendingErr) {
        capturePaymentError(
          new Error(`Webhook payment_failed: pending_bookings lookup failed: ${failedPendingErr.message}`),
          { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
        );
        retryable = true;
        break;
      }

      // A `processing` row is held by a fulfilment caller, and the engine only
      // claims a row AFTER the payment was authorized — so a payment_failed
      // event for it is late or a duplicate (Stripe guarantees neither order
      // nor single delivery): an earlier declined card, before the customer's
      // retry succeeded. Failing that row (or releasing its cart claim) under a
      // live caller is what let a second caller re-fulfil it. Leave it alone;
      // an async payment that genuinely fails after settling is handed back to
      // `pending` by the engine first, so it is still caught here.
      if (failedPending?.status === "processing") {
        capturePaymentError(
          new Error(
            `Webhook payment_failed for ${paymentIntent.id} arrived while a fulfilment holds the row — row and cart claim left as they are; asking Stripe to redeliver`
          ),
          { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
        );
        // Redeliver: by then the holder has either finished (the live
        // PaymentIntent then holds money → stale branch above) or handed the
        // row back as `pending` after a genuinely failed async payment, which
        // the next delivery fails and releases. The sweep is the backstop.
        retryable = true;
        break;
      }

      // Release the cart claim only when nothing is fulfilling this payment:
      // no staged row, a row already finished, or a row THIS event moved to
      // `failed`. A `pending` row the update did NOT match was claimed in the
      // meantime by a caller that now holds the cart (2026-10-11).
      let releaseCartClaim =
        !failedPending || (failedPending.status !== "pending" && failedPending.status !== "processing");

      if (failedPending && failedPending.status === "pending") {
        const { data: failedRows, error: failErr } = await supabase
          .from("pending_bookings")
          .update({
            status: "failed",
            last_error: `PaymentIntent failed: ${
              paymentIntent.last_payment_error?.message || "unknown error"
            }`,
          })
          .eq("stripe_payment_intent_id", paymentIntent.id)
          .eq("status", "pending")
          .select("stripe_payment_intent_id");
        if (failErr) {
          capturePaymentError(
            new Error(`Webhook payment_failed: could not mark ${paymentIntent.id} failed: ${failErr.message}`),
            { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
          );
          retryable = true;
          break;
        }
        releaseCartClaim = (failedRows?.length ?? 0) > 0;

        // A reservation with a failed payment is inventory we hold and can never
        // bill for. Should be rare — the deferral runs before ResLab — but if it
        // happens, ops must release the spot.
        if (failedPending.reslab_reservation_number) {
          capturePaymentError(
            new Error(
              `PaymentIntent ${paymentIntent.id} failed but ${describeRecordedNumber(failedPending.reslab_reservation_number)}.`
            ),
            { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
          );
        }
      }

      if (releaseCartClaim) {
        await supabase
          .from("cart_claims")
          .update({ released_at: new Date().toISOString() })
          .eq("stripe_payment_intent_id", paymentIntent.id)
          .is("released_at", null);
      }

      capturePaymentError(
        new Error(`Payment failed: ${paymentIntent.last_payment_error?.message || "unknown error"}`),
        { stripePaymentIntentId: paymentIntent.id, amount: paymentIntent.amount / 100 }
      );
      break;
    }

    case "charge.dispute.created": {
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId = typeof dispute.payment_intent === "string"
        ? dispute.payment_intent
        : dispute.payment_intent?.id;

      console.error("Dispute created:", dispute.id, "for PI:", paymentIntentId);

      // Ledger row, evidence draft (never submitted), alert email. Runs BEFORE
      // the status flip below: the evidence must describe the booking as it
      // was (cancelled or not), not as `disputed`.
      const ledger = await handleDisputeCreated(supabase, dispute);
      if (ledger.retryable) retryable = true;

      // Flip once: on the delivery that stored the pre-dispute status (an
      // earlier flip would make the redelivery read `disputed` and lose it),
      // and never again on a redelivery that only retries the alert email —
      // that would overwrite whatever status the booking has since.
      if (paymentIntentId && ledger.flipBooking) {
        const { data: booking, error: lookupErr } = await supabase
          .from("bookings")
          .select("id")
          .eq("stripe_payment_intent_id", paymentIntentId)
          .single();

        // A failed lookup or flip asks Stripe to redeliver: the redelivery
        // flips while the booking still has its pre-dispute status.
        if (lookupErr && lookupErr.code !== "PGRST116") {
          retryable = true;
          capturePaymentError(
            new Error(`Webhook charge.dispute.created: lookup failed: ${lookupErr.message}`),
            { stripePaymentIntentId: paymentIntentId, amount: dispute.amount / 100 }
          );
        }

        if (booking) {
          // Compare-and-set: flip only while the booking still has the status
          // the evidence describes, so a refund or cancel that landed while
          // this delivery ran keeps its status. No status to compare (ledger
          // unavailable, or a NULL status — which `<> 'disputed'` would never
          // match): flip unconditionally, as before the ledger existed.
          const base = supabase.from("bookings").update({ status: "disputed" }).eq("id", booking.id);
          const { data: flipped, error: updateErr } = await (ledger.statusBefore
            ? base.eq("status", ledger.statusBefore)
            : base
          ).select("id");
          if (updateErr) {
            retryable = true;
            capturePaymentError(
              new Error(`Webhook charge.dispute.created: status update failed: ${updateErr.message}`),
              { stripePaymentIntentId: paymentIntentId, amount: dispute.amount / 100 }
            );
          } else if (!flipped?.length) {
            // Not an error to retry: the booking moved on (e.g. refunded)
            // while this delivery ran. Recorded so the dispute and the
            // booking's status can be reconciled by hand.
            capturePaymentError(
              new Error(`Webhook charge.dispute.created: booking ${booking.id} not flipped to disputed — its status changed from ${ledger.statusBefore} since the dispute opened`),
              { stripePaymentIntentId: paymentIntentId, amount: dispute.amount / 100 }
            );
          }
        }
      }

      capturePaymentError(
        new Error(`Dispute created: ${dispute.reason || "unknown"} - amount: ${dispute.amount / 100}`),
        { stripePaymentIntentId: paymentIntentId || "unknown", amount: dispute.amount / 100 }
      );
      break;
    }

    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const dispute = event.data.object as Stripe.Dispute;
      if ((await handleDisputeChanged(supabase, dispute)).retryable) retryable = true;
      break;
    }

    case "radar.early_fraud_warning.created": {
      const warning = event.data.object as Stripe.Radar.EarlyFraudWarning;
      if ((await handleEarlyFraudWarning(supabase, warning)).retryable) retryable = true;
      break;
    }

    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const paymentIntentId = typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : charge.payment_intent?.id;

      const isFullRefund = charge.amount_refunded === charge.amount;

      if (paymentIntentId) {
        const { data: booking, error: lookupErr } = await supabase
          .from("bookings")
          .select("id, protection_plan, protection_plan_price, pg_identifier, pg_sync_status, inventory_source")
          .eq("stripe_payment_intent_id", paymentIntentId)
          .single();

        if (lookupErr && lookupErr.code !== "PGRST116") {
          // PGRST116 = no rows found. Legitimate when a refund fires for a
          // pre-Triply charge or a test-mode payment that never produced a
          // booking row; suppressing keeps the Sentry signal actionable.
          capturePaymentError(
            new Error(`Webhook charge.refunded: bookings lookup failed: ${lookupErr.message}`),
            { stripePaymentIntentId: paymentIntentId, amount: charge.amount_refunded / 100 }
          );
        }

        if (booking) {
          // Did the refunded amount cover the Park Guard premium? If so we
          // must notify PG — they don't observe Stripe refunds and would
          // keep billing Triply for coverage on a refunded premium.
          //
          // Threshold = the price THIS booking was charged
          // (booking.protection_plan_price), never the live constant. If
          // retail has shifted since charge, the live constant would
          // mis-classify partial refunds inside the price-change window
          // (e.g., a $12.99 booking partially refunded $11.50 after a drop
          // to $10.99 would be auto-PG-canceled when it shouldn't be). For
          // legacy dirty rows missing the stored price (migration 011's
          // CHECK blocks new inserts; pre-CHECK rows may still exist), we
          // can't compute the threshold safely — alert ops and skip the
          // auto-cancel branch. PG cancellation, if warranted, gets handled
          // manually.
          const rowPriceCents = booking.protection_plan_price
            ? Math.round(parseFloat(booking.protection_plan_price) * 100)
            : 0;
          const dirtyRow = !!booking.protection_plan && rowPriceCents <= 0;
          if (dirtyRow) {
            captureParkGuardError(
              new Error(
                "Webhook charge.refunded: booking has protection_plan set but no protection_plan_price; skipping auto-cancel (cannot compute refund threshold safely)."
              ),
              { bookingId: booking.id, operation: "update" }
            );
          }
          const refundCoversProtection =
            !!booking.protection_plan &&
            !dirtyRow &&
            charge.amount_refunded >= rowPriceCents;

          if (!isFullRefund) {
            // Partial refund (dispute concession, customer-service goodwill,
            // PG-premium-only refund). Don't flip booking status — parking
            // spot still booked.
            if (refundCoversProtection && booking.pg_identifier) {
              try {
                await parkGuard.updateReservation(booking.id, { status: "cancelled" });
                // Clear pg_identifier so Stripe's at-least-once retry of this
                // event, or further partial refunds, can't re-fire PG cancel.
                // The identifier is preserved in PG's portal and in Sentry
                // from the original capture; clearing it locally is purely
                // for idempotency on subsequent webhook deliveries.
                const { error: clearErr } = await supabase
                  .from("bookings")
                  .update({ pg_identifier: null })
                  .eq("id", booking.id);
                if (clearErr) {
                  captureParkGuardError(
                    new Error(
                      `Webhook partial refund: PG cancelled but pg_identifier clear failed: ${clearErr.message}`
                    ),
                    { bookingId: booking.id, operation: "update" }
                  );
                }
              } catch (pgError) {
                captureParkGuardError(
                  pgError instanceof Error ? pgError : new Error(String(pgError)),
                  {
                    bookingId: booking.id,
                    operation: "update",
                    ...(pgError instanceof ParkGuardError && { statusCode: pgError.statusCode }),
                  }
                );
              }
            }

            capturePaymentError(
              new Error(
                `Partial refund on booking ${booking.id}: $${(charge.amount_refunded / 100).toFixed(2)} of $${(charge.amount / 100).toFixed(2)}${refundCoversProtection ? " — PG cancellation triggered" : ""}`
              ),
              { stripePaymentIntentId: paymentIntentId, amount: charge.amount_refunded / 100 }
            );
            break;
          }

          // Never overwrite `disputed` (the dispute record is what ops works
          // from) or `payment_failed`. `.select` tells us whether the status
          // actually advanced: a filtered-out UPDATE returns no error and no
          // rows, and the side effects below that describe a NEW refund-
          // cancellation must not fire for a row that didn't move.
          const { data: advanced, error: updateErr } = await supabase
            .from("bookings")
            .update({ status: "refunded" })
            .eq("id", booking.id)
            .not("status", "in", "(disputed,payment_failed)")
            .select("id");
          const statusAdvanced = !updateErr && (advanced?.length ?? 0) > 0;

          if (updateErr) {
            capturePaymentError(
              new Error(`Webhook charge.refunded: status update failed: ${updateErr.message}`),
              { stripePaymentIntentId: paymentIntentId, amount: charge.amount_refunded / 100 }
            );
          } else if (!statusAdvanced) {
            // A refund on a disputed / payment_failed row is a payment event,
            // not a checkout-step failure: tag it with the PI + amount so ops
            // can find the charge.
            capturePaymentError(
              new Error(
                `Full refund on booking ${booking.id} left its status as is (disputed or payment_failed) — check the dispute/payment record`
              ),
              { stripePaymentIntentId: paymentIntentId, amount: charge.amount_refunded / 100 }
            );
          }

          // Any full refund that left a DIRECT row refunded — including one the
          // app issued itself — gets the lot cancel notice. The claim sends it
          // at most once across this webhook, the cancel routes and the sweep.
          if (statusAdvanced && booking.inventory_source === "direct") {
            await sendLotCancelNotice(paymentIntentId);
          }

          // Attribute it (migration 032) ONLY if no cancel path already did.
          // The admin and self-cancel routes record their reason before they
          // refund, so reaching here unattributed means the refund came from
          // outside the app (Stripe dashboard, partner) — reason unknown.
          // Best-effort; never fails the webhook.
          if (statusAdvanced) {
            await recordCancellationReason({
              bookingId: booking.id,
              cancelledBy: "system",
              reason: "unknown",
              onlyIfUnset: true,
              endpoint: "/api/webhooks/stripe",
            });
          }

          // Stripe-side refunds (dashboard, dispute resolution, partner refunds)
          // bypass the admin cancel route. Notify Park Guard so they don't
          // continue billing Triply for a refunded booking. Gated on
          // pg_identifier to avoid re-firing if a prior partial-refund event
          // already cleared it (idempotency).
          if (booking.protection_plan && booking.pg_identifier && !updateErr) {
            try {
              await parkGuard.updateReservation(booking.id, { status: "cancelled" });
            } catch (pgError) {
              captureParkGuardError(
                pgError instanceof Error ? pgError : new Error(String(pgError)),
                {
                  bookingId: booking.id,
                  operation: "update",
                  ...(pgError instanceof ParkGuardError && { statusCode: pgError.statusCode }),
                }
              );
            }
          } else if (
            booking.protection_plan &&
            !booking.pg_identifier &&
            booking.pg_sync_status !== "synced" &&
            !updateErr
          ) {
            // Orphan: customer paid for protection but PG capture never
            // produced an identifier — capture failed or MISSING_DATA
            // happened. Ops needs to verify PG side so the reconciliation
            // script doesn't later re-enroll a refunded booking.
            //
            // Excludes the "captured then cleared by a prior partial-refund
            // event" case, where pg_sync_status stays 'synced' even after
            // pg_identifier is nulled. That state was already handled by
            // the partial-refund branch's PG cancel call.
            captureParkGuardError(
              new Error(
                `Full refund on protection-opted booking ${booking.id} with no pg_identifier — verify PG side has no active enrollment to avoid post-refund billing`
              ),
              { bookingId: booking.id, operation: "update" }
            );
          }
        }
      }
      break;
    }

      default:
        break;
    }
  } catch (handlerError) {
    // An unhandled throw from a handler (most likely createBooking, or a
    // transient Stripe/Supabase error) used to escape as an opaque 500 with no
    // body and no Sentry capture. Capture it, and ask Stripe to redeliver — a
    // throw here is by definition an unresolved state, and createBooking never
    // throws for a business outcome (those are returned), so a retry either
    // recovers from a transient fault or keeps a genuine bug loud.
    capturePaymentError(
      handlerError instanceof Error ? handlerError : new Error(String(handlerError)),
      {
        stripePaymentIntentId:
          "id" in event.data.object ? (event.data.object.id as string) : undefined,
      }
    );
    return NextResponse.json(
      { received: true, retry: true, error: "handler error" },
      { status: 503 }
    );
  }

  if (retryable) {
    // NOT an error — a deliberate request for redelivery. Stripe backs off and
    // retries for ~3 days, which is the durable queue that finishes bookings
    // abandoned mid-flight. Every terminal outcome above falls through to the
    // 2xx below so Stripe stops redelivering settled events.
    return NextResponse.json(
      { received: true, retry: true },
      { status: 503 }
    );
  }

  return NextResponse.json({ received: true });
}
