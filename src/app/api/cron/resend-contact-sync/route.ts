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
  type SegmentIds,
  type SyncedRow,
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
  ROW_CAP,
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
 *    no synced booking still confirmed / completed (the rest cancelled /
 *    refunded / payment_failed) → taken out of our three segments (still
 *    subscribed: they did not ask to stop). Each address is pushed once
 *    (resend_contact_syncs.unsubscribe_pushed_at / withdrawn_at). The sweep
 *    never reads the whole ledger: it starts from the small sets (opted-out
 *    addresses, disputed bookings, withdrawn bookings not yet handled — see
 *    readCleanupInputs). A clean-up Resend rejects for good is stamped
 *    cleanup_failed_at and alarmed once, then left alone.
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
/** Time kept back for ONE more job, worst case: four Resend calls (an upsert:
 *  update + segment add + two segment removals; a clean-up uses at most three)
 *  and a ledger write. A job starts only if it can finish before the deadline. */
const JOB_RESERVE_MS = CONTACT_CALL_TIMEOUT_MS * 4 + DB_TIMEOUT_MS;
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

const syncedRowSchema = z.object({
  booking_id: z.string(),
  email: z.string(),
  unsubscribe_pushed_at: z.string().nullable(),
  withdrawn_at: z.string().nullable(),
});
const SYNCED_COLS = "booking_id, email, unsubscribe_pushed_at, withdrawn_at";

function toSyncedRow(raw: unknown): SyncedRow {
  const p = syncedRowSchema.safeParse(raw);
  if (!p.success) throw new Error(`resend_contact_syncs row failed validation: ${p.error.message}`);
  return {
    bookingId: p.data.booking_id,
    email: p.data.email,
    unsubscribePushed: p.data.unsubscribe_pushed_at !== null,
    withdrawn: p.data.withdrawn_at !== null,
  };
}

/** Synced ledger rows whose `column` is in `values`, in IN_CHUNK chunks.
 *  `unpushedOnly`: only rows not yet pushed as unsubscribed and not parked by
 *  a permanent clean-up failure. Throws (fail closed). */
async function readSyncedRowsIn(
  supabase: Supabase,
  column: "email" | "booking_id",
  values: readonly string[],
  unpushedOnly: boolean
): Promise<SyncedRow[]> {
  const out: SyncedRow[] = [];
  for (const batch of chunks(values, IN_CHUNK)) {
    const raw = await readAllPages(`resend_contact_syncs by ${column}`, BOOKINGS_READ_CAP, (f, t) => {
      const q = supabase.from("resend_contact_syncs").select(SYNCED_COLS).eq("status", "synced").in(column, batch);
      return (unpushedOnly ? q.is("unsubscribe_pushed_at", null).is("cleanup_failed_at", null) : q)
        .order("booking_id")
        .range(f, t)
        .abortSignal(dbSignal());
    });
    for (const r of raw) out.push(toSyncedRow(r));
  }
  return out;
}

/**
 * Synced rows, not yet pushed nor parked, whose address opted out somewhere
 * (view resend_contact_sync_optout_pending). Why a view: the per-run cost is
 * one query whose result is only the addresses still to push — the opt-out
 * lists are joined in the database, never shipped to the cron, and rows drop
 * out once pushed. At most ROW_CAP a run (the rest next run). Throws (fail
 * closed for the clean-up).
 */
async function readOptoutPending(supabase: Supabase): Promise<{ rows: SyncedRow[]; more: boolean }> {
  const { data, error } = await supabase
    .from("resend_contact_sync_optout_pending")
    .select(SYNCED_COLS)
    .order("booking_id")
    .limit(ROW_CAP)
    .abortSignal(dbSignal());
  if (error) throw new Error(`resend_contact_sync_optout_pending read failed: ${error.message}`);
  const rows = (data ?? []).map(toSyncedRow);
  return { rows, more: rows.length >= ROW_CAP };
}

const withdrawnJoinSchema = z.object({ bookings: z.object({ status: z.string() }) });

/** Synced rows not yet withdrawn whose booking is NOW cancelled / refunded /
 *  payment_failed / disputed — one join in the database, so the read is only
 *  the bookings that changed since they were handled. At most ROW_CAP a run
 *  (the rest stay for the next run). Throws (fail closed). */
async function readWithdrawnPending(
  supabase: Supabase
): Promise<{ rows: SyncedRow[]; status: Map<string, string>; more: boolean }> {
  const { data, error } = await supabase
    .from("resend_contact_syncs")
    .select(`${SYNCED_COLS}, bookings!inner(status)`)
    .eq("status", "synced")
    .is("withdrawn_at", null)
    .is("cleanup_failed_at", null)
    .in("bookings.status", [...WITHDRAWN_STATUSES])
    .order("booking_id")
    .limit(ROW_CAP)
    .abortSignal(dbSignal());
  if (error) throw new Error(`resend_contact_syncs (withdrawn) read failed: ${error.message}`);
  const rows: SyncedRow[] = [];
  const status = new Map<string, string>();
  for (const raw of data ?? []) {
    const row = toSyncedRow(raw);
    const j = withdrawnJoinSchema.safeParse(raw);
    if (!j.success) throw new Error(`resend_contact_syncs bookings embed failed validation: ${j.error.message}`);
    rows.push(row);
    status.set(row.bookingId, j.data.bookings.status);
  }
  return { rows, status, more: (data ?? []).length >= ROW_CAP };
}

/** bookings.status by id. Throws (fail closed). */
async function readBookingStatuses(supabase: Supabase, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const batch of chunks(ids, IN_CHUNK)) {
    const { data, error } = await supabase.from("bookings").select("id, status").in("id", batch).abortSignal(dbSignal());
    if (error) throw new Error(`bookings (status) read failed: ${error.message}`);
    for (const r of z.array(z.object({ id: z.string(), status: z.string() })).parse(data ?? [])) out.set(r.id, r.status);
  }
  return out;
}

/**
 * The clean-up's inputs, read from the small sets only (never the whole
 * ledger, which only grows):
 * 1. synced rows not yet pushed whose address opted out of any of our emails:
 *    ONE read of the view resend_contact_sync_optout_pending (migration 053),
 *    which joins the five opt-out lists in the database;
 * 2. every disputed booking → its synced row not yet pushed;
 * 3. synced rows whose booking is now withdrawn (database join) → then ALL
 *    synced rows of those addresses and their bookings' CURRENT statuses, so
 *    "another valid booking" is decided from real statuses, at any age.
 */
async function readCleanupInputs(supabase: Supabase): Promise<{ plan: CleanupPlan; backlog: boolean }> {
  const optedOut = await readOptoutPending(supabase);
  // Every address the view returns opted out somewhere (that is its filter).
  const suppressed = new Set(optedOut.rows.map((r) => r.email));
  const disputedIds = await readAllDisputedBookingIds(supabase);
  const optedOutRows = optedOut.rows;
  const disputedRows = await readSyncedRowsIn(supabase, "booking_id", [...disputedIds], true);
  const withdrawn = await readWithdrawnPending(supabase);
  const emails = [...new Set(withdrawn.rows.map((r) => r.email))];
  const siblings = emails.length > 0 ? await readSyncedRowsIn(supabase, "email", emails, false) : [];
  const unknown = [...new Set(siblings.map((r) => r.bookingId).filter((id) => !withdrawn.status.has(id)))];
  const status = new Map([...withdrawn.status, ...(await readBookingStatuses(supabase, unknown))]);
  const plan = planCleanup([...optedOutRows, ...disputedRows, ...withdrawn.rows, ...siblings], status, disputedIds, suppressed);
  return { plan, backlog: withdrawn.more || optedOut.more };
}

/** Stamps a clean-up column on rows; a failure is captured and the address is
 *  simply handled again next run (both pushes are idempotent). */
async function stamp(
  supabase: Supabase,
  column: "unsubscribe_pushed_at" | "withdrawn_at",
  by: { email: string } | { bookingIds: string[] }
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const update = () => supabase.from("resend_contact_syncs").update({ [column]: nowIso, updated_at: nowIso });
  // Booking ids in IN_CHUNK batches: a run can withdraw up to ROW_CAP rows.
  const queries =
    "email" in by
      ? [update().eq("email", by.email).is(column, null)]
      : chunks(by.bookingIds, IN_CHUNK).map((ids) => update().in("booking_id", ids));
  let ok = true;
  for (const q of queries) {
    const { error } = await q.abortSignal(dbSignal());
    if (error) {
      capture("ledger_write", `${column} not recorded: ${error.message}`);
      ok = false;
    }
  }
  return ok;
}

/** Parks rows whose clean-up Resend rejected for good: cleanup_failed_at +
 *  cleanup_error. The sweeps skip them from then on (clear to retry). */
async function stampCleanupFailure(
  supabase: Supabase,
  by: { email: string } | { bookingIds: string[] },
  message: string
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const base = supabase
    .from("resend_contact_syncs")
    .update({ cleanup_failed_at: nowIso, cleanup_error: message, updated_at: nowIso });
  const q = "email" in by ? base.eq("email", by.email).eq("status", "synced").is("unsubscribe_pushed_at", null) : base.in("booking_id", by.bookingIds);
  const { error } = await q.abortSignal(dbSignal());
  if (error) {
    capture("ledger_write", `cleanup_failed_at not recorded: ${error.message}`);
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
  const counts = {
    unsubscribed: 0,
    removedFromSegments: 0,
    withdrawnOnly: 0,
    cleanupFailed: 0,
    cleanupRejected: 0,
    cleanupDeferred: 0,
    ledgerWriteFailed: 0,
  };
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
      const kind = classifySyncFailure(error);
      if (kind === "config") {
        capture("resend_cleanup", message);
        counts.cleanupDeferred = jobs.length - i;
        return { counts, stopped: "config" };
      }
      if (kind === "permanent") {
        // Resend refused THIS address for good (or it can't go in a Resend
        // URL): park its rows so it is not retried every hour, and alarm (once
        // — parked rows are never picked up again). Not a sign Resend is down,
        // so it does not count toward the three-in-a-row stop.
        counts.cleanupRejected++;
        const by = job.kind === "unsubscribe" ? { email: job.email } : { bookingIds: job.bookingIds };
        if (!(await stampCleanupFailure(supabase, by, message))) counts.ledgerWriteFailed++;
        alarm(
          "resend_contact_sync_cleanup_rejected",
          `resend-contact-sync: Resend permanently rejected a clean-up (${job.kind}); its rows are parked (cleanup_failed_at) — check cleanup_error, fix by hand in Resend, then clear cleanup_failed_at`,
          "error",
          { error: message, ...(job.kind === "remove" && { bookingIds: job.bookingIds }) }
        );
        continue;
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
  const outOfTime = () => Date.now() - nowMs + JOB_RESERVE_MS > RUN_DEADLINE_MS;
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
  let cleanupBacklog = false;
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
    alarm("resend_contact_sync_read_failed", "resend-contact-sync: a read failed; nothing was pushed to Resend this run", "error");
    return fail("state_read", errorMessage(e));
  }
  // Clean-up inputs (small sets only — see readCleanupInputs). A failure here
  // skips the CLEAN-UP only (fail closed: nothing half-read is pushed); the
  // sync's own reads above succeeded, so it still runs. The run returns 500.
  let cleanupReadFailed = false;
  try {
    ({ plan, backlog: cleanupBacklog } = await readCleanupInputs(supabase));
  } catch (e) {
    cleanupReadFailed = true;
    plan = { unsubscribe: [], removeFromSegments: [], withdrawOnly: [] };
    capture("cleanup_read", errorMessage(e));
    alarm("resend_contact_sync_cleanup_read_failed", "resend-contact-sync: a clean-up read failed; the clean-up was skipped this run (the sync still ran)", "error");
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
  if (selection.skipped.unsafeAddress > 0) {
    alarm(
      "resend_contact_sync_unsafe_address",
      `resend-contact-sync: ${selection.skipped.unsafeAddress} booking(s) have an address that can't go in a Resend URL (# ? / % or a space) and were not synced`,
      "warning"
    );
  }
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
      backlog: cleanupBacklog,
      readFailed: cleanupReadFailed,
    },
  };
  if (!live) {
    // Dry run: counts only, no address, no Resend call, no ledger write.
    const bad = recipients.drift || cleanupReadFailed;
    return respond({ ok: !bad, dryRun: true, ...report }, bad ? 500 : 200);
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
  const c = cleanup.counts;
  const cleanupAttempted = c.unsubscribed + c.removedFromSegments + c.cleanupFailed + c.cleanupRejected;
  if (c.cleanupDeferred > 0 && cleanupAttempted === 0) {
    alarm("resend_contact_sync_cleanup_all_deferred", `resend-contact-sync: all ${c.cleanupDeferred} clean-up job(s) were deferred — none ran (out of time before the first)`, "error");
  }
  if (result.deferredToNextRun > 0 && attempted === 0 && stoppedEarly === null) {
    alarm("resend_contact_sync_all_deferred", `resend-contact-sync: all ${result.deferredToNextRun} contact(s) were deferred — none was synced (out of time before the first)`, "error");
  }
  // Work was waiting and nothing at all ran: not a success.
  const allDeferred = (c.cleanupDeferred > 0 || result.deferredToNextRun > 0) && cleanupAttempted === 0 && attempted === 0;
  const allFailed =
    (attempted > 0 && result.synced === 0) ||
    (stoppedEarly !== null && result.synced === 0) ||
    recipients.drift ||
    cleanup.stopped !== null ||
    allDeferred ||
    cleanupReadFailed;
  return respond(
    { ok: !allFailed, stoppedEarly: stoppedEarly ?? cleanup.stopped, allDeferred, guestDrift: recipients.drift, ...report, ...cleanup.counts, ...result },
    allFailed ? 500 : 200
  );
}
