import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { captureAPIError } from "@/lib/sentry";
import { resend, FROM_EMAIL } from "@/lib/resend/client";
import { classifySendFailure, RESEND_SEND_TIMEOUT_MS, ReviewSendError } from "@/lib/reviews/email";
import { DB_TIMEOUT_MS, dbSignal, errorMessage, redact, type Supabase } from "./shared";
import { RESEND_GAP_MS, resendPacer } from "./contact-sync";
import { budgetStillOpen, isQuotaError, remainingDailyBudget } from "./budget";

/**
 * The claim → send → mark loop for the trip_emails ledger (migration 053),
 * the post-trip review cron's loop (src/app/api/cron/post-trip-review) for
 * two more emails: claimed → sent | failed | retry | unconfirmed.
 *
 * A row is INSERTed `claimed` BEFORE the send and `send_started_at` stamped
 * right before the Resend call; the send carries a Resend Idempotency-Key on
 * kind + booking with a byte-stable payload. 429 → `retry`; a rejection →
 * `failed`; an unknown outcome (timeout, 5xx, idempotency conflict) →
 * `unconfirmed`, alarmed, never retried. Old `claimed` rows that never reached
 * Resend are removed; ones that did are alarmed. A `retry` row is re-claimed
 * at most until it has used MAX_SEND_ATTEMPTS claims, then set `failed`, so a
 * row that keeps being rejected cannot stop every hourly run. An optional
 * `precheck` (the next-trip email asks Resend whether the address unsubscribed
 * there) runs before the claim: "skip" sends nothing, "unknown" sends nothing
 * and two in a row stop the run. Two identical rejections in
 * a row, two unknown outcomes in a row, Resend's daily or monthly quota, three
 * rate limits in a row, a 401/403, a build fault or two claim errors in a row
 * all stop the run. Before any send the shared daily budget is read
 * (src/lib/trip-emails/budget.ts): the run sends at most what is left of it,
 * leaving the rest of Resend's daily quota to booking confirmations and the
 * senders it does not count (see budget.ts); an unreadable budget sends
 * nothing. Every failure mode errs toward NOT
 * emailing.
 */

export type TripEmailKind = "pre_trip" | "next_trip";
export type LedgerStatus = "claimed" | "retry" | "sent" | "failed" | "unconfirmed";

export interface TripLedgerRow {
  bookingId: string;
  kind: TripEmailKind;
  status: LedgerStatus;
  email: string;
  createdAt: string;
  sentAt: string | null;
}

export interface TripCandidateBase {
  bookingId: string;
  /** Lowercased + trimmed. */
  email: string;
}

export interface BuiltTripEmail {
  subject: string;
  html: string;
  text: string;
  /** List-Unsubscribe headers on commercial mail; none on the transactional reminder. */
  headers?: Record<string, string>;
}

export const RUN_DEADLINE_MS = 52_000;
/** Worst case for one candidate: claim (+ re-claim) + send-start stamp + the
 *  pacing gap + Resend + mark. */
const CANDIDATE_RESERVE_MS = DB_TIMEOUT_MS * 4 + RESEND_GAP_MS + RESEND_SEND_TIMEOUT_MS;
/** The budget re-check before every send after the first (one parallel round of counts). */
const RECHECK_RESERVE_MS = DB_TIMEOUT_MS;
/** Claims per row (the INSERT plus re-claims of a `retry` row); then `failed`. */
export const MAX_SEND_ATTEMPTS = 3;
/** A `claimed` row older than this will never be finished by its run. */
const STALE_CLAIM_MS = 15 * 60_000;

export const TRIP_REPLY_TO = "support@triplypro.com";

const ledgerRowSchema = z.object({
  booking_id: z.string(),
  kind: z.enum(["pre_trip", "next_trip"]),
  status: z.enum(["claimed", "retry", "sent", "failed", "unconfirmed"]),
  email: z.string(),
  created_at: z.string(),
  sent_at: z.string().nullable(),
});

export const LEDGER_COLS = "booking_id, kind, status, email, created_at, sent_at";

export function toLedgerRow(raw: unknown): TripLedgerRow {
  const p = ledgerRowSchema.safeParse(raw);
  if (!p.success) throw new Error(`trip_emails row failed validation: ${p.error.message}`);
  return {
    bookingId: p.data.booking_id,
    kind: p.data.kind,
    status: p.data.status,
    email: p.data.email,
    createdAt: p.data.created_at,
    sentAt: p.data.sent_at,
  };
}

export const tripIdempotencyKey = (kind: TripEmailKind, bookingId: string) =>
  `${kind === "pre_trip" ? "pre-trip" : "next-trip"}/${bookingId}`;

/** One Resend send, bounded; throws ReviewSendError (classifySendFailure reads it). */
export async function sendTripEmail(kind: TripEmailKind, c: TripCandidateBase, built: BuiltTripEmail): Promise<void> {
  // Paced with every other trip-email Resend call (2 requests a second).
  await resendPacer.wait();
  const send = resend.emails.send(
    {
      from: FROM_EMAIL,
      to: [c.email],
      replyTo: TRIP_REPLY_TO,
      subject: built.subject,
      html: built.html,
      text: built.text,
      ...(built.headers && { headers: built.headers }),
    },
    { idempotencyKey: tripIdempotencyKey(kind, c.bookingId) }
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ReviewSendError(`Resend did not answer within ${RESEND_SEND_TIMEOUT_MS} ms for ${kind} ${c.bookingId}`, undefined)
        ),
      RESEND_SEND_TIMEOUT_MS
    );
  });
  let error: { message: string; statusCode?: unknown; name?: unknown } | null;
  try {
    ({ error } = await Promise.race([send, timeout]));
  } finally {
    clearTimeout(timer);
  }
  if (error) {
    throw new ReviewSendError(
      `Resend error for ${kind} ${c.bookingId}: ${error.message}`,
      typeof error.statusCode === "number" ? error.statusCode : undefined,
      typeof error.name === "string" ? error.name : undefined
    );
  }
}

export interface RunContext {
  /** "pre-trip-reminder" / "next-trip": Sentry fingerprints and messages. */
  label: string;
  endpoint: string;
}

export function alarm(fingerprint: string, message: string, level: "info" | "warning" | "error", extras?: Record<string, unknown>) {
  Sentry.withScope((scope) => {
    scope.setFingerprint([fingerprint]);
    // Row and booking ids only — never an address.
    if (extras) scope.setExtras(extras);
    Sentry.captureMessage(message, level);
  });
}

function fp(ctx: RunContext, name: string) {
  return `${ctx.label.replace(/-/g, "_")}_${name}`;
}

function captureStage(ctx: RunContext, message: string, stage: string, code?: string) {
  captureAPIError(new Error(`${ctx.label}: ${redact(message)}`), {
    endpoint: ctx.endpoint,
    method: "GET",
    stage,
    ...(code && { code }),
  });
}

/** Old `claimed` rows of this kind AND this deployment's mode (staging and
 *  production share the table: neither sweeps nor alarms on the other's
 *  rows): never-reached-Resend ones are removed (the booking is judged afresh
 *  next run); reached-Resend ones are alarmed. */
export async function sweepStaleClaims(
  supabase: Supabase,
  kind: TripEmailKind,
  live: boolean,
  nowMs: number,
  ctx: RunContext
): Promise<{ released: number; alarmed: number }> {
  const { data, error } = await supabase
    .from("trip_emails")
    .select("id, booking_id, send_started_at")
    .eq("kind", kind)
    .eq("livemode", live)
    .eq("status", "claimed")
    .lt("claimed_at", new Date(nowMs - STALE_CLAIM_MS).toISOString())
    .abortSignal(dbSignal());
  if (error) {
    captureStage(ctx, `stale-claim scan failed: ${error.message}`, "stale_claims");
    return { released: -1, alarmed: -1 };
  }
  const rows = z
    .array(z.object({ id: z.string(), booking_id: z.string(), send_started_at: z.string().nullable() }))
    .safeParse(data ?? []);
  if (!rows.success) {
    captureStage(ctx, `stale-claim rows failed validation: ${rows.error.message}`, "stale_claims");
    return { released: -1, alarmed: -1 };
  }
  const unsent = rows.data.filter((r) => !r.send_started_at).map((r) => r.id);
  let released = 0;
  if (unsent.length > 0) {
    const del = await supabase
      .from("trip_emails")
      .delete()
      .in("id", unsent)
      .eq("livemode", live)
      .eq("status", "claimed")
      .is("send_started_at", null)
      .select("id")
      .abortSignal(dbSignal());
    if (del.error) captureStage(ctx, `stale unsent claims not released: ${del.error.message}`, "stale_claims");
    else released = Array.isArray(del.data) ? del.data.length : 0;
  }
  const stuck = rows.data.filter((r) => r.send_started_at);
  if (stuck.length > 0) {
    alarm(
      fp(ctx, "stale_claims"),
      `${ctx.label}: ${stuck.length} claimed row(s) reached the send step and were never marked — the outcome is unknown. Check Resend by booking id, then set each row to sent, failed or unconfirmed by hand.`,
      "error",
      { rows: stuck.map((r) => ({ id: r.id, bookingId: r.booking_id })) }
    );
  }
  return { released, alarmed: stuck.length };
}

const existingRowSchema = z.array(
  z.object({ id: z.string(), status: z.string(), attempts: z.number().int(), livemode: z.boolean() })
);

/** INSERT a `claimed` row, or on 23505 re-claim a `retry` row of this mode that
 *  has claims left (one that has used MAX_SEND_ATTEMPTS is set `failed`:
 *  "gave_up"). The re-claim is conditional on the status, mode AND attempts
 *  read, so two overlapping runs cannot both claim it. */
async function claimRow(
  supabase: Supabase,
  kind: TripEmailKind,
  c: TripCandidateBase,
  live: boolean,
  ctx: RunContext
): Promise<{ id: string } | "taken" | "gave_up" | "error"> {
  const nowIso = new Date().toISOString();
  const ins = await supabase
    .from("trip_emails")
    .insert({
      booking_id: c.bookingId,
      kind,
      email: c.email,
      livemode: live,
      status: "claimed",
      attempts: 1,
      claimed_at: nowIso,
      send_started_at: null,
      sent_at: null,
      last_error: null,
    })
    .select("id")
    .abortSignal(dbSignal());
  if (!ins.error) {
    const p = z.array(z.object({ id: z.string() })).length(1).safeParse(ins.data);
    if (p.success) return { id: p.data[0].id };
    captureStage(ctx, "claim INSERT returned no id", "claim");
    return "error";
  }
  if (ins.error.code !== "23505") {
    captureStage(ctx, `claim failed: ${ins.error.message}`, "claim", ins.error.code);
    return "error";
  }
  const cur = await supabase
    .from("trip_emails")
    .select("id, status, attempts, livemode")
    .eq("booking_id", c.bookingId)
    .eq("kind", kind)
    .abortSignal(dbSignal());
  if (cur.error) {
    captureStage(ctx, `re-claim read failed: ${cur.error.message}`, "reclaim", cur.error.code);
    return "error";
  }
  const rows = existingRowSchema.safeParse(cur.data ?? []);
  if (!rows.success) {
    captureStage(ctx, `re-claim row failed validation: ${rows.error.message}`, "reclaim");
    return "error";
  }
  const row = rows.data[0];
  if (!row || row.status !== "retry" || row.livemode !== live) return "taken";
  if (row.attempts >= MAX_SEND_ATTEMPTS) {
    const gaveUp = await supabase
      .from("trip_emails")
      .update({ status: "failed" })
      .eq("id", row.id)
      .eq("status", "retry")
      .eq("attempts", row.attempts)
      .select("id")
      .abortSignal(dbSignal());
    if (gaveUp.error) {
      captureStage(ctx, `give-up write failed for ${row.id}: ${gaveUp.error.message}`, "give_up", gaveUp.error.code);
      return "error";
    }
    return Array.isArray(gaveUp.data) && gaveUp.data.length === 1 ? "gave_up" : "taken";
  }
  // send_started_at / last_error are KEPT: evidence an earlier attempt reached
  // Resend. The address is refreshed to this run's recipient.
  const re = await supabase
    .from("trip_emails")
    .update({ status: "claimed", claimed_at: nowIso, email: c.email, attempts: row.attempts + 1 })
    .eq("id", row.id)
    .eq("status", "retry")
    .eq("livemode", live)
    .eq("attempts", row.attempts)
    .select("id")
    .abortSignal(dbSignal());
  if (re.error) {
    captureStage(ctx, `re-claim failed: ${re.error.message}`, "reclaim", re.error.code);
    return "error";
  }
  const p = z.array(z.object({ id: z.string() })).safeParse(re.data ?? []);
  return p.success && p.data.length === 1 ? { id: p.data[0].id } : "taken";
}

async function markRow(
  supabase: Supabase,
  rowId: string,
  patch: { status: "sent" | "failed" | "retry" | "unconfirmed"; sent_at?: string; last_error?: string | null },
  result: { markFailed: number },
  ctx: RunContext
) {
  const { data, error } = await supabase.from("trip_emails").update(patch).eq("id", rowId).select("id").abortSignal(dbSignal());
  if (error || !Array.isArray(data) || data.length === 0) {
    result.markFailed++;
    captureStage(
      ctx,
      `status '${patch.status}' not recorded for ${rowId} (send error: ${patch.last_error ?? "none"}): ${error?.message ?? "matched no rows"}`,
      `mark_${patch.status}`
    );
  }
}

export interface SendAllResult {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

export interface SendAllOptions<C extends TripCandidateBase> {
  supabase: Supabase;
  kind: TripEmailKind;
  live: boolean;
  candidates: readonly C[];
  maxSends: number;
  startedMs: number;
  build: (c: C) => BuiltTripEmail;
  /** Runs before the claim. "skip": this address must not get it (nothing is
   *  written; counted). "unknown": its state could not be read — nothing is
   *  sent, and two in a row stop the run. */
  precheck?: (c: C) => Promise<"ok" | "skip" | "unknown">;
  /** Injectable for tests; defaults to sendTripEmail. */
  send?: (kind: TripEmailKind, c: C, built: BuiltTripEmail) => Promise<void>;
  ctx: RunContext;
  /** Merged into the response as-is (counts and skips only). */
  report: Record<string, unknown>;
  /** The guest snapshot shape drifted: the run is a failure whatever it sent. */
  guestDrift: boolean;
}

export async function sendAll<C extends TripCandidateBase>(o: SendAllOptions<C>): Promise<SendAllResult> {
  const { supabase, kind, live, candidates, ctx } = o;
  const send = o.send ?? sendTripEmail;
  const elapsed = () => Date.now() - o.startedMs;
  const result = {
    live,
    sent: 0,
    unconfirmed: 0,
    alreadyClaimed: 0,
    claimFailed: 0,
    sendFailed: 0,
    markFailed: 0,
    gaveUp: 0,
    precheckSkipped: 0,
    precheckUnknown: 0,
    deferredToNextRun: 0,
    budgetLeft: 0,
    budgetUsed: 0,
  };
  let attempted = 0;
  let lastRejection: { key: string; rowId: string; bookingId: string } | null = null;
  let uncertainInARow = 0;
  let rateLimitedInARow = 0;
  let claimErrorsInARow = 0;
  let precheckUnknownInARow = 0;
  let stoppedEarly:
    | "build"
    | "resend_unreachable"
    | "config"
    | "systematic_rejection"
    | "quota"
    | "claim"
    | "precheck"
    | "budget_read"
    | null = null;

  // The shared daily budget: what is left caps this run (fail closed).
  let maxSends = o.maxSends;
  if (candidates.length > 0) {
    try {
      const b = await remainingDailyBudget(supabase, o.startedMs);
      result.budgetLeft = b.remaining;
      result.budgetUsed = b.used;
      maxSends = Math.min(maxSends, b.remaining);
      if (b.remaining === 0) {
        alarm(
          fp(ctx, "budget_spent"),
          `${ctx.label}: the daily budget for automated emails is spent (${b.used} of ${b.budget} in 24 h); ${candidates.length} email(s) wait for a later run`,
          "warning"
        );
      }
    } catch (error) {
      captureStage(ctx, `daily budget read failed: ${errorMessage(error)}`, "budget");
      result.deferredToNextRun = candidates.length;
      return {
        ok: false,
        status: 500,
        body: { ok: false, stoppedEarly: "budget_read", guestDrift: o.guestDrift, ...o.report, ...result },
      };
    }
  }

  let budgetClosedMidRun = false;
  for (const [i, c] of candidates.entries()) {
    // Tested FIRST: a run past its deadline stops here and makes no more reads.
    if (attempted >= maxSends || elapsed() + CANDIDATE_RESERVE_MS + (attempted > 0 ? RECHECK_RESERVE_MS : 0) > RUN_DEADLINE_MS) {
      result.deferredToNextRun = candidates.length - i;
      break;
    }
    // Another cron may have spent the budget since the start (budget.ts).
    // One parallel round of counts, bounded by DB_TIMEOUT_MS (RECHECK_RESERVE_MS).
    if (attempted > 0) {
      let open: boolean;
      try {
        open = await budgetStillOpen(supabase);
      } catch (error) {
        captureStage(ctx, `daily budget re-check failed: ${errorMessage(error)}`, "budget");
        stoppedEarly = "budget_read";
        open = false;
      }
      if (!open) {
        if (stoppedEarly !== "budget_read") budgetClosedMidRun = true;
        result.deferredToNextRun = candidates.length - i;
        break;
      }
    }
    // Build BEFORE claiming: a fault here is ours and would fail every row.
    let built: BuiltTripEmail;
    try {
      built = o.build(c);
    } catch (error) {
      captureStage(ctx, `email build failed: ${errorMessage(error)}`, "build");
      result.sendFailed++;
      result.deferredToNextRun += candidates.length - i;
      stoppedEarly = "build";
      break;
    }

    if (o.precheck) {
      let verdict: "ok" | "skip" | "unknown";
      try {
        verdict = await o.precheck(c);
      } catch (error) {
        captureStage(ctx, `precheck failed: ${errorMessage(error)}`, "precheck");
        verdict = "unknown";
      }
      if (verdict === "skip") {
        result.precheckSkipped++;
        precheckUnknownInARow = 0;
        continue;
      }
      if (verdict === "unknown") {
        result.precheckUnknown++;
        if (++precheckUnknownInARow >= 2) {
          result.deferredToNextRun += candidates.length - i - 1;
          alarm(fp(ctx, "precheck"), `${ctx.label}: two pre-send checks in a row could not be read; run stopped`, "error");
          stoppedEarly = "precheck";
          break;
        }
        continue;
      }
      precheckUnknownInARow = 0;
      // The precheck can take a while (a Resend timeout, a 429 back-off):
      // check the deadline again before claiming, so a claim is never left
      // half-sent when the function is cut off.
      if (elapsed() + CANDIDATE_RESERVE_MS > RUN_DEADLINE_MS) {
        result.deferredToNextRun += candidates.length - i;
        break;
      }
    }

    const claim = await claimRow(supabase, kind, c, live, ctx);
    if (claim === "taken") {
      result.alreadyClaimed++;
      continue;
    }
    if (claim === "gave_up") {
      result.gaveUp++;
      alarm(
        fp(ctx, "gave_up"),
        `${ctx.label}: booking ${c.bookingId} was not sent after ${MAX_SEND_ATTEMPTS} attempts; set to failed`,
        "error",
        { bookingId: c.bookingId }
      );
      continue;
    }
    if (claim === "error") {
      result.claimFailed++;
      if (++claimErrorsInARow >= 2) {
        result.deferredToNextRun += candidates.length - i - 1;
        alarm(fp(ctx, "claim_errors"), `${ctx.label}: two claims in a row failed; run stopped (is migration 053 applied?)`, "error");
        stoppedEarly = "claim";
        break;
      }
      continue;
    }
    claimErrorsInARow = 0;
    const rowId = claim.id;
    attempted++;

    const started = await supabase
      .from("trip_emails")
      .update({ send_started_at: new Date().toISOString() })
      .eq("id", rowId)
      .select("id")
      .abortSignal(dbSignal());
    if (started.error || !Array.isArray(started.data) || started.data.length === 0) {
      result.claimFailed++;
      captureStage(ctx, `send_started_at not recorded for ${rowId}: ${started.error?.message ?? "matched no rows"}`, "send_start");
      await markRow(supabase, rowId, { status: "retry", last_error: "send_started_at write failed" }, result, ctx);
      continue;
    }

    try {
      await send(kind, c, built);
    } catch (error) {
      const message = redact(errorMessage(error)).slice(0, 500);
      const failure = classifySendFailure(error);
      if (failure === "uncertain") {
        result.unconfirmed++;
        uncertainInARow++;
        alarm(
          fp(ctx, "unconfirmed"),
          `${ctx.label}: send for booking ${c.bookingId} has an unknown outcome (the email may be out); marked unconfirmed — it will not be retried`,
          "warning",
          { rowId, bookingId: c.bookingId, error: message }
        );
        await markRow(supabase, rowId, { status: "unconfirmed", last_error: message }, result, ctx);
        lastRejection = null;
        rateLimitedInARow = 0;
        if (uncertainInARow >= 2) {
          result.deferredToNextRun += candidates.length - i - 1;
          alarm(fp(ctx, "resend_unreachable"), `${ctx.label}: two sends in a row had an unknown outcome; run stopped`, "error", { lastError: message });
          stoppedEarly = "resend_unreachable";
          break;
        }
        continue;
      }
      uncertainInARow = 0;
      captureStage(ctx, `send failed: ${message}`, "send");
      result.sendFailed++;
      if (failure === "config") {
        await markRow(supabase, rowId, { status: "retry", last_error: message }, result, ctx);
        result.deferredToNextRun += candidates.length - i - 1;
        stoppedEarly = "config";
        break;
      }
      if (failure === "retry") {
        await markRow(supabase, rowId, { status: "retry", last_error: message }, result, ctx);
        lastRejection = null;
        const quota = error instanceof ReviewSendError && isQuotaError(error.resendName);
        if (quota || ++rateLimitedInARow >= 3) {
          result.deferredToNextRun += candidates.length - i - 1;
          // A spent quota also stops booking confirmations: error level.
          alarm(
            fp(ctx, "quota"),
            `${ctx.label}: Resend ${quota ? `quota exceeded (${error instanceof ReviewSendError ? error.resendName : "?"}) — booking confirmations fail until it resets` : "rate-limited three sends in a row"}; run stopped`,
            quota ? "error" : "warning",
            { error: message }
          );
          stoppedEarly = "quota";
          break;
        }
        continue;
      }
      rateLimitedInARow = 0;
      const key = error instanceof ReviewSendError ? `${error.statusCode ?? "?"}/${error.resendName ?? "?"}` : "?/?";
      if (lastRejection && lastRejection.key === key) {
        await markRow(supabase, rowId, { status: "retry", last_error: message }, result, ctx);
        await markRow(supabase, lastRejection.rowId, { status: "retry", last_error: message }, result, ctx);
        result.deferredToNextRun += candidates.length - i - 1;
        alarm(
          fp(ctx, "systematic_rejection"),
          `${ctx.label}: Resend rejected two emails in a row with ${key}; run stopped and both rows set to retry — likely our payload or sender setup`,
          "error",
          { error: message, rows: [{ rowId: lastRejection.rowId, bookingId: lastRejection.bookingId }, { rowId, bookingId: c.bookingId }] }
        );
        stoppedEarly = "systematic_rejection";
        break;
      }
      await markRow(supabase, rowId, { status: "failed", last_error: message }, result, ctx);
      lastRejection = { key, rowId, bookingId: c.bookingId };
      continue;
    }

    lastRejection = null;
    uncertainInARow = 0;
    rateLimitedInARow = 0;
    await markRow(supabase, rowId, { status: "sent", sent_at: new Date().toISOString(), last_error: null }, result, ctx);
    result.sent++;
  }

  if (result.deferredToNextRun > 0) {
    alarm(
      fp(ctx, "capped"),
      `${ctx.label}: ${result.deferredToNextRun} email(s) deferred to the next run (${budgetClosedMidRun ? "the daily email budget closed mid-run" : "cap, deadline or an early stop"})`,
      "warning"
    );
  }
  const allFailed =
    (attempted + result.claimFailed + result.precheckUnknown > 0 && result.sent === 0 && result.unconfirmed === 0) ||
    (stoppedEarly !== null && result.sent === 0) ||
    // An unreadable budget mid-run is a failure even after some sends.
    stoppedEarly === "budget_read" ||
    o.guestDrift;
  if (result.sendFailed + result.claimFailed + result.markFailed + result.precheckUnknown > 0) {
    alarm(
      fp(ctx, "failures"),
      `${ctx.label}: ${result.sendFailed} send / ${result.claimFailed} claim / ${result.markFailed} mark failure(s), ${result.precheckUnknown} unreadable pre-check(s); ${result.sent} sent`,
      allFailed ? "error" : "warning"
    );
  }
  return {
    ok: !allFailed,
    status: allFailed ? 500 : 200,
    body: { ok: !allFailed, stoppedEarly, guestDrift: o.guestDrift, ...o.report, ...result },
  };
}
