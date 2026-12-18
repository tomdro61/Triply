import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/server";
import { captureAPIError } from "@/lib/sentry";
import { TEST_RESLAB_LOCATION_IDS } from "@/config/admin";
import { stripeKeyMode } from "@/lib/cancellation/source-guard";
import { assertWaitlistSigningSecret } from "@/lib/waitlist/unsubscribe-token";
import { attachRecipients, BOOKING_COLS, parseBookingRows } from "@/lib/trip-emails/bookings";
import { alarm, LEDGER_COLS, sendAll, sweepStaleClaims, toLedgerRow, type TripLedgerRow } from "@/lib/trip-emails/ledger";
import {
  NEXT_TRIP_STATUSES,
  selectNextTripSends,
  type NextTripBookingRow,
  type OtherTrip,
} from "@/lib/trip-emails/next-trip-select";
import { buildNextTripEmail, type NextTripFooter } from "@/lib/trip-emails/next-trip-email";
import { isPathSafeEmail, readResendSubscription } from "@/lib/trip-emails/contact-sync";
import { currentCadRate } from "@/lib/fx/cad-usd";
import { getAirportByCode } from "@/config/airports";
import {
  chunks,
  customerEmbedSchema,
  dbSignal,
  errorMessage,
  IN_CHUNK,
  literalWallClock,
  normalizeEmail,
  oneCustomer,
  readAllPages,
  readDisputedBookingIds,
  readGuests,
  MARKETING_SUPPRESSION,
  readSuppressed,
  redact,
  BOOKINGS_READ_CAP,
  ROW_CAP,
  type Supabase,
} from "@/lib/trip-emails/shared";

/**
 * GET /api/cron/next-trip
 *
 * Daily at 15:07 UTC (vercel.json; mid-morning across US zones, and off the
 * recovery cron's quarter-hours so their Resend calls don't meet). Sends the
 * commercial "Flying from {airport} again?" email 30 days after check-out
 * (rules in src/lib/trip-emails/next-trip-select.ts, content in
 * next-trip-email.ts): skips every opt-out we hold, anyone with another trip
 * on or after this one's check-out, cancelled/refunded/disputed bookings, and
 * any address emailed by it in the last 90 days. Right before each send it
 * also asks Resend whether the address is unsubscribed there (an unsubscribe
 * from a broadcast lives only in Resend): unsubscribed → skipped; Resend's
 * answer unreadable → not sent (two in a row stop the run).
 *
 * LEDGER: trip_emails (migration 053), kind 'next_trip' — the post-trip review
 * cron's loop (src/lib/trip-emails/ledger.ts). The 90-day cap reads the
 * ledger by address.
 *
 * MODE / RECIPIENT: the Stripe key decides live vs test rows, as in the review
 * cron; the recipient is the pre-trip cron's (resolveRecipient in shared.ts:
 * a guest checkout's support-corrected address wins).
 *
 * Gated by NEXT_TRIP_EMAILS_ENABLED=true (merges dark). Needs
 * TRIPLY_POSTAL_ADDRESS (CAN-SPAM footer) and WAITLIST_SIGNING_SECRET (the
 * unsubscribe link); 503 without either. Auth: Bearer CRON_SECRET.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_SENDS_PER_RUN = 40;
/** Check-outs this far back are read; the selector applies the real window. */
const LOOKBACK_DAYS = 36;
const LOOKAHEAD_FROM_DAYS = 27;
const CTX = { label: "next-trip", endpoint: "/api/cron/next-trip" };

async function respond(body: Record<string, unknown>, status = 200) {
  await Sentry.flush(2000).catch(() => {});
  return NextResponse.json(body, { status });
}

function fail(stage: string, message: string) {
  captureAPIError(new Error(`next-trip: ${redact(message)}`), { endpoint: CTX.endpoint, method: "GET", stage });
  return respond({ ok: false, error: redact(message) }, 500);
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (process.env.NEXT_TRIP_EMAILS_ENABLED !== "true") {
    return NextResponse.json({ ok: true, disabled: true });
  }
  const postalAddress = process.env.TRIPLY_POSTAL_ADDRESS?.trim() ?? "";
  if (!postalAddress) {
    captureAPIError(new Error("next-trip: TRIPLY_POSTAL_ADDRESS is not set"), { endpoint: CTX.endpoint, method: "GET", stage: "config" });
    return respond({ ok: false, error: "postal address is not configured" }, 503);
  }
  try {
    assertWaitlistSigningSecret();
  } catch (error) {
    captureAPIError(error instanceof Error ? error : new Error(String(error)), { endpoint: CTX.endpoint, method: "GET", stage: "config" });
    return respond({ ok: false, error: "unsubscribe signing secret is not configured" }, 503);
  }
  const mode = stripeKeyMode();
  if (!mode) {
    captureAPIError(new Error("next-trip: STRIPE_SECRET_KEY is missing or not a live/test key"), {
      endpoint: CTX.endpoint,
      method: "GET",
      stage: "config",
    });
    return respond({ ok: false, error: "deployment mode is unknown" }, 503);
  }
  try {
    return await run({ postalAddress }, mode === "live");
  } catch (error) {
    return fail("unhandled", errorMessage(error));
  }
}

const laterTripSchema = z.object({
  id: z.string(),
  check_in: z.string(),
  stripe_payment_intent_id: z.string().nullable(),
  customers: z.union([customerEmbedSchema, z.array(customerEmbedSchema)]).nullable(),
});

/**
 * Every live (or test, on a test run) confirmed/completed booking with a
 * check-in on or after `fromDate`, keyed by BOTH its guest address and its
 * customers-row address — over-matching only ever means fewer emails.
 */
async function readLaterTrips(supabase: Supabase, live: boolean, fromDate: string): Promise<OtherTrip[]> {
  const raw = await readAllPages("later trips", BOOKINGS_READ_CAP, (f, t) => {
    const q = supabase
      .from("bookings")
      .select("id, check_in, stripe_payment_intent_id, customers!inner(email)")
      .in("status", [...NEXT_TRIP_STATUSES])
      .gte("check_in", fromDate);
    return (live ? q.or("livemode.is.null,livemode.eq.true") : q.eq("livemode", false))
      .order("check_in", { ascending: true })
      .order("id")
      .range(f, t)
      .abortSignal(dbSignal());
  });
  const rows = raw.map((r) => {
    const p = laterTripSchema.safeParse(r);
    if (!p.success) throw new Error(`later-trip row failed validation: ${p.error.message}`);
    return p.data;
  });
  const guests = await readGuests(supabase, [
    ...new Set(rows.map((r) => r.stripe_payment_intent_id).filter((v): v is string => !!v)),
  ]);
  const out: OtherTrip[] = [];
  for (const r of rows) {
    const date = literalWallClock(r.check_in)?.slice(0, 10);
    if (!date) throw new Error(`later-trip row ${r.id} has an unreadable check_in`);
    const emails = new Set<string>();
    const guest = r.stripe_payment_intent_id ? guests.get(r.stripe_payment_intent_id) : undefined;
    for (const e of [guest?.email, oneCustomer(r.customers)?.email]) {
      const n = normalizeEmail(e);
      if (n) emails.add(n);
    }
    for (const email of emails) out.push({ bookingId: r.id, email, checkInDate: date });
  }
  return out;
}

async function readNextTripLedger(
  supabase: Supabase,
  live: boolean,
  bookingIds: string[],
  emails: string[]
): Promise<TripLedgerRow[]> {
  const out: TripLedgerRow[] = [];
  const seen = new Set<string>();
  const add = (data: unknown) => {
    for (const raw of z.array(z.unknown()).parse(data ?? [])) {
      const row = toLedgerRow(raw);
      const key = `${row.bookingId}|${row.kind}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(row);
      }
    }
  };
  for (const batch of chunks(bookingIds, IN_CHUNK)) {
    const l = await supabase.from("trip_emails").select(LEDGER_COLS).eq("kind", "next_trip").in("booking_id", batch).abortSignal(dbSignal());
    if (l.error) throw new Error(`trip_emails read failed: ${l.error.message}`);
    add(l.data);
  }
  // Every next-trip row this deployment's mode sent to these addresses (one
  // per booking ever emailed — small), for the 90-day cap: a staging test send
  // never holds back a real customer's email. A full page fails closed.
  for (const batch of chunks(emails, 50)) {
    const l = await supabase
      .from("trip_emails")
      .select(LEDGER_COLS)
      .eq("kind", "next_trip")
      .eq("livemode", live)
      .in("email", batch)
      .limit(ROW_CAP)
      .abortSignal(dbSignal());
    if (l.error) throw new Error(`trip_emails read failed: ${l.error.message}`);
    if ((l.data ?? []).length >= ROW_CAP) throw new Error(`trip_emails read hit the ${ROW_CAP}-row cap`);
    add(l.data);
  }
  return out;
}

/** The Canadian airports while there is no live CAD rate: their lots are not
 *  sold then (src/lib/fx/cad-usd.ts), so a search there shows nothing. */
function unsellableAirports(nowMs: number): Set<string> {
  if (currentCadRate(new Date(nowMs))) return new Set();
  return new Set(CANADIAN_AIRPORTS);
}
const CANADIAN_AIRPORTS = ["YYZ", "YUL", "YYC", "YOW"].filter((code) => getAirportByCode(code)?.country === "Canada");

async function run(footer: NextTripFooter, live: boolean) {
  const nowMs = Date.now();
  const supabase = await createAdminClient();
  const stale = await sweepStaleClaims(supabase, "next_trip", live, nowMs, CTX);

  const from = new Date(nowMs - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const to = new Date(nowMs - LOOKAHEAD_FROM_DAYS * 86_400_000).toISOString().slice(0, 10);
  // Every page; past BOOKINGS_READ_CAP the run fails (500 + Sentry).
  let rawRows: unknown[];
  try {
    rawRows = await readAllPages("bookings", BOOKINGS_READ_CAP, (f, t) => {
      const base = supabase
        .from("bookings")
        .select(BOOKING_COLS)
        .in("status", [...NEXT_TRIP_STATUSES])
        .gte("check_out", from)
        .lt("check_out", to);
      return (live ? base.or("livemode.is.null,livemode.eq.true") : base.eq("livemode", false))
        .order("check_out", { ascending: true })
        .order("id")
        .range(f, t)
        .abortSignal(dbSignal());
    });
  } catch (e) {
    return fail("bookings_read", errorMessage(e));
  }
  const { rows, invalid } = parseBookingRows(rawRows);
  if (invalid > 0) {
    captureAPIError(new Error(`next-trip: ${invalid} bookings row(s) failed validation and were skipped`), {
      endpoint: CTX.endpoint,
      method: "GET",
      stage: "bookings_parse",
    });
  }
  if (rows.length === 0) return respond({ ok: true, live, scanned: rawRows.length, invalidRows: invalid, sent: 0, staleClaims: stale });

  let recipients: Awaited<ReturnType<typeof attachRecipients>>;
  let laterTrips: OtherTrip[];
  let ledger: TripLedgerRow[];
  let suppressed: Set<string>;
  let disputed: Set<string>;
  try {
    recipients = await attachRecipients(supabase, rows);
    const emails = [
      ...new Set(recipients.rows.map(({ recipient }) => normalizeEmail(recipient?.email)).filter((v): v is string => !!v)),
    ];
    const ids = rows.map((r) => r.id);
    // Later trips: anything checking in from the oldest check-out read onward.
    laterTrips = await readLaterTrips(supabase, live, from);
    ledger = await readNextTripLedger(supabase, live, ids, emails);
    // Every opt-out list AND every address with a dispute on record (a
    // customer who disputed an earlier charge is never marketed to).
    suppressed = await readSuppressed(supabase, emails, MARKETING_SUPPRESSION);
    disputed = await readDisputedBookingIds(supabase, ids);
  } catch (e) {
    return fail("state_read", errorMessage(e));
  }
  if (recipients.noGuest.length > 0) {
    alarm(
      "next_trip_no_guest_snapshot",
      `next-trip: ${recipients.noGuest.length} checkout booking(s) have no readable guest snapshot and were skipped${recipients.drift ? " — most of them: the snapshot shape has likely changed" : ""}`,
      recipients.drift ? "error" : "warning",
      { bookingIds: recipients.noGuest.slice(0, 50) }
    );
  }

  const bookings: NextTripBookingRow[] = recipients.rows.map(({ row, recipient }) => ({
    id: row.id,
    status: row.status,
    cancelState: row.cancel_state,
    checkOut: row.check_out,
    airportCode: row.airport_code,
    reslabLocationId: row.reslab_location_id,
    locationTimezone: row.location_timezone,
    livemode: row.livemode,
    email: recipient?.email ?? null,
    firstName: recipient?.firstName ?? null,
  }));
  const selection = selectNextTripSends(bookings, laterTrips, ledger, nowMs, {
    live,
    testLocationIds: TEST_RESLAB_LOCATION_IDS,
    suppressed,
    disputedBookingIds: disputed,
    unsellableAirports: unsellableAirports(nowMs),
  });

  const result = await sendAll({
    supabase,
    kind: "next_trip",
    live,
    candidates: selection.candidates,
    maxSends: MAX_SENDS_PER_RUN,
    startedMs: nowMs,
    build: (c) => buildNextTripEmail(c, footer),
    precheck: async (c) => {
      // Resend's SDK can't look such an address up (it goes into the URL path
      // unencoded): we can't tell whether it unsubscribed there, so it is not
      // sent — skipped, so a rare address can't stop the whole run.
      if (!isPathSafeEmail(c.email)) return "skip";
      // Paced with the other trip-email Resend calls in this instance
      // (contact-sync.ts RESEND_GAP_MS; it does not pace other senders).
      const { state, detail } = await readResendSubscription(c.email);
      if (state === "unknown") {
        // Each unreadable answer goes to Sentry with Resend's status and
        // error name (never the address).
        captureAPIError(new Error(`next-trip: Resend contact read unknown for booking ${c.bookingId}: ${redact(detail ?? "no detail")}`), {
          endpoint: CTX.endpoint,
          method: "GET",
          stage: "precheck",
        });
        return "unknown";
      }
      return state === "unsubscribed" ? "skip" : "ok";
    },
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
