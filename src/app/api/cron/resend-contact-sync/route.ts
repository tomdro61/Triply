import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/server";
import { captureAPIError } from "@/lib/sentry";
import { TEST_RESLAB_LOCATION_IDS } from "@/config/admin";
import { stripeKeyMode } from "@/lib/cancellation/source-guard";
import { attachRecipients, BOOKING_COLS, parseBookingRows } from "@/lib/trip-emails/bookings";
import { alarm } from "@/lib/trip-emails/ledger";
import {
  classifySyncFailure,
  ContactSyncError,
  CONTACT_CALL_TIMEOUT_MS,
  LOOKBACK_HOURS,
  segmentIdsFromEnv,
  selectContactSyncs,
  SYNC_STATUSES,
  upsertContact,
  type ContactGroup,
  type SegmentIds,
  type SyncBookingRow,
  type SyncLedgerRow,
} from "@/lib/trip-emails/contact-sync";
import {
  chunks,
  DB_TIMEOUT_MS,
  dbSignal,
  errorMessage,
  IN_CHUNK,
  normalizeEmail,
  readDisputedBookingIds,
  readSuppressed,
  redact,
  ROW_CAP,
  type Supabase,
} from "@/lib/trip-emails/shared";

/**
 * GET /api/cron/resend-contact-sync
 *
 * Hourly (vercel.json). Upserts each recently paid booking's guest as a Resend
 * contact (first/last name; properties airport_code, last_checkin,
 * last_checkout) and adds it to ONE segment: EWR → RESEND_SEGMENT_EWR, LAX →
 * RESEND_SEGMENT_LAX, everything else → RESEND_SEGMENT_GENERAL. Rules in
 * src/lib/trip-emails/contact-sync.ts.
 *
 * WHY A CRON, not a call in the booking flow: it can never block, slow or fail
 * a booking (a Resend outage just leaves rows for the next run), it is
 * retryable from a ledger, and it reads the same booked-guest snapshot and
 * opt-out lists as our other crons in one place.
 *
 * LEDGER: resend_contact_syncs (migration 053), one row per booking: synced |
 * retry (transient, up to MAX_ATTEMPTS) | failed (Resend rejected it).
 *
 * MODE: only a LIVE deployment writes to Resend, and only live bookings. A
 * test-key run (staging) is a dry run: it reports what it would sync and
 * writes nothing — staging shares the Resend account, so a test booking must
 * never become a real contact.
 *
 * Gated by RESEND_CONTACT_SYNC_ENABLED=true (merges dark). Needs the three
 * RESEND_SEGMENT_* ids; 503 without any. Auth: Bearer CRON_SECRET.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_GROUPS_PER_RUN = 40;
const RUN_DEADLINE_MS = 52_000;
/** Worst case for one contact: three Resend calls + one ledger write. */
const GROUP_RESERVE_MS = CONTACT_CALL_TIMEOUT_MS * 3 + DB_TIMEOUT_MS;
const ENDPOINT = "/api/cron/resend-contact-sync";

async function respond(body: Record<string, unknown>, status = 200) {
  await Sentry.flush(2000).catch(() => {});
  return NextResponse.json(body, { status });
}

function capture(stage: string, message: string) {
  captureAPIError(new Error(`resend-contact-sync: ${redact(message)}`), { endpoint: ENDPOINT, method: "GET", stage });
}

function fail(stage: string, message: string) {
  capture(stage, message);
  return respond({ ok: false, error: redact(message) }, 500);
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (process.env.RESEND_CONTACT_SYNC_ENABLED !== "true") {
    return NextResponse.json({ ok: true, disabled: true });
  }
  const segments = segmentIdsFromEnv();
  if (!segments) {
    capture("config", "RESEND_SEGMENT_EWR / RESEND_SEGMENT_LAX / RESEND_SEGMENT_GENERAL not all set");
    return respond({ ok: false, error: "segment ids are not configured" }, 503);
  }
  const mode = stripeKeyMode();
  if (!mode) {
    capture("config", "STRIPE_SECRET_KEY is missing or not a live/test key");
    return respond({ ok: false, error: "deployment mode is unknown" }, 503);
  }
  try {
    return await run(segments, mode === "live");
  } catch (error) {
    return fail("unhandled", errorMessage(error));
  }
}

const syncLedgerSchema = z.object({
  booking_id: z.string(),
  status: z.enum(["synced", "retry", "failed"]),
  attempts: z.number().int(),
});

async function readLedger(supabase: Supabase, ids: string[]): Promise<SyncLedgerRow[]> {
  const out: SyncLedgerRow[] = [];
  for (const batch of chunks(ids, IN_CHUNK)) {
    const { data, error } = await supabase
      .from("resend_contact_syncs")
      .select("booking_id, status, attempts")
      .in("booking_id", batch)
      .abortSignal(dbSignal());
    if (error) throw new Error(`resend_contact_syncs read failed: ${error.message}`);
    for (const raw of data ?? []) {
      const p = syncLedgerSchema.safeParse(raw);
      if (!p.success) throw new Error(`resend_contact_syncs row failed validation: ${p.error.message}`);
      out.push({ bookingId: p.data.booking_id, status: p.data.status, attempts: p.data.attempts });
    }
  }
  return out;
}

/** One ledger row per booking in the group. Returns false when it was not recorded. */
async function record(
  supabase: Supabase,
  group: ContactGroup,
  segmentId: string,
  status: "synced" | "retry" | "failed",
  lastError: string | null
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  let ok = true;
  for (const bookingId of group.bookingIds) {
    const { error } = await supabase
      .from("resend_contact_syncs")
      .upsert(
        {
          booking_id: bookingId,
          email: group.email,
          status,
          segment_id: segmentId,
          attempts: group.attempts + 1,
          last_error: lastError,
          updated_at: nowIso,
          synced_at: status === "synced" ? nowIso : null,
        },
        { onConflict: "booking_id" }
      )
      .abortSignal(dbSignal());
    if (error) {
      ok = false;
      capture("ledger_write", `status '${status}' not recorded for booking ${bookingId}: ${error.message}`);
    }
  }
  return ok;
}

async function run(segments: SegmentIds, live: boolean) {
  const nowMs = Date.now();
  const supabase = await createAdminClient();
  const since = new Date(nowMs - LOOKBACK_HOURS * 3_600_000).toISOString();
  const { data, error } = await supabase
    .from("bookings")
    .select(BOOKING_COLS)
    .in("status", [...SYNC_STATUSES])
    .gte("created_at", since)
    // Live bookings only, on every run (a dry run reports the same set).
    .or("livemode.is.null,livemode.eq.true")
    .order("created_at", { ascending: true })
    .limit(ROW_CAP)
    .abortSignal(dbSignal());
  if (error) return fail("bookings_read", `bookings read failed: ${error.message}`);
  const rawRows: unknown[] = data ?? [];
  if (rawRows.length >= ROW_CAP) {
    alarm("resend_contact_sync_row_cap", `resend-contact-sync: bookings read hit the ${ROW_CAP}-row cap; some contacts wait for a later run`, "warning");
  }
  const { rows, invalid } = parseBookingRows(rawRows);
  if (invalid > 0) capture("bookings_parse", `${invalid} bookings row(s) failed validation and were skipped`);
  if (rows.length === 0) return respond({ ok: true, live, dryRun: !live, scanned: rawRows.length, invalidRows: invalid, synced: 0 });

  let recipients: Awaited<ReturnType<typeof attachRecipients>>;
  let ledger: SyncLedgerRow[];
  let suppressed: Set<string>;
  let disputed: Set<string>;
  try {
    recipients = await attachRecipients(supabase, rows);
    const ids = rows.map((r) => r.id);
    const emails = [
      ...new Set(recipients.rows.map(({ recipient }) => normalizeEmail(recipient?.email)).filter((v): v is string => !!v)),
    ];
    ledger = await readLedger(supabase, ids);
    suppressed = await readSuppressed(supabase, emails);
    disputed = await readDisputedBookingIds(supabase, ids);
  } catch (e) {
    return fail("state_read", errorMessage(e));
  }
  if (recipients.noGuest.length > 0) {
    alarm(
      "resend_contact_sync_no_guest_snapshot",
      `resend-contact-sync: ${recipients.noGuest.length} checkout booking(s) have no readable guest snapshot and were skipped${recipients.drift ? " — most of them: the snapshot shape has likely changed" : ""}`,
      recipients.drift ? "error" : "warning",
      { bookingIds: recipients.noGuest.slice(0, 50) }
    );
  }

  const bookings: SyncBookingRow[] = recipients.rows.map(({ row, recipient }) => ({
    id: row.id,
    status: row.status,
    cancelState: row.cancel_state,
    checkIn: row.check_in,
    checkOut: row.check_out,
    airportCode: row.airport_code,
    reslabLocationId: row.reslab_location_id,
    livemode: row.livemode,
    email: recipient?.email ?? null,
    firstName: recipient?.firstName ?? null,
    lastName: recipient?.lastName ?? null,
  }));
  const selection = selectContactSyncs(bookings, ledger, {
    testLocationIds: TEST_RESLAB_LOCATION_IDS,
    suppressed,
    disputedBookingIds: disputed,
  });
  const report = {
    live,
    scanned: rawRows.length,
    invalidRows: invalid,
    noGuestSnapshot: recipients.noGuest.length,
    contacts: selection.groups.length,
    bySegment: {
      ewr: selection.groups.filter((g) => g.segment === "ewr").length,
      lax: selection.groups.filter((g) => g.segment === "lax").length,
      general: selection.groups.filter((g) => g.segment === "general").length,
    },
    skipped: selection.skipped,
  };
  if (!live) {
    // Dry run: counts only, no address, no Resend call, no ledger write.
    return respond({ ok: !recipients.drift, dryRun: true, ...report }, recipients.drift ? 500 : 200);
  }

  const result = { synced: 0, retry: 0, failed: 0, ledgerWriteFailed: 0, deferredToNextRun: 0 };
  let stoppedEarly: "config" | "resend_unreachable" | "systematic_rejection" | null = null;
  let transientInARow = 0;
  let lastRejection: { key: string; group: ContactGroup } | null = null;
  for (const [i, group] of selection.groups.entries()) {
    if (i >= MAX_GROUPS_PER_RUN || Date.now() - nowMs + GROUP_RESERVE_MS > RUN_DEADLINE_MS) {
      result.deferredToNextRun = selection.groups.length - i;
      break;
    }
    const segmentId = segments[group.segment];
    try {
      await upsertContact(group, segmentId);
    } catch (error) {
      const message = redact(errorMessage(error)).slice(0, 500);
      const kind = classifySyncFailure(error);
      if (kind === "config") {
        capture("resend", message);
        // Not this contact's fault: leave it for a later run, untouched.
        result.deferredToNextRun = selection.groups.length - i;
        stoppedEarly = "config";
        break;
      }
      if (kind === "retry") {
        result.retry++;
        if (!(await record(supabase, group, segmentId, "retry", message))) result.ledgerWriteFailed++;
        lastRejection = null;
        if (++transientInARow >= 3) {
          result.deferredToNextRun = selection.groups.length - i - 1;
          alarm("resend_contact_sync_unreachable", "resend-contact-sync: three Resend faults in a row; run stopped", "warning", { error: message });
          stoppedEarly = "resend_unreachable";
          break;
        }
        continue;
      }
      transientInARow = 0;
      const key = error instanceof ContactSyncError ? `${error.statusCode ?? "?"}/${error.resendName ?? "?"}` : "?/?";
      if (lastRejection && lastRejection.key === key) {
        // The same rejection twice in a row is our payload or setup (a contact
        // property not created in Resend, the plan's contact cap): put both
        // back for a later run instead of burning every contact as failed.
        if (!(await record(supabase, group, segmentId, "retry", message))) result.ledgerWriteFailed++;
        if (!(await record(supabase, lastRejection.group, segments[lastRejection.group.segment], "retry", message))) result.ledgerWriteFailed++;
        result.failed--;
        result.retry += 2;
        result.deferredToNextRun = selection.groups.length - i - 1;
        alarm(
          "resend_contact_sync_systematic_rejection",
          `resend-contact-sync: Resend rejected two contacts in a row with ${key}; run stopped — check the contact properties exist in Resend and the plan's contact limit`,
          "error",
          { error: message }
        );
        stoppedEarly = "systematic_rejection";
        break;
      }
      capture("resend", message);
      result.failed++;
      if (!(await record(supabase, group, segmentId, "failed", message))) result.ledgerWriteFailed++;
      lastRejection = { key, group };
      continue;
    }
    transientInARow = 0;
    lastRejection = null;
    result.synced++;
    if (!(await record(supabase, group, segmentId, "synced", null))) result.ledgerWriteFailed++;
  }

  if (result.deferredToNextRun > 0) {
    alarm("resend_contact_sync_deferred", `resend-contact-sync: ${result.deferredToNextRun} contact(s) deferred to the next run`, "warning");
  }
  const attempted = result.synced + result.retry + result.failed;
  const allFailed = (attempted > 0 && result.synced === 0) || (stoppedEarly !== null && result.synced === 0) || recipients.drift;
  return respond({ ok: !allFailed, stoppedEarly, guestDrift: recipients.drift, ...report, ...result }, allFailed ? 500 : 200);
}
