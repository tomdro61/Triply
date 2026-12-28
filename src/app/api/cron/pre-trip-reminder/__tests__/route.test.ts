import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

const { db, resendSend } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return { db: new FakeSupabase(), resendSend: vi.fn() };
});

vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));
const { sleep } = vi.hoisted(() => ({ sleep: vi.fn<(ms: number) => Promise<void>>(async () => {}) }));
vi.mock("@/lib/trip-emails/sleep", () => ({ sleep }));
vi.mock("@/lib/resend/client", () => ({
  resend: { emails: { send: resendSend } },
  FROM_EMAIL: "Triply <bookings@triplypro.com>",
}));
vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
  withScope: (fn: (scope: unknown) => void) =>
    fn({ setFingerprint: vi.fn(), setTag: vi.fn(), setContext: vi.fn(), setLevel: vi.fn(), setExtras: vi.fn() }),
  flush: vi.fn().mockResolvedValue(true),
}));

import { GET } from "../route";

const CRON_SECRET = process.env.CRON_SECRET as string;
const SAVED_STRIPE_KEY = process.env.STRIPE_SECRET_KEY;
const SAVED_BOOKING_SECRET = process.env.BOOKING_LINK_SIGNING_SECRET;
// 2026-12-15 18:05 in New York — the first hourly run of the evening.
const NOW = new Date("2026-12-15T23:05:00Z");

function req(auth: string | null = `Bearer ${CRON_SECRET}`) {
  return new NextRequest("https://www.triplypro.com/api/cron/pre-trip-reminder", {
    headers: auth ? { authorization: auth } : {},
  });
}

let n = 0;
function booking(o: Record<string, unknown> = {}) {
  n++;
  const customerId = `cust-${n}`;
  // A signed-in account holder (user_id set) who may book for someone else:
  // the guest snapshot's address wins over the account's.
  db.tables.customers.push({ id: customerId, email: `account${n}@example.com`, first_name: "Account", last_name: "Holder", user_id: `user-${n}`, ...(o.customer as Record<string, unknown> | undefined) });
  const row = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    customer_id: customerId,
    status: "confirmed",
    cancel_state: null,
    check_in: "2026-12-16T10:00:00",
    check_out: "2026-12-20T10:00:00",
    created_at: "2026-12-01T12:00:00Z",
    location_name: "Jet Parking EWR",
    location_address: "1 Main St, Newark, NJ 07114",
    airport_code: "EWR",
    reslab_location_id: 10,
    direct_lot_id: null,
    location_timezone: "America/New_York",
    livemode: true,
    stripe_payment_intent_id: null,
    reslab_reservation_number: `RL${n}`,
    ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== "customer")),
  };
  db.tables.bookings.push(row);
  return row;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db.clearFailures();
  db.tables = {
    pending_bookings: [],
    bookings: [],
    customers: [],
    trip_emails: [],
    disputes: [],
    review_emails: [],
    checkout_recovery_emails: [],
  };
  resendSend.mockReset();
  resendSend.mockResolvedValue({ data: { id: "email_1" }, error: null });
  process.env.PRE_TRIP_REMINDER_EMAILS_ENABLED = "true";
  process.env.BOOKING_LINK_SIGNING_SECRET = "test-booking-link-secret-at-least-32-chars";
  process.env.STRIPE_SECRET_KEY = "sk_live_dummy_for_unit_tests";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.PRE_TRIP_REMINDER_EMAILS_ENABLED;
  process.env.BOOKING_LINK_SIGNING_SECRET = SAVED_BOOKING_SECRET;
  process.env.STRIPE_SECRET_KEY = SAVED_STRIPE_KEY;
});

describe("GET /api/cron/pre-trip-reminder", () => {
  it("refuses without the cron secret", async () => {
    expect((await GET(req(null))).status).toBe(401);
    expect((await GET(req("Bearer wrong"))).status).toBe(401);
  });

  it("does nothing unless enabled", async () => {
    delete process.env.PRE_TRIP_REMINDER_EMAILS_ENABLED;
    booking();
    expect(await (await GET(req())).json()).toEqual({ ok: true, disabled: true });
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("503 without BOOKING_LINK_SIGNING_SECRET, nothing sent or claimed", async () => {
    delete process.env.BOOKING_LINK_SIGNING_SECRET;
    booking();
    expect((await GET(req())).status).toBe(503);
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.trip_emails).toEqual([]);
  });

  it("503 when the deployment mode is unknown", async () => {
    process.env.STRIPE_SECRET_KEY = "garbage";
    booking();
    expect((await GET(req())).status).toBe(503);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("emails the booked guest once, skips the rest, and is idempotent on a second run", async () => {
    const due = booking({ stripe_payment_intent_id: "pi_due" });
    db.tables.pending_bookings.push({
      stripe_payment_intent_id: "pi_due",
      customer: { email: "Guest@Example.com", firstName: "Sam", lastName: "Lee" },
    });
    booking({ status: "cancelled" });
    booking({ status: "refunded" });
    booking({ livemode: false });
    booking({ created_at: "2026-12-15T16:00:00Z" }); // booked 23 h before check-in
    booking({ check_in: "2026-12-17T10:00:00" }); // two days out
    const disputed = booking();
    db.tables.disputes.push({ stripe_dispute_id: "dp_1", booking_id: disputed.id });

    const first = await GET(req());
    const body = await first.json();
    expect(first.status).toBe(200);
    expect(body).toMatchObject({ ok: true, sent: 1, candidates: 1 });
    expect(resendSend).toHaveBeenCalledTimes(1);
    const [payload, opts] = resendSend.mock.calls[0];
    expect(payload.to).toEqual(["guest@example.com"]);
    expect(payload.subject).toBe("Reminder: your parking at Jet Parking EWR is tomorrow");
    expect(payload.replyTo).toBe("support@triplypro.com");
    expect(payload.headers).toBeUndefined();
    expect(payload.text).toContain(`Confirmation number: ${due.reslab_reservation_number}`);
    expect(opts).toEqual({ idempotencyKey: `pre-trip/${due.id}` });
    expect(db.tables.trip_emails).toMatchObject([
      { booking_id: due.id, kind: "pre_trip", status: "sent", email: "guest@example.com", livemode: true },
    ]);

    const second = await GET(req());
    expect(await second.json()).toMatchObject({ ok: true, sent: 0 });
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("skips (and alarms on) a checkout booking with no guest snapshot rather than email the account holder", async () => {
    booking({ stripe_payment_intent_id: "pi_missing" });
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ sent: 0, noGuestSnapshot: 1 });
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("a guest checkout whose address support corrected is emailed at the corrected address", async () => {
    booking({ stripe_payment_intent_id: "pi_fix", customer: { user_id: null, email: " Fixed@Example.com" } });
    db.tables.pending_bookings.push({
      stripe_payment_intent_id: "pi_fix",
      customer: { email: "typo@exmaple.com", firstName: "Sam", lastName: "Lee" },
    });
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ sent: 1, correctedAddress: 1 });
    expect(resendSend.mock.calls[0][0].to).toEqual(["fixed@example.com"]);
    expect(resendSend.mock.calls[0][0].text).toContain("Hi Sam,");
  });

  it("a deleted account (customers.user_id now NULL) is NOT a guest checkout: the snapshot's traveller is emailed, not the account holder", async () => {
    booking({ stripe_payment_intent_id: "pi_del", customer: { user_id: null, email: "holder@example.com" } });
    db.tables.pending_bookings.push({
      stripe_payment_intent_id: "pi_del",
      user_id: "deleted-user",
      customer: { email: "traveller@example.com", firstName: "Tia", lastName: "Ng" },
    });
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ sent: 1, correctedAddress: 0 });
    expect(resendSend.mock.calls[0][0].to).toEqual(["traveller@example.com"]);
  });

  it("sends nothing once the daily budget for automated emails is spent (confirmations keep their share)", async () => {
    booking({ stripe_payment_intent_id: "pi_a" });
    db.tables.pending_bookings.push({ stripe_payment_intent_id: "pi_a", customer: { email: "a@example.com", firstName: "A" } });
    const recent = new Date(NOW.getTime() - 3_600_000).toISOString();
    db.tables.review_emails = Array.from({ length: 70 }, (_, i) => ({ id: `r${i}`, send_started_at: recent }));
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ sent: 0, budgetLeft: 0, budgetUsed: 70 });
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.trip_emails).toEqual([]);
  });

  it("sends at most what is left of the daily budget", async () => {
    for (const k of ["a", "b", "c"]) {
      booking({ stripe_payment_intent_id: `pi_${k}` });
      db.tables.pending_bookings.push({ stripe_payment_intent_id: `pi_${k}`, customer: { email: `${k}@example.com`, firstName: k } });
    }
    const recent = new Date(NOW.getTime() - 3_600_000).toISOString();
    db.tables.checkout_recovery_emails = Array.from({ length: 68 }, (_, i) => ({ id: `c${i}`, send_started_at: recent }));
    expect(await (await GET(req())).json()).toMatchObject({ sent: 2 });
    expect(resendSend).toHaveBeenCalledTimes(2);
  });

  it("re-checks the budget before each send: another cron spending it mid-run stops this one", async () => {
    for (const k of ["a", "b", "c"]) {
      booking({ stripe_payment_intent_id: `pi_${k}` });
      db.tables.pending_bookings.push({ stripe_payment_intent_id: `pi_${k}`, customer: { email: `${k}@example.com`, firstName: k } });
    }
    const recent = new Date(NOW.getTime() - 3_600_000).toISOString();
    db.tables.checkout_recovery_emails = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, send_started_at: recent }));
    // Left at the start: 10. The first send is out when the review cron spends the rest.
    resendSend.mockImplementationOnce(async () => {
      db.tables.review_emails = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, send_started_at: recent }));
      return { data: { id: "email_1" }, error: null };
    });
    expect(await (await GET(req())).json()).toMatchObject({ sent: 1, deferredToNextRun: 2 });
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("fails closed (500, nothing sent or claimed) when the daily budget cannot be read", async () => {
    booking({ stripe_payment_intent_id: "pi_a" });
    db.tables.pending_bookings.push({ stripe_payment_intent_id: "pi_a", customer: { email: "a@example.com", firstName: "A" } });
    db.failOnce("checkout_recovery_emails", "select", "boom");
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ stoppedEarly: "budget_read" });
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.trip_emails).toEqual([]);
  });

  it("Resend's monthly quota stops the run like the daily one", async () => {
    for (const k of ["a", "b"]) {
      booking({ stripe_payment_intent_id: `pi_${k}` });
      db.tables.pending_bookings.push({ stripe_payment_intent_id: `pi_${k}`, customer: { email: `${k}@example.com`, firstName: k } });
    }
    resendSend.mockResolvedValue({ data: null, error: { message: "quota", statusCode: 429, name: "monthly_quota_exceeded" } });
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("a test-key run emails only test-mode bookings", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy_for_unit_tests";
    booking({ livemode: true });
    const t = booking({ livemode: false });
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(resendSend.mock.calls[0][1]).toEqual({ idempotencyKey: `pre-trip/${t.id}` });
  });

  it("an unknown send outcome is marked unconfirmed and never retried", async () => {
    const b = booking();
    resendSend.mockResolvedValueOnce({ data: null, error: { message: "upstream", statusCode: 502, name: "application_error" } });
    await GET(req());
    expect(db.tables.trip_emails).toMatchObject([{ booking_id: b.id, status: "unconfirmed" }]);
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("a rate-limited send is parked as retry and re-sent by a later run that evening", async () => {
    const b = booking();
    resendSend.mockResolvedValueOnce({ data: null, error: { message: "slow down", statusCode: 429, name: "rate_limit_exceeded" } });
    await GET(req());
    expect(db.tables.trip_emails).toMatchObject([{ booking_id: b.id, status: "retry" }]);
    vi.setSystemTime(new Date("2026-12-16T00:05:00Z"));
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(2);
    expect(db.tables.trip_emails).toMatchObject([{ booking_id: b.id, status: "sent" }]);
  });

  it("fails closed when the ledger cannot be read", async () => {
    booking();
    db.failAlways("trip_emails", "select", "boom");
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("two identical rejections stop the run: both rows back to retry, the third booking untouched, 500", async () => {
    booking();
    booking();
    const third = booking();
    resendSend.mockResolvedValue({ data: null, error: { message: "Invalid `to` field", statusCode: 422, name: "validation_error" } });
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, stoppedEarly: "systematic_rejection", sent: 0, deferredToNextRun: 1 });
    expect(resendSend).toHaveBeenCalledTimes(2);
    expect(db.tables.trip_emails.map((r) => r.status)).toEqual(["retry", "retry"]);
    expect(db.tables.trip_emails.some((r) => r.booking_id === third.id)).toBe(false);
  });

  it("a row that keeps failing is given up (failed) after 3 attempts, so it cannot stop every hourly run", async () => {
    const b = booking();
    resendSend.mockResolvedValue({ data: null, error: { message: "slow down", statusCode: 429, name: "rate_limit_exceeded" } });
    // 18:05, 19:05, 20:05 EST: three attempts.
    for (const t of ["2026-12-15T23:05:00Z", "2026-12-16T00:05:00Z", "2026-12-16T01:05:00Z"]) {
      vi.setSystemTime(new Date(t));
      await GET(req());
    }
    expect(resendSend).toHaveBeenCalledTimes(3);
    expect(db.tables.trip_emails).toMatchObject([{ booking_id: b.id, status: "retry", attempts: 3 }]);
    // 21:05: no fourth send; the row is set to failed.
    vi.setSystemTime(new Date("2026-12-16T02:05:00Z"));
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ gaveUp: 1, sent: 0 });
    expect(resendSend).toHaveBeenCalledTimes(3);
    expect(db.tables.trip_emails).toMatchObject([{ booking_id: b.id, status: "failed", attempts: 3 }]);
    // And it is never picked again.
    vi.setSystemTime(new Date("2026-12-16T03:05:00Z"));
    expect(await (await GET(req())).json()).toMatchObject({ candidates: 0 });
  });

  it("a re-claim refreshes the address to this run's recipient", async () => {
    const b = booking({ stripe_payment_intent_id: "pi_x" });
    db.tables.pending_bookings.push({ stripe_payment_intent_id: "pi_x", customer: { email: "new@example.com", firstName: "Sam" } });
    db.tables.trip_emails.push({
      id: "led-1",
      booking_id: b.id,
      kind: "pre_trip",
      status: "retry",
      email: "old@example.com",
      livemode: true,
      attempts: 1,
      created_at: "2026-12-15T23:00:00Z",
      claimed_at: "2026-12-15T23:00:00Z",
      send_started_at: null,
      sent_at: null,
    });
    await GET(req());
    expect(resendSend.mock.calls[0][0].to).toEqual(["new@example.com"]);
    expect(db.tables.trip_emails).toMatchObject([{ id: "led-1", status: "sent", email: "new@example.com", attempts: 2 }]);
  });

  it("never re-claims a retry row written by the other mode's deployment", async () => {
    const b = booking();
    db.tables.trip_emails.push({
      id: "led-1",
      booking_id: b.id,
      kind: "pre_trip",
      status: "retry",
      email: `account${n}@example.com`,
      livemode: false,
      attempts: 1,
      created_at: "2026-12-15T23:00:00Z",
      claimed_at: "2026-12-15T23:00:00Z",
      send_started_at: null,
      sent_at: null,
    });
    expect(await (await GET(req())).json()).toMatchObject({ sent: 0, alreadyClaimed: 1 });
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("reads every page of bookings past the 1,000-row page size", async () => {
    // 1,001 confirmed bookings whose evening has passed (check-in today), then
    // the one due booking, last in check-in order: on page 2.
    for (let i = 0; i < 1_001; i++) booking({ check_in: "2026-12-15T10:00:00" });
    const due = booking({ check_in: "2026-12-16T10:00:00" });
    const body = await (await GET(req())).json();
    expect(body.scanned).toBe(1_002);
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(resendSend.mock.calls[0][1]).toEqual({ idempotencyKey: `pre-trip/${due.id}` });
  });
});

describe("pre-trip via ledger.ts: budget re-check, segments and earlier trips", () => {
  it("a budget re-check that fails mid-run stops sending, 500", async () => {
    for (const k of ["a", "b", "c"]) {
      booking({ stripe_payment_intent_id: `pi_${k}` });
      db.tables.pending_bookings.push({ stripe_payment_intent_id: `pi_${k}`, customer: { email: `${k}@example.com`, firstName: k } });
    }
    resendSend.mockImplementationOnce(async () => {
      db.failOnce("checkout_recovery_emails", "select", "boom");
      return { data: { id: "email_1" }, error: null };
    });
    const res = await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(500);
  });

  it("a run past its deadline makes no budget read (a failing read would 500)", async () => {
    for (const k of ["a", "b", "c"]) {
      booking({ stripe_payment_intent_id: `pi_${k}` });
      db.tables.pending_bookings.push({ stripe_payment_intent_id: `pi_${k}`, customer: { email: `${k}@example.com`, firstName: k } });
    }
    resendSend.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(Date.now() + 40_000));
      db.failOnce("checkout_recovery_emails", "select", "boom");
      return { data: { id: "email_1" }, error: null };
    });
    const res = await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sent: 1, deferredToNextRun: 2 });
  });
});
