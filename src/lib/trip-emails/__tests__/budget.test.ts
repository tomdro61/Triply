import { describe, it, expect, beforeEach, vi } from "vitest";

const { db } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return { db: new FakeSupabase() };
});
vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));

import { createAdminClient } from "@/lib/supabase/server";
import { dailyBudget, isQuotaError, remainingDailyBudget } from "../budget";

beforeEach(() => db.clearFailures());

const NOW = Date.parse("2026-12-18T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

describe("dailyBudget", () => {
  it("defaults to 70 of the free plan's 100; env overrides; nonsense falls back", () => {
    expect(dailyBudget({})).toBe(70);
    expect(dailyBudget({ AUTOMATED_EMAIL_DAILY_BUDGET: "40" })).toBe(40);
    expect(dailyBudget({ RESEND_DAILY_QUOTA: "3000", AUTOMATED_EMAIL_DAILY_BUDGET: "2500" })).toBe(2500);
    // At or above the quota would leave confirmations nothing.
    expect(dailyBudget({ AUTOMATED_EMAIL_DAILY_BUDGET: "100" })).toBe(70);
    expect(dailyBudget({ AUTOMATED_EMAIL_DAILY_BUDGET: "-5" })).toBe(70);
    expect(dailyBudget({ AUTOMATED_EMAIL_DAILY_BUDGET: "1e3" })).toBe(70);
    expect(dailyBudget({ RESEND_DAILY_QUOTA: "50" })).toBe(49);
  });
});

describe("remainingDailyBudget", () => {
  it("counts send_started_at in the last 24 h across the three ledgers, any mode", async () => {
    db.seed("review_emails", [
      { id: "r1", send_started_at: hoursAgo(1), livemode: true },
      { id: "r2", send_started_at: hoursAgo(30), livemode: true },
      { id: "r3", send_started_at: null, livemode: true },
    ]);
    db.seed("checkout_recovery_emails", [{ id: "c1", send_started_at: hoursAgo(23), livemode: false }]);
    db.seed("trip_emails", [{ id: "t1", send_started_at: hoursAgo(2), livemode: true }]);
    expect(await remainingDailyBudget(await createAdminClient(), NOW, {})).toEqual({ remaining: 67, used: 3, budget: 70 });
  });

  it("never goes below zero, and throws on a read error (fail closed)", async () => {
    db.seed("review_emails", Array.from({ length: 80 }, (_, i) => ({ id: `r${i}`, send_started_at: hoursAgo(1) })));
    db.seed("checkout_recovery_emails", []);
    db.seed("trip_emails", []);
    expect((await remainingDailyBudget(await createAdminClient(), NOW, {})).remaining).toBe(0);
    db.failOnce("trip_emails", "select", "boom");
    await expect(remainingDailyBudget(await createAdminClient(), NOW, {})).rejects.toThrow(/daily budget/);
  });
});

describe("isQuotaError", () => {
  it("both Resend quota names stop a run", () => {
    expect(isQuotaError("daily_quota_exceeded")).toBe(true);
    expect(isQuotaError("monthly_quota_exceeded")).toBe(true);
    expect(isQuotaError("rate_limit_exceeded")).toBe(false);
    expect(isQuotaError(undefined)).toBe(false);
  });
});
