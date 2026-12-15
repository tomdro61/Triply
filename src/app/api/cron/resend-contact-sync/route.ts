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
  planCleanup,
  pushUnsubscribe,
  removeFromOurSegments,
  segmentIdsFromEnv,
  selectContactSyncs,
  SYNC_STATUSES,
  upsertContact,
  WITHDRAWN_STATUSES,
  type CleanupPlan,
  type ContactGroup,
  type OpenSyncRow,
  type SegmentIds,
  type SyncBookingRow,
  type SyncLedgerRow,
} from "@/lib/trip-emails/contact-sync";
import {
  BOOKINGS_READ_CAP,
  chunks,
  DB_TIMEOUT_MS,
  dbSignal,
  errorMessage,
  IN_CHUNK,
  normalizeEmail,
  readAllDisputedBookingIds,
  readAllPages,
  readAllSuppressed,
  readDisputedBookingIds,
  readSuppressed,
  redact,
  type Supabase,
} from "@/lib/trip-emails/shared";

/**
 * GET /api/cron/resend-contact-sync
 *
 * Hourly (vercel.json). Two jobs, in this order:
 *
 * 1. CLEAN-UP — what Resend must stop doing (src/lib/trip-emails/contact-sync.ts
 *    planCleanup). For every synced address: an opt-out in ANY of our lists
 *    (next-trip, review, recovery, newsletter, waitlist) or a Stripe dispute →
 *    `unsubscribed: true` in Resend, so a broadcast to our segments skips it;
 *    every synced booking cancelled / refunded / payment_failed → taken out of
 *    our three segments (still subscribed: they did not ask to stop). Each
 *    address is pushed once (resend_contact_syncs.unsubscribe_pushed_at /
 *    withdrawn_at).
 * 2. SYNC — each recently paid booking's guest is upserted as a Resend contact
 *    (first/last name; properties airport_code, last_checkin, last_checkout)
 *    in ONE of our segments: EWR → RESEND_SEGMENT_EWR, LAX →
 *    RESEND_SEGMENT_LAX, everything else → RESEND_SEGMENT_GENERAL.
 *
 * Every read happens before any Resend call, and any read failure (bookings,
 * opt-outs, disputes, the ledger) fails the run with nothing pushed (500 +
 * Sentry).
 *
 * WHY A CRON, not a call in the booking flow: it can never block, slow or fail
 * a booking (a Resend outage just leaves rows for the next run), it is
 * retryable from a ledger, and it reads the same booked-guest snapshot and
 * opt-out lists as our other crons in one place.
 *
 * LEDGER: resend_contact_syncs (migration 053), one row per booking: synced |
 * retry (transient, up to MAX_ATTEMPTS) | failed (Resend rejected it). A run
 * stopped by OUR fault (two identical rejections, a 401/403) does not use up
 * an attempt.
 *
 * MODE: only a LIVE deployment writes to Resend, and only live bookings. A
 * test-key run (staging) is a dry run: it reports what it would do and writes
 * nothing — staging shares the Resend account.
 *
 * Gated by RESEND_CONTACT_SYNC_ENABLED=true (merges dark). Needs the three
 * RESEND_SEGMENT_* ids; 503 without any. Auth: Bearer CRON_SECRET.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_GROUPS_PER_RUN = 40;
/** Addresses cleaned up per run (unsubscribe pushes + segment removals). */
const MAX_CLEANUPS_PER_RUN = 20;
const RUN_DEADLINE_MS = 52_000;
/** Worst case for one contact: five Resend calls + ledger writes. */
const GROUP_RESERVE_MS = CONTACT_CALL_TIMEOUT_MS * 5 + DB_TIMEOUT_MS * 2;
/** A cancelled / refunded booking is looked for this far back (by updated_at). */
const WITHDRAW_LOOKBACK_DAYS = 180;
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

const openRowSchema = z.object({
  booking_id: z.string(),
  email: z.string(),
  unsubscribe_pushed_at: z.string().nullable(),
  withdrawn_at: z.string().nullable(),
});

/** Synced rows the clean-up has not finished with. Paged; throws (fail closed). */
async function readOpenRows(supabase: Supabase): Promise<OpenSyncRow[]> {
  const raw = await readAllPages("resend_contact_syncs (open)", BOOKINGS_READ_CAP, (f, t) =>
    supabase
      .from("resend_contact_syncs")
      .select("booking_id, email, unsubscribe_pushed_at, withdrawn_at")
      .eq("status", "synced")
      .or("unsubscribe_pushed_at.is.null,withdrawn_at.is.null")
      .order("booking_id")
      .range(f, t)
      .abortSignal(dbSignal())
  );
  return raw.map((r) => {
    const p = openRowSchema.safeParse(r);
    if (!p.success) throw new Error(`resend_contact_syncs row failed validation: ${p.error.message}`);
    return {
      bookingId: p.data.booking_id,
      email: p.data.email,
      unsubscribePushed: p.data.unsubscribe_pushed_at !== null,
      withdrawn: p.data.withdrawn_at !== null,
    };
  });
}

/** Bookings that turned cancelled / refunded / payment_failed / disputed in the
 *  lookback, by id → status. Paged; throws (fail closed). */
async function readWithdrawnBookings(supabase: Supabase, nowMs: number): Promise<Map<string, string>> {
  const since = new Date(nowMs - WITHDRAW_LOOKBACK_DAYS * 86_400_000).toISOString();
  const raw = await readAllPages("withdrawn bookings", BOOKINGS_READ_CAP, (f, t) =>
    supabase
      .from("bookings")
      .select("id, status")
      .in("status", [...WITHDRAWN_STATUSES])
      .gte("updated_at", since)
      .order("id")
      .range(f, t)
      .abortSignal(dbSignal())
  );
  const out = new Map<string, string>();
  for (const r of z.array(z.object({ id: z.string(), status: z.string() })).parse(raw)) out.set(r.id, r.status);
  return out;
}

/** Stamps a clean-up column on rows; a failure is captured and the address is
 *  simply handled again next run (both pushes are idempotent). */
async function stamp(
  supabase: Supabase,
  column: "unsubscribe_pushed_at" | "withdrawn_at",
  by: { email: string } | { bookingIds: string[] }
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const base = supabase.from("resend_contact_syncs").update({ [column]: nowIso, updated_at: nowIso });
  const q = "email" in by ? base.eq("email", by.email).is(column, null) : base.in("booking_id", by.bookingIds);
  const { error } = await q.abortSignal(dbSignal());
  if (error) {
    capture("ledger_write", `${column} not recorded: ${error.message}`);
    return false;
  }
  return true;
}

/** One ledger row per booking in the group. Returns false when it was not recorded. */
async function record(
  supabase: Supabase,
  group: ContactGroup,
  segmentId: string,
  status: "synced" | "retry" | "failed",
  lastError: string | null,
  countAttempt: boolean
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
          attempts: group.attempts + (countAttempt ? 1 : 0),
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

type StopReason = "config" | "resend_unreachable" | "systematic_rejection";

/** Runs the clean-up plan against Resend. Returns counts and whether a config
 *  fault (401/403) must stop the run. */
async function runCleanup(
  supabase: Supabase,
  plan: CleanupPlan,
  segments: SegmentIds,
  outOfTime: () => boolean
): Promise<{ counts: Record<string, number>; stopped: StopReason | null }> {
  const counts = { unsubscribed: 0, removedFromSegments: 0, withdrawnOnly: 0, cleanupFailed: 0, cleanupDeferred: 0, ledgerWriteFailed: 0 };
  if (plan.withdrawOnly.length > 0) {
    if (await stamp(supabase, "withdrawn_at", { bookingIds: plan.withdrawOnly })) counts.withdrawnOnly = plan.withdrawOnly.length;
    else counts.ledgerWriteFailed++;
  }
  const jobs: Array<{ kind: "unsubscribe"; email: string } | { kind: "remove"; email: string; bookingIds: string[] }> = [
    ...plan.unsubscribe.map((u) => ({ kind: "unsubscribe" as const, email: u.email })),
    ...plan.removeFromSegments.map((r) => ({ kind: "remove" as const, email: r.email, bookingIds: r.bookingIds })),
  ];
  let failuresInARow = 0;
  for (const [i, job] of jobs.entries()) {
    if (i >= MAX_CLEANUPS_PER_RUN || outOfTime()) {
      counts.cleanupDeferred = jobs.length - i;
      break;
    }
    try {
      if (job.kind === "unsubscribe") await pushUnsubscribe(job.email);
      else await removeFromOurSegments(job.email, segments);
    } catch (error) {
      const message = redact(errorMessage(error)).slice(0, 500);
      if (classifySyncFailure(error) === "config") {
        capture("resend_cleanup", message);
        counts.cleanupDeferred = jobs.length - i;
        return { counts, stopped: "config" };
      }
      counts.cleanupFailed++;
      capture("resend_cleanup", message);
      if (++failuresInARow >= 3) {
        counts.cleanupDeferred = jobs.length - i - 1;
        alarm("resend_contact_sync_cleanup_stopped", "resend-contact-sync: three clean-up calls in a row failed; clean-up stopped for this run", "error", { error: message });
        return { counts, stopped: "resend_unreachable" };
      }
      continue;
    }
    failuresInARow = 0;
    if (job.kind === "unsubscribe") {
      counts.unsubscribed++;
      if (!(await stamp(supabase, "unsubscribe_pushed_at", { email: job.email }))) counts.ledgerWriteFailed++;
    } else {
      counts.removedFromSegments++;
      if (!(await stamp(supabase, "withdrawn_at", { bookingIds: job.bookingIds }))) counts.ledgerWriteFailed++;
    }
  }
  if (counts.cleanupFailed > 0 || counts.ledgerWriteFailed > 0) {
    alarm(
      "resend_contact_sync_cleanup_failures",
      `resend-contact-sync: ${counts.cleanupFailed} clean-up call(s) and ${counts.ledgerWriteFailed} ledger write(s) failed; retried next run`,
      "warning"
    );
  }
  return { counts, stopped: null };
}

async function run(segments: SegmentIds, live: boolean) {
  const nowMs = Date.now();
  const supabase = await createAdminClient();
  const outOfTime = () => Date.now() - nowMs + GROUP_RESERVE_MS > RUN_DEADLINE_MS;
  const since = new Date(nowMs - LOOKBACK_HOURS * 3_600_000).toISOString();

  // ---- Every read first; any failure → 500, nothing pushed ----
  let rawRows: unknown[];
  try {
    rawRows = await readAllPages("bookings", BOOKINGS_READ_CAP, (f, t) =>
      supabase
        .from("bookings")
        .select(BOOKING_COLS)
        .in("status", [...SYNC_STATUSES])
        .gte("created_at", since)
        // Live bookings only, on every run (a dry run reports the same set).
        .or("livemode.is.null,livemode.eq.true")
        .order("created_at", { ascending: true })
        .order("id")
        .range(f, t)
        .abortSignal(dbSignal())
    );
  } catch (e) {
    return fail("bookings_read", errorMessage(e));
  }
  const { rows, invalid } = parseBookingRows(rawRows);
  if (invalid > 0) capture("bookings_parse", `${invalid} bookings row(s) failed validation and were skipped`);

  let recipients: Awaited<ReturnType<typeof attachRecipients>>;
  let ledger: SyncLedgerRow[];
  let suppressed: Set<string>;
  let disputed: Set<string>;
  let plan: CleanupPlan;
  try {
    recipients = await attachRecipients(supabase, rows);
    const ids = rows.map((r) => r.id);
    const emails = [
      ...new Set(recipients.rows.map(({ recipient }) => normalizeEmail(recipient?.email)).filter((v): v is string => !!v)),
    ];
    ledger = await readLedger(supabase, ids);
    suppressed = await readSuppressed(supabase, emails);
    disputed = await readDisputedBookingIds(supabase, ids);
    // Clean-up inputs.
    const open = await readOpenRows(supabase);
    plan =
      open.length === 0
        ? { unsubscribe: [], removeFromSegments: [], withdrawOnly: [] }
        : planCleanup(open, await readWithdrawnBookings(supabase, nowMs), await readAllDisputedBookingIds(supabase), await readAllSuppressed(supabase));
  } catch (e) {
    alarm("resend_contact_sync_read_failed", "resend-contact-sync: a read failed; nothing was pushed to Resend this run", "error");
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
  if (selection.skipped.outOfAttempts > 0) {
    alarm(
      "resend_contact_sync_out_of_attempts",
      `resend-contact-sync: ${selection.skipped.outOfAttempts} booking(s) used every sync attempt and are no longer tried — check last_error in resend_contact_syncs and reset attempts to retry`,
      "error"
    );
  }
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
    cleanupPlanned: {
      unsubscribe: plan.unsubscribe.length,
      removeFromSegments: plan.removeFromSegments.length,
      withdrawOnly: plan.withdrawOnly.length,
    },
  };
  if (!live) {
    // Dry run: counts only, no address, no Resend call, no ledger write.
    return respond({ ok: !recipients.drift, dryRun: true, ...report }, recipients.drift ? 500 : 200);
  }

  // ---- 1. Clean-up (opt-outs first: they matter most) ----
  const cleanup = await runCleanup(supabase, plan, segments, outOfTime);
  if (cleanup.stopped === "config") {
    return respond({ ok: false, stoppedEarly: "config", ...report, ...cleanup.counts, synced: 0 }, 500);
  }

  // ---- 2. Sync ----
  const result = { synced: 0, retry: 0, failed: 0, ledgerWriteFailed: 0, deferredToNextRun: 0 };
  let stoppedEarly: StopReason | null = null;
  let transientInARow = 0;
  let lastRejection: { key: string; group: ContactGroup } | null = null;
  for (const [i, group] of selection.groups.entries()) {
    if (i >= MAX_GROUPS_PER_RUN || outOfTime()) {
      result.deferredToNextRun = selection.groups.length - i;
      break;
    }
    const segmentId = segments[group.segment];
    try {
      await upsertContact(group, segments);
    } catch (error) {
      const message = redact(errorMessage(error)).slice(0, 500);
      const kind = classifySyncFailure(error);
      if (kind === "config") {
        capture("resend", message);
        // Our key or domain, not this contact: untouched, no attempt used.
        result.deferredToNextRun = selection.groups.length - i;
        stoppedEarly = "config";
        break;
      }
      if (kind === "retry") {
        result.retry++;
        if (!(await record(supabase, group, segmentId, "retry", message, true))) result.ledgerWriteFailed++;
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
        // back for a later run WITHOUT using an attempt, instead of burning
        // every contact as failed. The alarm repeats each run until fixed.
        if (!(await record(supabase, group, segmentId, "retry", message, false))) result.ledgerWriteFailed++;
        const prev = lastRejection.group;
        if (!(await record(supabase, prev, segments[prev.segment], "retry", message, false))) result.ledgerWriteFailed++;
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
      if (!(await record(supabase, group, segmentId, "failed", message, true))) result.ledgerWriteFailed++;
      lastRejection = { key, group };
      continue;
    }
    transientInARow = 0;
    lastRejection = null;
    result.synced++;
    if (!(await record(supabase, group, segmentId, "synced", null, true))) result.ledgerWriteFailed++;
  }

  if (result.deferredToNextRun > 0) {
    alarm("resend_contact_sync_deferred", `resend-contact-sync: ${result.deferredToNextRun} contact(s) deferred to the next run`, "warning");
  }
  const attempted = result.synced + result.retry + result.failed;
  const allFailed =
    (attempted > 0 && result.synced === 0) || (stoppedEarly !== null && result.synced === 0) || recipients.drift || cleanup.stopped !== null;
  return respond(
    { ok: !allFailed, stoppedEarly: stoppedEarly ?? cleanup.stopped, guestDrift: recipients.drift, ...report, ...cleanup.counts, ...result },
    allFailed ? 500 : 200
  );
}
