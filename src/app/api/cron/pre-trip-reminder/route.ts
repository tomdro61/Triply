import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/server";
import { captureAPIError } from "@/lib/sentry";
import { TEST_RESLAB_LOCATION_IDS } from "@/config/admin";
import { stripeKeyMode } from "@/lib/cancellation/source-guard";
import { requireBookingLinkSecret } from "@/lib/confirmation/booking-key";
import { attachRecipients, BOOKING_COLS, parseBookingRows } from "@/lib/trip-emails/bookings";
import { alarm, LEDGER_COLS, sendAll, sweepStaleClaims, toLedgerRow, type TripLedgerRow } from "@/lib/trip-emails/ledger";
import { selectPreTripSends, type PreTripBookingRow } from "@/lib/trip-emails/pre-trip-select";
import { buildPreTripEmail } from "@/lib/trip-emails/pre-trip-email";
import {
  BOOKINGS_READ_CAP,
  chunks,
  dbSignal,
  errorMessage,
  IN_CHUNK,
  readAllPages,
  readDisputedBookingIds,
  redact,
} from "@/lib/trip-emails/shared";

/**
 * GET /api/cron/pre-trip-reminder
 *
 * Hourly (vercel.json). Sends the transactional "your parking is tomorrow"
 * reminder from 18:00 lot-local time on the evening before check-in (rules in
 * src/lib/trip-emails/pre-trip-select.ts; content in pre-trip-email.ts).
 *
 * LEDGER: trip_emails (migration 053), kind 'pre_trip' — the post-trip review
 * cron's claim → sent | failed | retry | unconfirmed loop
 * (src/lib/trip-emails/ledger.ts), with a Resend Idempotency-Key per booking.
 *
 * MODE: staging and production share one database; the run's Stripe key
 * decides which bookings it may email (live/NULL vs livemode = false), so a
 * staging run never emails a real customer.
 *
 * RECIPIENT: the booked guest from pending_bookings.customer, the customers
 * row only for bookings without a PaymentIntent. One difference from the
 * review cron, on purpose: for a GUEST checkout whose customers row support
 * corrected, the corrected address wins (resolveRecipient in shared.ts) —
 * this email carries the working booking link. Do not "align" the two.
 *
 * Gated by PRE_TRIP_REMINDER_EMAILS_ENABLED=true (merges dark). Needs
 * BOOKING_LINK_SIGNING_SECRET for the "View your booking" link; 503 without
 * it. Auth: `Authorization: Bearer <CRON_SECRET>`.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_SENDS_PER_RUN = 40;
const CTX = { label: "pre-trip-reminder", endpoint: "/api/cron/pre-trip-reminder" };

async function respond(body: Record<string, unknown>, status = 200) {
  await Sentry.flush(2000).catch(() => {});
  return NextResponse.json(body, { status });
}

function fail(stage: string, message: string) {
  captureAPIError(new Error(`pre-trip-reminder: ${redact(message)}`), { endpoint: CTX.endpoint, method: "GET", stage });
  return respond({ ok: false, error: redact(message) }, 500);
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (process.env.PRE_TRIP_REMINDER_EMAILS_ENABLED !== "true") {
    return NextResponse.json({ ok: true, disabled: true });
  }
  try {
    requireBookingLinkSecret();
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: CTX.endpoint, method: "GET", stage: "config" });
    return respond({ ok: false, error: "booking link secret is not configured" }, 503);
  }
  const mode = stripeKeyMode();
  if (!mode) {
    captureAPIError(new Error("pre-trip-reminder: STRIPE_SECRET_KEY is missing or not a live/test key"), {
      endpoint: CTX.endpoint,
      method: "GET",
      stage: "config",
    });
    return respond({ ok: false, error: "deployment mode is unknown" }, 503);
  }
  try {
    return await run(mode === "live");
  } catch (error) {
    return fail("unhandled", errorMessage(error));
  }
}

async function run(live: boolean) {
  const nowMs = Date.now();
  const supabase = await createAdminClient();
  const stale = await sweepStaleClaims(supabase, "pre_trip", live, nowMs, CTX);

  // check_in is a literal TIMESTAMP; two UTC calendar dates with slack each
  // side bound it without converting it — the selector makes the real,
  // lot-local decision.
  const from = new Date(nowMs - 86_400_000).toISOString().slice(0, 10);
  const to = new Date(nowMs + 3 * 86_400_000).toISOString().slice(0, 10);
  // Every page: a due booking must never be cut off by a row cap. Past
  // BOOKINGS_READ_CAP the run fails (500 + Sentry) rather than judge part.
  let rawRows: unknown[];
  try {
    rawRows = await readAllPages("bookings", BOOKINGS_READ_CAP, (f, t) => {
      const base = supabase.from("bookings").select(BOOKING_COLS).eq("status", "confirmed").gte("check_in", from).lt("check_in", to);
      return (live ? base.or("livemode.is.null,livemode.eq.true") : base.eq("livemode", false))
        .order("check_in", { ascending: true })
        .order("id")
        .range(f, t)
        .abortSignal(dbSignal());
    });
  } catch (e) {
    return fail("bookings_read", errorMessage(e));
  }
  const { rows, invalid } = parseBookingRows(rawRows);
  if (invalid > 0) {
    captureAPIError(new Error(`pre-trip-reminder: ${invalid} bookings row(s) failed validation and were skipped`), {
      endpoint: CTX.endpoint,
      method: "GET",
      stage: "bookings_parse",
    });
  }
  if (rows.length === 0) return respond({ ok: true, live, scanned: rawRows.length, invalidRows: invalid, sent: 0, staleClaims: stale });

  let ledger: TripLedgerRow[];
  let disputed: Set<string>;
  let recipients: Awaited<ReturnType<typeof attachRecipients>>;
  try {
    recipients = await attachRecipients(supabase, rows);
    const ids = rows.map((r) => r.id);
    ledger = [];
    for (const batch of chunks(ids, IN_CHUNK)) {
      const l = await supabase.from("trip_emails").select(LEDGER_COLS).eq("kind", "pre_trip").in("booking_id", batch).abortSignal(dbSignal());
      if (l.error) throw new Error(`trip_emails read failed: ${l.error.message}`);
      for (const raw of z.array(z.unknown()).parse(l.data ?? [])) ledger.push(toLedgerRow(raw));
    }
    disputed = await readDisputedBookingIds(supabase, ids);
  } catch (e) {
    return fail("state_read", errorMessage(e));
  }
  if (recipients.noGuest.length > 0) {
    alarm(
      "pre_trip_reminder_no_guest_snapshot",
      `pre-trip-reminder: ${recipients.noGuest.length} checkout booking(s) have no readable guest snapshot and were skipped${recipients.drift ? " — most of them: the snapshot shape has likely changed" : ""}`,
      recipients.drift ? "error" : "warning",
      { bookingIds: recipients.noGuest.slice(0, 50) }
    );
  }

  const bookings: PreTripBookingRow[] = recipients.rows.map(({ row, recipient }) => ({
    id: row.id,
    status: row.status,
    cancelState: row.cancel_state,
    checkIn: row.check_in,
    createdAt: row.created_at,
    locationName: row.location_name,
    locationAddress: row.location_address,
    airportCode: row.airport_code,
    reslabLocationId: row.reslab_location_id,
    locationTimezone: row.location_timezone,
    livemode: row.livemode,
    confirmationNumber: row.reslab_reservation_number,
    email: recipient?.email ?? null,
    firstName: recipient?.firstName ?? null,
  }));
  const selection = selectPreTripSends(bookings, ledger, nowMs, {
    live,
    testLocationIds: TEST_RESLAB_LOCATION_IDS,
    disputedBookingIds: disputed,
  });

  const result = await sendAll({
    supabase,
    kind: "pre_trip",
    live,
    candidates: selection.candidates,
    maxSends: MAX_SENDS_PER_RUN,
    startedMs: nowMs,
    build: buildPreTripEmail,
    ctx: CTX,
    report: {
      scanned: rawRows.length,
      invalidRows: invalid,
      noGuestSnapshot: recipients.noGuest.length,
      correctedAddress: recipients.corrected,
      candidates: selection.candidates.length,
      staleClaims: stale,
      skipped: selection.skipped,
    },
    guestDrift: recipients.drift,
  });
  return respond(result.body, result.status);
}
