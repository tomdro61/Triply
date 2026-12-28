import { dbSignal, type Supabase } from "./shared";

/**
 * The shared daily email budget. Resend's plan caps the WHOLE account at
 * RESEND_DAILY_QUOTA emails a day, and booking confirmations share that cap:
 * once it is spent, every later confirmation that day fails. So the automated
 * emails (review request, unfinished-booking reminder, pre-trip reminder,
 * next-trip email) stop at AUTOMATED_EMAIL_DAILY_BUDGET, counted from their
 * own ledgers, and the rest is left for confirmations and other booking mail.
 * That rest is shared with every sender this does not count (the admin
 * booking alert, waitlist notices, lot manifests, payouts, digests), so size
 * the budget from a measured day of those, not from bookings alone.
 *
 * Counted: rows whose send_started_at (set right before the Resend call) falls
 * in the last 24 hours, in review_emails, checkout_recovery_emails and
 * trip_emails, any mode (staging shares the Resend account). A rolling 24
 * hours, never a calendar day: it can only count more than Resend does, so it
 * errs toward sending fewer automated emails.
 *
 * Both numbers come from env so a paid plan needs no code change:
 *   RESEND_DAILY_QUOTA            default 100 (the free plan)
 *   AUTOMATED_EMAIL_DAILY_BUDGET  default 70  (30 left for booking mail)
 * A budget equal to or above the quota, or anything that is not a whole number
 * above 0, falls back to min(70, quota - 1). To stop one automated email, use
 * that email's own switch: 0 here is not "off".
 */

export const DEFAULT_RESEND_DAILY_QUOTA = 100;
export const DEFAULT_AUTOMATED_DAILY_BUDGET = 70;
export const BUDGET_LEDGERS = ["review_emails", "checkout_recovery_emails", "trip_emails"] as const;

function positiveInt(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The automated-email budget per rolling 24 hours, from env. */
export function dailyBudget(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const quota = positiveInt(env.RESEND_DAILY_QUOTA) ?? DEFAULT_RESEND_DAILY_QUOTA;
  const budget = positiveInt(env.AUTOMATED_EMAIL_DAILY_BUDGET);
  if (budget === null || budget >= quota) return Math.min(DEFAULT_AUTOMATED_DAILY_BUDGET, quota - 1);
  return budget;
}

/**
 * How many automated emails may still go out now. Throws on any read error
 * (the caller sends nothing: fail closed). The three counts run in parallel,
 * so one call costs at most one DB_TIMEOUT_MS, which the send loops' candidate
 * reserve includes.
 */
export async function remainingDailyBudget(
  supabase: Supabase,
  nowMs: number,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<{ remaining: number; used: number; budget: number }> {
  const since = new Date(nowMs - 24 * 3_600_000).toISOString();
  const counts = await Promise.all(
    BUDGET_LEDGERS.map(async (table) => {
      const { count, error } = await supabase
        .from(table)
        .select("id", { count: "exact", head: true })
        .gte("send_started_at", since)
        .abortSignal(dbSignal());
      if (error) throw new Error(`${table} (daily budget) read failed: ${error.message}`);
      if (typeof count !== "number") throw new Error(`${table} (daily budget) read returned no count`);
      return count;
    })
  );
  const used = counts.reduce((a, b) => a + b, 0);
  const budget = dailyBudget(env);
  return { remaining: Math.max(0, budget - used), used, budget };
}

/**
 * Re-checked before every send after the first: two crons that start in the
 * same minute (recovery runs every 15 min) both read the same "left" at the
 * start, so the start-of-run cap alone could let them overspend it together.
 * Reading the count again before each send narrows that to one email per
 * overlapping run. Throws on a read error (the caller stops: fail closed).
 */
export async function budgetStillOpen(supabase: Supabase, env: Readonly<Record<string, string | undefined>> = process.env): Promise<boolean> {
  return (await remainingDailyBudget(supabase, Date.now(), env)).remaining > 0;
}

/** Resend error names that mean the account's quota is spent. */
export const QUOTA_ERROR_NAMES: readonly string[] = ["daily_quota_exceeded", "monthly_quota_exceeded"];

export const isQuotaError = (resendName: string | undefined) => resendName !== undefined && QUOTA_ERROR_NAMES.includes(resendName);
