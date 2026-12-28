import { NextRequest, NextResponse } from "next/server";
import { sendLotCancelNotice } from "@/lib/direct/lot-notice";
import { z } from "zod";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { isAdminEmail } from "@/config/admin";
import { reslab } from "@/lib/reslab/client";
import {
  createRefund,
  getPaymentIntentWithCharge,
  cancelPaymentIntent,
} from "@/lib/stripe/client";
import { sendCancellationConfirmation } from "@/lib/resend/send-cancellation-confirmation";
import { isUsdLabelledBooking } from "@/lib/fx/usd-label";
import { captureAPIError, captureParkGuardError } from "@/lib/sentry";
import { parkGuard, ParkGuardError } from "@/lib/parkguard/client";
import { adminClaim } from "@/lib/cancellation/claim";
import {
  ADMIN_CANCELLATION_REASONS,
  cancellationNoteSchema,
  recordCancellationNote,
  recordCancellationReason,
} from "@/lib/cancellation/reason";
import { pgWholesaleForRow } from "@/lib/cancellation/refund-math";
import { cancelSource, isOtherStripeMode, OTHER_MODE_MESSAGE } from "@/lib/cancellation/source-guard";
import { parseMoneyColumn, pgWholesaleWithheld } from "@/lib/utils/money";

// Sequential ResLab + Stripe + Supabase + Park Guard + email. Pinned so a healthy
// request stays well under adminClaim's 90s stale window — otherwise a slow
// in-flight admin cancel could be re-claimed by a concurrent one.
export const maxDuration = 60;

// Validate cancel-request body at the boundary. Both fields are user-supplied
// from the admin UI; treating them as raw `any` would let a malformed pi_*
// flow into Stripe refund calls and a non-Triply booking number into ResLab.
const cancelSchema = z.object({
  reservationNumber: z.string().min(1, "Reservation number is required"),
  stripePaymentIntentId: z
    .string()
    .startsWith("pi_", "stripePaymentIntentId must be a Stripe PaymentIntent ID")
    .optional(),
  // When true, EVERYTHING is refunded: the Triply service fee and the whole Park
  // Guard premium (Triply eats the PG wholesale). The admin dialog sends it for
  // "Refund everything, Park Guard included" (Park Guard bookings only), e.g.
  // when the lot turned the customer away. Defaults false: the standard path
  // retains the non-refundable service fee.
  refundServiceFee: z.boolean().optional().default(false),
  // The POLICY refund (Terms §5.2, 2026-10-13): refunds the service fee but,
  // like the self-cancel, still withholds the Park Guard wholesale. The admin
  // dialog pre-selects it ("Refund the service fee too") when check-in is more
  // than 24 h away, so a guest who cancels by email gets the same "free
  // cancellation" as one who cancels online. Exclusive with refundServiceFee
  // (the full / goodwill refund).
  refundServiceFeeOnly: z.boolean().optional().default(false),
  // Why (migration 032). REQUIRED for an admin cancel — the admin always knows
  // (or picks "other" + a note). `unknown` is deliberately not accepted here.
  reason: z.enum(ADMIN_CANCELLATION_REASONS, {
    error: "A cancellation reason is required",
  }),
  // Staff-only free text, stored in booking_cancellation_notes (service-role
  // only — never on the customer-readable bookings row).
  note: cancellationNoteSchema.optional(),
});

export async function POST(request: NextRequest) {
  try {
    // Auth check
    const authClient = await createClient();
    const {
      data: { user },
    } = await authClient.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!isAdminEmail(user.email)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const supabase = await createAdminClient();
    const parsed = cancelSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0].message },
        { status: 400 }
      );
    }
    const { reservationNumber, stripePaymentIntentId, refundServiceFee, refundServiceFeeOnly, reason, note } =
      parsed.data;
    if (refundServiceFee && refundServiceFeeOnly) {
      return NextResponse.json(
        { error: "Choose either the full refund or the policy refund, not both" },
        { status: 400 }
      );
    }

    // Pre-check: verify booking exists, is cancellable, and fetch details for email
    const { data: booking } = await supabase
      .from("bookings")
      .select(`
        id, status, location_name, location_address, check_in, check_out, grand_total, triply_service_fee,
        protection_plan, protection_plan_price, protection_plan_wholesale, pg_identifier, stripe_payment_intent_id,
        inventory_source, livemode, reslab_currency,
        customers ( email, first_name, last_name )
      `)
      .eq("reslab_reservation_number", reservationNumber)
      .single();

    if (!booking) {
      return NextResponse.json(
        { error: "Booking not found" },
        { status: 404 }
      );
    }
    if (booking.status !== "confirmed") {
      return NextResponse.json(
        { error: `Booking is already ${booking.status}` },
        { status: 409 }
      );
    }
    // Environment + inventory guards before ANY side effect (direct-lots plan 4b
    // §9 H-C/H-D). This route never aborts once it starts — a wrong-mode refund
    // 404s and the booking is still marked cancelled and emailed — so a booking
    // paid in the other Stripe mode is refused here, outright.
    if (isOtherStripeMode(booking.livemode)) {
      return NextResponse.json({ error: OTHER_MODE_MESSAGE }, { status: 409 });
    }
    const source = cancelSource({ ...booking, reslab_reservation_number: reservationNumber });
    if (source.kind === "inconsistent") {
      captureAPIError(
        new Error(`admin cancel refused for ${reservationNumber}: ${source.detail}`),
        { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 500 }
      );
      return NextResponse.json(
        { error: "This booking's inventory source and number disagree — cancel it by hand (see Sentry)." },
        { status: 500 }
      );
    }

    // Cross-check: if admin supplied a PI, the booking row MUST also have a
    // stored PI AND they MUST match. Otherwise the route could refund an
    // arbitrary admin-supplied pi_* against an unrelated booking's payment.
    // Booking → PI is 1:1; a null stored PI on a booking that's being told
    // to refund means the relationship is unreconcilable from this route.
    if (stripePaymentIntentId) {
      if (!booking.stripe_payment_intent_id) {
        return NextResponse.json(
          { error: "Booking has no stored PaymentIntent — refund cannot be reconciled" },
          { status: 400 }
        );
      }
      if (stripePaymentIntentId !== booking.stripe_payment_intent_id) {
        return NextResponse.json(
          { error: "PaymentIntent does not match this booking" },
          { status: 400 }
        );
      }
    }

    // Use the booking row as the source of truth for the refund target.
    // The admin-supplied PI (if any) was only a cross-check above; sourcing
    // the refund from `booking.stripe_payment_intent_id` ensures that an
    // admin who cancels via a tool that omits the PI param doesn't silently
    // skip the refund on a booking that was actually paid.
    const refundPaymentIntentId = booking.stripe_payment_intent_id;

    // Guard: a booking created from a still-`processing` PaymentIntent (async
    // capture in flight) has amount_received=0, so the refund math below would
    // compute $0 and cancel the ResLab spot WITHOUT refunding the customer —
    // who is then charged in full once the capture settles. Refuse to cancel
    // until the payment reaches a terminal state; the admin can retry shortly.
    // A lookup failure here is intentionally NOT fatal — the existing Step-2
    // handling (piLookupFailed) deals with that; this pre-check only blocks the
    // specific "still settling" case before any side effect runs.
    if (refundPaymentIntentId) {
      try {
        const preCheckPi = await getPaymentIntentWithCharge(refundPaymentIntentId);
        if (preCheckPi.status === "processing") {
          return NextResponse.json(
            {
              error:
                "This payment is still settling. Wait a few minutes until it completes, then cancel — otherwise the refund can't be issued.",
            },
            { status: 409 }
          );
        }
        // The refund nets out earlier refunds, so it needs the charge. A captured
        // payment whose charge we can't read → refuse BEFORE anything changes,
        // rather than release the lot and leave a paid booking unrefunded.
        if (
          (preCheckPi.amount_received ?? 0) > 0 &&
          (!preCheckPi.latest_charge || typeof preCheckPi.latest_charge === "string")
        ) {
          captureAPIError(
            new Error(`Admin cancel: PI ${refundPaymentIntentId} captured but its charge is unreadable — cancel refused before any side effect`),
            { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 409 }
          );
          return NextResponse.json(
            { error: "Couldn't read this payment's refund history from Stripe. Nothing was changed — try again in a minute." },
            { status: 409 }
          );
        }
      } catch {
        // Couldn't read the PI in the pre-check; fall through to the existing
        // Step-2 refund flow, which handles a lookup failure (piLookupFailed).
      }
    }

    // Coordinate with self-service cancellation BEFORE any ResLab/Stripe side
    // effect: claim this booking as `admin_claimed` (a state the reconciliation
    // cron excludes). This blocks — and is blocked by — a customer self-cancel
    // claim/HOLD, so the admin path and the self-cancel path can never both refund
    // the same booking. The admin keeps its own refund policy; this is purely the
    // mutual-exclusion lock. (No customer cancels exist until the flag flips, so
    // today this is a no-op guard; it's the prerequisite that makes the flip safe.)
    let claimResult;
    try {
      claimResult = await adminClaim(reservationNumber);
    } catch (claimErr) {
      captureAPIError(
        claimErr instanceof Error ? claimErr : new Error(String(claimErr)),
        { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 500 }
      );
      return NextResponse.json(
        { error: "Couldn't lock the reservation for cancellation. Please try again." },
        { status: 500 }
      );
    }
    if (!claimResult.claimed) {
      return NextResponse.json(
        {
          error:
            claimResult.reason === "not_confirmed"
              ? "This reservation is no longer confirmed — refresh and check its status."
              : "This reservation is currently being cancelled (a recent attempt, a customer self-cancel, or automated recovery). Please try again in a moment.",
        },
        { status: 409 }
      );
    }

    // Attribute the cancel (migration 032) now that we hold the lock and BEFORE
    // any refund, so the charge.refunded webhook (which only fills an
    // unattributed row) never labels an admin cancel as "system". Best-effort:
    // a failed write is Sentry-logged and the cancel proceeds — but the outcome
    // is returned to the admin page, which must not display a reason or note
    // as recorded when it was not (the note is unrecoverable once the page
    // moves on).
    // Both writes are independent and each is bounded to 3 s inside the
    // helper, so together they add at most one round-trip before ResLab.
    // noteRecorded is null when no note was given.
    const [reasonRecorded, noteRecorded] = await Promise.all([
      recordCancellationReason({
        reservationNumber,
        cancelledBy: "admin",
        reason,
        endpoint: "/api/admin/bookings/cancel",
      }),
      note ? recordCancellationNote(booking.id, note, "/api/admin/bookings/cancel") : null,
    ]);

    const results: {
      reslab: boolean;
      stripe: boolean;
      supabase: boolean;
      email: boolean;
      parkGuard: boolean | null;
      errors: string[];
    } = {
      reslab: false,
      stripe: false,
      supabase: false,
      email: false,
      // null when no protection plan was on the booking, so the all-succeeded
      // check below doesn't penalize cancellations of unprotected bookings.
      parkGuard: booking.protection_plan ? false : null,
      errors: [],
    };
    // Reporting data only: never fails the cancel (allSucceeded ignores
    // `errors`), but it belongs in the human-readable partial message.
    if (!reasonRecorded) {
      results.errors.push("Reason: cancellation reason NOT recorded (see Sentry)");
    }
    if (noteRecorded === false) {
      results.errors.push("Reason: admin note NOT recorded (see Sentry)");
    }

    // Step 1: Cancel in ResLab (release the parking spot). A direct lot has no
    // vendor reservation — Triply issued the number — so there is nothing to
    // release; the step counts as done.
    if (source.kind === "direct") {
      results.reslab = true;
    } else {
      try {
        await reslab.cancelReservation(reservationNumber);
        results.reslab = true;
      } catch (error) {
        const msg =
          error instanceof Error ? error.message : "ResLab cancellation failed";
        results.errors.push(`ResLab: ${msg}`);
      }
    }

    // Step 2 & 3: Stripe refund + Supabase update (run in parallel)
    // Standard cancel RETAINS the Triply service fee (refund = amount charged −
    // service fee). The full-refund path (refundServiceFee) returns the fee too,
    // for cases where the lot turned the customer away and Triply eats its fee.
    // We read the charge from Stripe rather than reconstructing it from stored
    // fields, so partial captures / pricing changes / due-at-location splits
    // can't desync us.
    const serviceFee = parseFloat(booking.triply_service_fee) || 0;
    // Park Guard never refunds Triply the wholesale for any booking. On a
    // STANDARD cancel we therefore withhold the row's wholesale
    // (`protection_plan_wholesale`, snapshotted at fulfilment — migration 021)
    // from the customer's refund, so the PG line breaks even (the withheld
    // wholesale covers what is owed to PG) instead of Triply eating it — the
    // customer still gets their PG margin back as goodwill. Never more than
    // the premium actually paid, via the same helper the self-cancel uses.
    //
    // The full-refund path (refundServiceFee=true; the dialog's "Refund
    // everything, Park Guard included") intentionally refunds EVERYTHING,
    // including the full PG premium — Triply eats the wholesale there by
    // design (it's the goodwill / lot-turned-them-away path).
    const pgPremium = parseMoneyColumn(booking.protection_plan_price);
    const pgRow = pgWholesaleForRow(booking);
    // A plan row with no wholesale is a deploy-window row written before
    // migration 022's repair: withhold nothing (Triply eats it) and flag — only
    // where it changes the money, i.e. the standard path; never guess a tier
    // from the price.
    if (pgRow.missing && !refundServiceFee) {
      captureParkGuardError(
        new Error(
          `Admin cancel: booking has protection_plan set but no protection_plan_wholesale — withheld $0 of the premium (repair per migration 022)`
        ),
        { bookingId: booking.id, reslabReservationNumber: reservationNumber, operation: "update" }
      );
    }
    const pgWholesaleWithheldDollars =
      !refundServiceFee && booking.protection_plan
        ? pgWholesaleWithheld(pgPremium, pgRow.wholesaleDollars)
        : 0;
    // The service fee comes back on the full refund AND on the policy refund.
    const feeRefunded = refundServiceFee || refundServiceFeeOnly;
    const feeWithheld = (feeRefunded ? 0 : serviceFee) + pgWholesaleWithheldDollars;
    let refundAmount = 0;
    // Already refunded before this request (latest_charge.amount_refunded), in
    // dollars — a goodwill refund, or THIS cancel's own refund on a re-drive.
    let priorRefundedDollars = 0;
    // What this cancel should leave the customer with refunded in total
    // (amount_received − withheld); 0 when nothing was captured.
    let refundTarget = 0;
    let piLookupFailed = false;
    // Set when the payment was an uncaptured AUTHORIZATION that we released
    // rather than refunded. Keeps the $0-refund branch below from also firing and
    // reporting a confusing "refund skipped" alongside a successful release.
    let holdReleased = false;
    if (refundPaymentIntentId) {
      try {
        // Charge expanded: the refund must net out what was ALREADY refunded
        // (a goodwill or price-drop refund), exactly as the self-cancel does.
        const pi = await getPaymentIntentWithCharge(refundPaymentIntentId);
        if (pi.status === "requires_capture") {
          // Authorized but NEVER captured — under the manual-capture model this
          // is a normal state, and there is nothing to refund because no money
          // moved. `amount_received` is 0 here, so the refund math below computed
          // $0, skipped the refund, set results.stripe = true, and returned a
          // 200 "cancelled and refunded successfully" — while a live hold sat on
          // the customer's card until Stripe expired it up to 7 days later.
          // Release the hold explicitly.
          try {
            await cancelPaymentIntent(refundPaymentIntentId);
            results.stripe = true;
            holdReleased = true;
            results.errors.push(
              "Stripe: authorization released — the customer was never charged, so no refund was needed"
            );
          } catch (cancelError) {
            piLookupFailed = true; // keeps allSucceeded=false → 207, never a false 200
            const msg =
              cancelError instanceof Error
                ? cancelError.message
                : "authorization release failed";
            results.errors.push(`Stripe: ${msg}`);
            captureAPIError(
              new Error(
                `Admin cancel: failed to release authorization on ${refundPaymentIntentId}; ResLab already released and a live hold remains on the customer's card — cancel it manually in Stripe. ${msg}`
              ),
              {
                endpoint: "/api/admin/bookings/cancel",
                method: "POST",
                statusCode: 207,
              }
            );
          }
        } else if (pi.status === "processing") {
          // Belt-and-suspenders: the pre-check above returns 409 for a
          // processing PI, but if its read failed transiently we fall through
          // to here (ResLab is already released by Step 1). amount_received is
          // 0 while processing, so the math below would compute a $0 refund and
          // report a clean "refunded successfully" 200 — a misleading success
          // on a customer who WILL be charged once capture settles. Force a
          // loud Sentry alert + non-success (207) and issue no false claim; the
          // succeeded webhook + this alert drive the manual refund.
          captureAPIError(
            new Error(
              `Admin cancel: PI ${refundPaymentIntentId} still 'processing' at refund step; ResLab already released, refund NOT issued — manual refund required once it settles`
            ),
            { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 207 }
          );
          results.errors.push(
            "Stripe: payment still settling — refund NOT issued, manual follow-up required once it settles"
          );
          piLookupFailed = true; // keeps results.stripe=false → allSucceeded=false → 207, not a false 200
        } else {
          const amountReceived = (pi.amount_received || 0) / 100;
          // Already refunded, in dollars. A captured payment always has a charge;
          // if Stripe gave none, or didn't expand it, the prior refunds are
          // UNKNOWN — refuse the refund rather than risk refunding twice (the
          // policy refund leaves little or no withheld margin to absorb it).
          const charge = pi.latest_charge;
          const target = Math.max(0, Math.round((amountReceived - feeWithheld) * 100) / 100);
          refundTarget = target;
          if (amountReceived > 0 && (!charge || typeof charge === "string")) {
            piLookupFailed = true; // 207, never a false 200
            const how = `refund $${target.toFixed(2)} less anything already refunded${feeRefunded ? " (service fee included)" : ""}`;
            results.errors.push(
              `Stripe: couldn't read earlier refunds on this payment — refund NOT issued; in Stripe, ${how}, then set the booking to refunded`
            );
            captureAPIError(
              new Error(
                `Admin cancel: PI ${refundPaymentIntentId} has no readable charge (prior refunds unknown); ResLab already released, refund NOT issued — ${how}`
              ),
              { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 207 }
            );
          } else {
            // Only CAPTURED money counts. A released / expired authorization
            // also shows `amount_refunded == amount` on its charge although no
            // money moved — never read that as a refund (pass-3 review). And a
            // partial capture's released remainder is in amount_refunded too.
            priorRefundedDollars =
              pi.status === "succeeded" && amountReceived > 0 && charge && typeof charge !== "string"
                ? Math.max(0, (charge.amount_refunded ?? 0) - ((charge.amount ?? 0) - (charge.amount_captured ?? 0))) / 100
                : 0;
            refundAmount = Math.max(0, Math.round((target - priorRefundedDollars) * 100) / 100);
          }
        }
      } catch (error) {
        piLookupFailed = true;
        const msg = error instanceof Error ? error.message : "PaymentIntent lookup failed";
        results.errors.push(`Stripe: ${msg}`);
        // ResLab is already released and no refund went out — page someone.
        captureAPIError(
          new Error(`Admin cancel: PaymentIntent ${refundPaymentIntentId} lookup failed after ResLab release; refund NOT issued — ${msg}`),
          { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 207 }
        );
      }
    }

    // Issue the refund and learn the ACTUAL outcome BEFORE persisting anything
    // that claims money moved. The old code wrote status + service_fee_refunded
    // from INTENT inside a parallel Promise.allSettled, so a rejected refund
    // left the row "refunded" / service_fee_refunded=true while the customer got
    // nothing — silently corrupting kept-revenue accounting (migration 013),
    // with no retry path (the 409 "already refunded" guard blocks re-runs) and
    // even emailing the customer that a refund was issued.
    const intendToRefund =
      !!refundPaymentIntentId && refundAmount > 0 && !holdReleased;
    if (intendToRefund) {
      try {
        // Reason-independent idempotency key: a retry (or a concurrent admin
        // request that computed the same amount) hits the SAME key → Stripe
        // returns the cached refund rather than issuing a second one. Distinct
        // from the self-cancel `selfcancel:<pi>` key, which is safe because the
        // claim guarantees admin and customer never refund the same PI.
        await createRefund(
          refundPaymentIntentId,
          refundAmount,
          `admin-cancel:${refundPaymentIntentId}`
        );
        results.stripe = true;
      } catch (error) {
        results.errors.push(
          `Stripe: ${error instanceof Error ? error.message : "Refund failed"}`
        );
        // Loud alert, matching the sibling Stripe-failure branches: a refund that
        // failed (ResLab already released) needs on-call attention, not just a 207
        // body. Money-safe (idempotency key prevents a double refund on retry).
        captureAPIError(
          error instanceof Error ? error : new Error(String(error)),
          { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 207 }
        );
      }
    } else if (!piLookupFailed && !holdReleased) {
      // Nothing to refund (no PaymentIntent, or a $0 computed amount because
      // parking was fully due-at-location and the fee is retained). Not a Stripe
      // failure, but surface the surprising $0 case so it isn't read as success.
      results.stripe = true;
      if (refundPaymentIntentId && refundAmount <= 0) {
        results.errors.push(
          priorRefundedDollars > 0
            ? `Stripe: $${priorRefundedDollars.toFixed(2)} was refunded earlier — no further refund issued`
            : `Stripe: refund skipped - computed amount is $${refundAmount} (service_fee=${serviceFee}, pg_wholesale_withheld=${pgWholesaleWithheldDollars})`
        );
      }
    }

    // Persist booking state from the ACTUAL refund outcome.
    // Refunded = this request's refund went through, OR the money was already
    // back before it (a re-drive after this cancel's own refund landed but the
    // status write didn't, or an earlier refund that covers the target) — the
    // self-cancel's rule (finalize.ts). Otherwise a re-drive would write
    // "cancelled, no refund" on a refunded booking.
    const alreadyRefunded =
      !intendToRefund &&
      refundTarget > 0 &&
      priorRefundedDollars >= refundTarget &&
      !piLookupFailed &&
      !holdReleased;
    const wasRefunded = (intendToRefund && results.stripe) || alreadyRefunded;
    // What the customer has got back in total (for the email / response).
    const totalRefunded =
      Math.round(((intendToRefund && results.stripe ? refundAmount : 0) + priorRefundedDollars) * 100) / 100;
    const newStatus = wasRefunded ? "refunded" : "cancelled";
    // The fee was returned if a full OR policy refund actually went through on a
    // booking that had a fee. NOT the same as "full refund": a policy refund (and
    // every self-cancel) returns the fee but still withholds the Park Guard
    // wholesale. The accounting reconciler reads this to exclude the fee from
    // kept revenue (migration 013); PG retention comes from Stripe's actual refund.
    const serviceFeeRefunded = feeRefunded && wasRefunded && serviceFee > 0;

    const { error: bookingUpdateError } = await supabase
      .from("bookings")
      .update({ status: newStatus, service_fee_refunded: serviceFeeRefunded })
      .eq("reslab_reservation_number", reservationNumber);
    if (bookingUpdateError) {
      results.errors.push(`Supabase: ${bookingUpdateError.message || "Update failed"}`);
      // Money may already have moved (wasRefunded) but the status/flag write
      // didn't persist — so Step 3.5's PG cancel is skipped and the row stays
      // "confirmed". PostgREST returns this as an error object (not a throw, so
      // the outer catch never sees it). Capture it explicitly: the PG gating
      // below assumes a Sentry alert exists whenever the Supabase write fails.
      captureAPIError(
        new Error(
          `Admin cancel: booking status update failed after refund=${wasRefunded}: ${bookingUpdateError.message}`
        ),
        { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 207 }
      );
    } else {
      results.supabase = true;
    }

    // Step 3.5: Notify Park Guard of cancellation if booking had protection.
    // The customer was refunded the premium via Stripe (refundAmount above
    // includes it because we read amount_received from Stripe), so PG must
    // mark the reservation cancelled — otherwise PG keeps the customer
    // "covered" and bills Triply for coverage on a refunded booking.
    //
    // Gated on `results.supabase` because the inverse failure mode (Triply
    // row stuck "confirmed" while PG says "cancelled") is worse: customer
    // has stale data they could rebook against. If Supabase failed, ops
    // already has a Sentry alert and will manually reconcile both sides.
    if (booking.protection_plan && booking.id && results.supabase) {
      try {
        await parkGuard.updateReservation(booking.id, { status: "cancelled" });
        results.parkGuard = true;
        // Clear pg_identifier now that PG is cancelled so Stripe's
        // charge.refunded webhook doesn't re-fire the PG cancel. A FULL refund
        // returns the entire charge, so amount_refunded === amount and the
        // webhook reaches its full-refund branch (previously unreachable for
        // admin cancels, which always retained the fee); that branch keys off
        // pg_identifier being set. This mirrors the webhook partial-refund
        // branch's own idempotency clear. Best-effort: a failure here only
        // risks one duplicate (idempotent, try/caught) PG cancel from the
        // webhook — so it's a soft error, not a cancellation failure.
        const { error: pgClearError } = await supabase
          .from("bookings")
          .update({ pg_identifier: null })
          .eq("reslab_reservation_number", reservationNumber);
        if (pgClearError) {
          results.errors.push(
            `Supabase: pg_identifier not cleared (${pgClearError.message}) — webhook may re-fire PG cancel`
          );
        }
      } catch (pgError) {
        results.parkGuard = false;
        const err = pgError instanceof Error ? pgError : new Error(String(pgError));
        const msg = err.message;
        captureParkGuardError(err, {
          bookingId: booking.id,
          reslabReservationNumber: reservationNumber,
          operation: "update",
          ...(pgError instanceof ParkGuardError && { statusCode: pgError.statusCode }),
        });
        results.errors.push(`ParkGuard: cancellation not synced (${msg}) — manual reconcile`);
      }
    }

    // Tell a DIRECT lot (4b plan §3.4): it has no system of ours to look at.
    // Status-driven and claim-guarded — only the caller that wins the claim
    // sends, and only if the lot was told about the booking (§10 F-2). Never throws.
    if (results.supabase && booking.inventory_source === "direct" && booking.stripe_payment_intent_id) {
      await sendLotCancelNotice(booking.stripe_payment_intent_id);
    }

    // Step 4: Send cancellation email to customer
    const customer = booking.customers as unknown as {
      email: string;
      first_name: string | null;
      last_name: string | null;
    } | null;
    if (customer?.email) {
      try {
        // What the customer actually got back OF the PG premium = premium minus
        // the withheld wholesale (0 on a full refund → full premium). Must match
        // what Stripe refunded so the email breakdown reconciles.
        // Zero unless money was ACTUALLY refunded. On the manual-capture
        // `requires_capture` path we release an authorization instead — nothing
        // was ever charged, so nothing is returned, and reporting a $6.99
        // protection refund here would both misstate the email and trip the
        // invariant check below on every single Park Guard cancellation.
        // With an earlier refund in the mix the parking / protection split can't
        // be known — show the total only (no split, no invariant check).
        const protectionPlanRefund =
          wasRefunded && booking.protection_plan && priorRefundedDollars === 0
            ? Math.max(0, pgPremium - pgWholesaleWithheldDollars)
            : 0;
        // Invariant: the protection refund can never exceed the total refund
        // (would mean premium + serviceFee > amount_received — a dirty/partial-
        // capture row). The email template clamps this so the breakdown still
        // reconciles, but that clamp is render-only and can't alert. Surface it
        // here (where Sentry is available) so a broken withholding math isn't
        // silently masked while the refund still reports success.
        if (wasRefunded && protectionPlanRefund > refundAmount) {
          captureAPIError(
            new Error(
              `Admin cancel: protection refund $${protectionPlanRefund} exceeds total refund $${refundAmount} ` +
                `(premium=${pgPremium}, withheld=${pgWholesaleWithheldDollars}, serviceFee=${serviceFee}) — withholding math inconsistent`
            ),
            { endpoint: "/api/admin/bookings/cancel", method: "POST", statusCode: 207 }
          );
        }
        const emailResult = await sendCancellationConfirmation({
          to: customer.email,
          customerName: `${customer.first_name || ""} ${customer.last_name || ""}`.trim() || "Customer",
          confirmationNumber: reservationNumber,
          lotName: booking.location_name || "Parking Location",
          lotAddress: booking.location_address || "",
          checkInDate: booking.check_in,
          checkOutDate: booking.check_out,
          refundAmount: totalRefunded,
          wasRefunded,
          usdLabel: isUsdLabelledBooking(booking),
          // Only surface the fee as "retained" when it actually was. On a full
          // refund the fee is folded into refundAmount and no retained note shows.
          serviceFee: !serviceFeeRefunded && serviceFee > 0 ? serviceFee : undefined,
          protectionPlanRefund: protectionPlanRefund > 0 ? protectionPlanRefund : undefined,
          // Non-refundable PG wholesale retained on a standard cancel, so the
          // email can disclose why the full premium wasn't returned.
          protectionPlanRetained: pgWholesaleWithheldDollars > 0 ? pgWholesaleWithheldDollars : undefined,
        });
        results.email = emailResult.success;
        if (!emailResult.success) {
          results.errors.push("Email: Failed to send cancellation email");
        }
      } catch (error) {
        const msg =
          error instanceof Error ? error.message : "Email send failed";
        results.errors.push(`Email: ${msg}`);
      }
    }

    const allSucceeded =
      results.reslab &&
      results.stripe &&
      results.supabase &&
      results.parkGuard !== false;

    return NextResponse.json(
      {
        success: allSucceeded,
        results,
        newStatus,
        // Whether the reason / note actually landed (migration 032). The page
        // shows them as recorded only when true; `noteRecorded` is null when no
        // note was given.
        reasonRecorded,
        noteRecorded,
        // What THIS request refunded, in dollars, for the dialog's result box
        // (its choices are row-based estimates). 0 when no refund was sent: none
        // due, already refunded earlier, a released hold, a failed lookup. null
        // when the refund call itself failed: Stripe may or may not have made
        // it (a lost response), so never a definite 0 (Codex review, Dec 20).
        refundedNow: intendToRefund ? (results.stripe ? refundAmount : null) : 0,
        message: allSucceeded
          ? `${
              alreadyRefunded
                ? `Reservation cancelled — already refunded $${priorRefundedDollars.toFixed(2)} earlier, no further refund issued`
                : wasRefunded
                ? "Reservation cancelled and refunded successfully"
                : holdReleased
                ? "Reservation cancelled and the card authorization released — the customer was never charged"
                : "Reservation cancelled — no refund was due"
            }${results.email ? " — confirmation email sent" : ""}`
          : `Partial cancellation — ${results.errors.join("; ")}`,
      },
      { status: allSucceeded ? 200 : 207 }
    );
  } catch (error) {
    console.error("Admin cancel error:", error);
    captureAPIError(error instanceof Error ? error : new Error(String(error)), {
      endpoint: "/api/admin/bookings/cancel",
      method: "POST",
      statusCode: 500,
    });
    return NextResponse.json(
      { error: "Failed to cancel reservation" },
      { status: 500 }
    );
  }
}
