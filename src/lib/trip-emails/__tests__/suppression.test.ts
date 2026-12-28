import { describe, it, expect, beforeEach, vi } from "vitest";

const { db } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return { db: new FakeSupabase() };
});
vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));

import { createAdminClient } from "@/lib/supabase/server";
import { MARKETING_SUPPRESSION, readSuppressed } from "../shared";

const now = new Date().toISOString();

beforeEach(() => {
  db.clearFailures();
  db.log = [];
  db.tables = {
    trip_email_optouts: [{ email: "trip@x.com" }],
    review_email_optouts: [{ email: " Review@X.com" }],
    checkout_recovery_optouts: [{ email: "rec@x.com" }],
    newsletter_subscribers: [{ email: "news@x.com", unsubscribed_at: now }, { email: "still@x.com", unsubscribed_at: null }],
    booking_waitlist: [{ email: "wait@x.com", unsubscribed_at: now }],
    bookings: [{ id: "b1", customer_id: "c1", stripe_payment_intent_id: "pi_1" }],
    customers: [{ id: "c1", email: "Dispute@X.com" }],
    pending_bookings: [{ stripe_payment_intent_id: "pi_1", customer: { email: "guest-dispute@x.com" } }],
    disputes: [{ stripe_dispute_id: "dp_1", booking_id: "b1", payment_intent_id: "pi_1" }],
  };
});

const all = ["trip@x.com", "review@x.com", "rec@x.com", "news@x.com", "still@x.com", "wait@x.com", "dispute@x.com", "guest-dispute@x.com", "none@x.com"];

describe("readSuppressed (view email_optouts)", () => {
  it("the five opt-out lists by default, one rule for every address (lower + trim)", async () => {
    const out = await readSuppressed(await createAdminClient(), all.map((e) => ` ${e.toUpperCase()}`));
    expect([...out].sort()).toEqual(["news@x.com", "rec@x.com", "review@x.com", "trip@x.com", "wait@x.com"]);
  });

  it("marketing adds every address on a disputed booking: the account's and the guest snapshot's", async () => {
    const out = await readSuppressed(await createAdminClient(), all, MARKETING_SUPPRESSION);
    expect(out.has("dispute@x.com")).toBe(true);
    expect(out.has("guest-dispute@x.com")).toBe(true);
    expect(out.has("still@x.com")).toBe(false);
  });

  it("asks in chunks of 50", async () => {
    await readSuppressed(await createAdminClient(), Array.from({ length: 120 }, (_, i) => `u${i}@x.com`));
    expect(db.log.filter((l) => l.table === "email_optouts").length).toBe(3);
  });

  it("throws on a read error, a missing view included (fail closed)", async () => {
    db.failOnce("email_optouts", "select", "boom");
    await expect(readSuppressed(await createAdminClient(), ["a@x.com"])).rejects.toThrow(/boom/);
    db.failOnce("email_optouts", "select", 'relation "public.email_optouts" does not exist', "42P01");
    await expect(readSuppressed(await createAdminClient(), ["a@x.com"])).rejects.toThrow(/does not exist/);
  });

  it("throws on a FULL page: one address with many rows may hide others", async () => {
    db.tables.booking_waitlist = Array.from({ length: 1_000 }, () => ({ email: "many@x.com", unsubscribed_at: now }));
    await expect(readSuppressed(await createAdminClient(), ["many@x.com", "other@x.com"])).rejects.toThrow(/cap/);
  });
});
