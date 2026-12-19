import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

const { db, resendSend } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return { db: new FakeSupabase(), resendSend: vi.fn() };
});

vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));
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
import * as Sentry from "@sentry/nextjs";

const CRON_SECRET = process.env.CRON_SECRET as string;
const SAVED_STRIPE_KEY = process.env.STRIPE_SECRET_KEY;
// 2026-10-09 23:00 UTC — the scheduled run; 19:00 in New York.
const NOW = new Date("2026-10-09T23:00:00Z");

function req(auth: string | null = `Bearer ${CRON_SECRET}`) {
  return new NextRequest("https://www.triplypro.com/api/cron/post-trip-review", {
    headers: auth ? { authorization: auth } : {},
  });
}

let n = 0;
function booking(o: Record<string, unknown> = {}) {
  n++;
  const customerId = `cust-${n}`;
  db.tables.customers.push({ id: customerId, email: `traveller${n}@example.com`, first_name: "Sam" });
  const row = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    customer_id: customerId,
    status: "confirmed",
    cancel_state: null,
    check_out: "2026-10-09T10:00:00",
    location_name: "Jet Parking JFK",
    airport_code: "JFK",
    reslab_location_id: 10,
    direct_lot_id: null,
    location_timezone: "America/New_York",
    livemode: true,
    stripe_payment_intent_id: null,
    ...o,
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
    cart_claims: [],
    customers: [],
    review_emails: [],
    booking_reviews: [],
    review_email_optouts: [],
    checkout_recovery_optouts: [],
    trip_email_optouts: [],
    newsletter_subscribers: [],
    booking_waitlist: [],
  };
  resendSend.mockReset();
  resendSend.mockResolvedValue({ data: { id: "email_1" }, error: null });
  process.env.POST_TRIP_REVIEW_EMAILS_ENABLED = "true";
  process.env.TRIPLY_POSTAL_ADDRESS = "88 Broadway, Revere, MA 02151";
  // The production deployment's mode; individual tests switch to a test key.
  process.env.STRIPE_SECRET_KEY = "sk_live_dummy_for_unit_tests";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.POST_TRIP_REVIEW_EMAILS_ENABLED;
  delete process.env.TRIPLY_POSTAL_ADDRESS;
  process.env.STRIPE_SECRET_KEY = SAVED_STRIPE_KEY;
});

describe("GET /api/cron/post-trip-review", () => {
  it("refuses without the cron secret", async () => {
    expect((await GET(req(null))).status).toBe(401);
    expect((await GET(req("Bearer wrong"))).status).toBe(401);
  });

  it("does nothing unless enabled", async () => {
    delete process.env.POST_TRIP_REVIEW_EMAILS_ENABLED;
    booking();
    const res = await GET(req());
    expect(await res.json()).toEqual({ ok: true, disabled: true });
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("fails closed (503) without REVIEW_SIGNING_SECRET", async () => {
    const saved = process.env.REVIEW_SIGNING_SECRET;
    delete process.env.REVIEW_SIGNING_SECRET;
    try {
      booking();
      const res = await GET(req());
      expect(res.status).toBe(503);
      expect(resendSend).not.toHaveBeenCalled();
      expect(db.tables.review_emails).toEqual([]);
    } finally {
      process.env.REVIEW_SIGNING_SECRET = saved;
    }
  });

  it("emails a due booking once, skips the rest, and is idempotent on a second run", async () => {
    const due = booking();
    booking({ status: "cancelled" });
    booking({ livemode: false });
    booking({ check_out: "2026-10-09T21:00:00" }); // not checked out yet in NY

    const first = await GET(req());
    const body = await first.json();
    expect(first.status).toBe(200);
    expect(body).toMatchObject({ ok: true, sent: 1, initialCandidates: 1 });
    expect(resendSend).toHaveBeenCalledTimes(1);
    const [payload, opts] = resendSend.mock.calls[0];
    const cust = db.tables.customers.find((c) => c.id === due.customer_id);
    expect(payload.to).toEqual([cust?.email]);
    expect(payload.subject).toBe("How was parking at Jet Parking JFK?");
    expect(payload.replyTo).toBe("support@triplypro.com");
    expect(opts).toEqual({ idempotencyKey: `post-trip-review/${due.id}/initial` });
    expect(db.tables.review_emails).toMatchObject([
      { booking_id: due.id, kind: "initial", status: "sent", email: cust?.email, livemode: true },
    ]);
    expect(payload.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(payload.text).toContain("88 Broadway, Revere, MA 02151");

    const second = await GET(req());
    expect(await second.json()).toMatchObject({ ok: true, sent: 0 });
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("sends the one reminder three days on, then never again", async () => {
    const b = booking({ check_out: "2026-10-06T10:00:00" });
    db.tables.review_emails.push({
      id: "led-1",
      booking_id: b.id,
      kind: "initial",
      status: "sent",
      sent_at: "2026-10-06T23:00:05Z",
      claimed_at: "2026-10-06T23:00:00Z",
      send_started_at: "2026-10-06T23:00:01Z",
    });
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(resendSend.mock.calls[0][1]).toEqual({ idempotencyKey: `post-trip-review/${b.id}/reminder` });

    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("does not remind a customer who already reviewed", async () => {
    const b = booking({ check_out: "2026-10-06T10:00:00" });
    db.tables.review_emails.push({ id: "led-1", booking_id: b.id, kind: "initial", status: "sent", sent_at: "2026-10-06T23:00:05Z" });
    db.tables.booking_reviews.push({ id: "rev-1", booking_id: b.id, rating: 5 });
    await GET(req());
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("parks a transient Resend failure as retry and sends it on the next run", async () => {
    const b = booking();
    resendSend.mockResolvedValueOnce({ data: null, error: { message: "rate limited", statusCode: 429, name: "rate_limit_exceeded" } });
    const first = await GET(req());
    expect(first.status).toBe(500); // tried, nothing went out — loud for cron alerting
    expect(db.tables.review_emails).toMatchObject([{ booking_id: b.id, status: "retry" }]);

    const second = await GET(req());
    expect(await second.json()).toMatchObject({ sent: 1 });
    expect(db.tables.review_emails).toMatchObject([{ booking_id: b.id, status: "sent" }]);
    expect(db.tables.review_emails).toHaveLength(1);
  });

  it("a rate limit between successful sends never stops the run; three in a row do", async () => {
    for (let i = 0; i < 6; i++) booking();
    resendSend
      .mockResolvedValueOnce({ data: null, error: { message: "rate limited", statusCode: 429, name: "rate_limit_exceeded" } })
      .mockResolvedValueOnce({ data: { id: "e1" }, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "rate limited", statusCode: 429, name: "rate_limit_exceeded" } })
      .mockResolvedValueOnce({ data: { id: "e2" }, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "rate limited", statusCode: 429, name: "rate_limit_exceeded" } })
      .mockResolvedValueOnce({ data: { id: "e3" }, error: null });
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ ok: true, sent: 3, stoppedEarly: null });
    expect(resendSend).toHaveBeenCalledTimes(6);

    resendSend.mockReset();
    resendSend.mockResolvedValue({ data: null, error: { message: "rate limited", statusCode: 429, name: "rate_limit_exceeded" } });
    const second = await GET(req()); // the 3 parked rows: 429, 429, 429 → stop
    expect(await second.json()).toMatchObject({ stoppedEarly: "quota", sent: 0 });
    expect(resendSend).toHaveBeenCalledTimes(3);
  });

  it("marks a permanent rejection failed and never retries it", async () => {
    booking();
    resendSend.mockResolvedValueOnce({ data: null, error: { message: "invalid to", statusCode: 422, name: "validation_error" } });
    await GET(req());
    expect(db.tables.review_emails).toMatchObject([{ status: "failed" }]);
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("marks a Resend idempotency conflict unconfirmed: not counted as sent, never retried or reminded", async () => {
    booking();
    resendSend.mockResolvedValueOnce({ data: null, error: { message: "conflict", statusCode: 409, name: "invalid_idempotent_request" } });
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ sent: 0, unconfirmed: 1 });
    expect(db.tables.review_emails).toMatchObject([{ status: "unconfirmed" }]);
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("marks a timeout or 5xx unconfirmed instead of retrying it next day (Resend keys expire in 24 h)", async () => {
    booking();
    booking();
    resendSend
      .mockResolvedValueOnce({ data: null, error: { message: "upstream", statusCode: 502, name: "application_error" } })
      .mockRejectedValueOnce(new Error("socket hang up"));
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ sent: 0, unconfirmed: 2 });
    expect(db.tables.review_emails.map((r) => r.status)).toEqual(["unconfirmed", "unconfirmed"]);
    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(2);
  });

  it("sends nothing when the ledger cannot be read", async () => {
    booking();
    db.failOnce("review_emails", "select", "boom"); // the stale-claim scan
    db.failOnce("booking_reviews", "select", "boom");
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("releases a stale claim that never reached Resend so the booking is judged again", async () => {
    const b = booking();
    db.tables.review_emails.push({
      id: "led-1",
      booking_id: b.id,
      kind: "initial",
      status: "claimed",
      claimed_at: "2026-10-09T22:00:00Z",
      send_started_at: null,
    });
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ sent: 1, staleClaims: { released: 1, alarmed: 0 } });
  });

  it("refuses (503) without a postal address and sends nothing", async () => {
    delete process.env.TRIPLY_POSTAL_ADDRESS;
    booking();
    const res = await GET(req());
    expect(res.status).toBe(503);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("a staging/local run (test Stripe key) never emails a live customer", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy_for_unit_tests";
    booking(); // live
    booking({ livemode: null }); // pre-034, live
    const testRow = booking({ livemode: false });
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ live: false, sent: 1 });
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(db.tables.review_emails).toMatchObject([{ booking_id: testRow.id, livemode: false }]);
  });

  it("emails the booked guest from the staged payload, not the signed-in account's customers row", async () => {
    const b = booking({ stripe_payment_intent_id: "pi_guest" });
    db.tables.pending_bookings.push({
      stripe_payment_intent_id: "pi_guest",
      customer: { firstName: "Robin", lastName: "Lee", email: "Robin.Guest@Example.com", phone: "5550001111" },
    });
    await GET(req());
    const [payload] = resendSend.mock.calls[0];
    expect(payload.to).toEqual(["robin.guest@example.com"]);
    expect(payload.text).toContain("Hi Robin,");
    expect(db.tables.review_emails).toMatchObject([{ booking_id: b.id, email: "robin.guest@example.com" }]);
  });

  it("skips addresses that opted out of review, recovery, newsletter or waitlist emails", async () => {
    const emailOf = (b: { customer_id: string }) =>
      String(db.tables.customers.find((c) => c.id === b.customer_id)?.email);
    const [a, b, c, d, e] = [booking(), booking(), booking(), booking(), booking()].map(emailOf);
    db.tables.review_email_optouts.push({ email: a });
    db.tables.checkout_recovery_optouts.push({ email: b });
    db.tables.newsletter_subscribers.push({ email: c, unsubscribed_at: "2026-09-01T00:00:00Z" });
    db.tables.booking_waitlist.push({ email: d, unsubscribed_at: "2026-09-01T00:00:00Z" });
    const res = await GET(req());
    const body = await res.json();
    expect(body).toMatchObject({ sent: 1 });
    expect(body.skipped.optedOut).toBe(4);
    expect(resendSend.mock.calls[0][0].to).toEqual([e]);
  });

  it("skips an address that opted out of the next-trip email (trip_email_optouts, migration 053)", async () => {
    const emailOf = (b: { customer_id: string }) =>
      String(db.tables.customers.find((c) => c.id === b.customer_id)?.email);
    const [a, b] = [booking(), booking()].map(emailOf);
    db.tables.trip_email_optouts.push({ email: a });
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ sent: 1 });
    expect(body.skipped.optedOut).toBe(1);
    expect(resendSend.mock.calls[0][0].to).toEqual([b]);
  });

  it("sends nothing once the shared daily budget is spent; fails closed when it cannot be read", async () => {
    booking();
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    db.tables.checkout_recovery_emails = Array.from({ length: 70 }, (_, i) => ({ id: `c${i}`, send_started_at: recent }));
    let res = await GET(req());
    expect(await res.json()).toMatchObject({ sent: 0, budgetLeft: 0 });
    expect(resendSend).not.toHaveBeenCalled();
    db.tables.checkout_recovery_emails = [];
    db.failOnce("trip_emails", "select", "boom");
    res = await GET(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ stoppedEarly: "budget_read" });
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("sends nothing when the opt-out view cannot be read (fail closed) — a missing view included", async () => {
    booking();
    db.failOnce("email_optouts", "select", "boom");
    expect((await GET(req())).status).toBe(500);
    expect(resendSend).not.toHaveBeenCalled();
    // Migration 053 not applied: the view is missing → still fail closed.
    db.failOnce("email_optouts", "select", 'relation "public.email_optouts" does not exist', "42P01");
    expect((await GET(req())).status).toBe(500);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("stops the run after two identical rejections and puts both rows back to retry", async () => {
    booking();
    booking();
    booking();
    resendSend.mockResolvedValue({ data: null, error: { message: "invalid from", statusCode: 422, name: "validation_error" } });
    const res = await GET(req());
    const body = await res.json();
    expect(resendSend).toHaveBeenCalledTimes(2);
    expect(body.deferredToNextRun).toBe(1);
    expect(db.tables.review_emails.map((r) => r.status)).toEqual(["retry", "retry"]);
  });

  it("skips (and alarms) a checkout booking whose guest snapshot is missing — never the account holder", async () => {
    const skippedRow = booking({ stripe_payment_intent_id: "pi_missing" });
    booking(); // no PaymentIntent: the customers row is fine
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ ok: true, sent: 1, noGuestSnapshot: 1, guestDrift: false });
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(db.tables.review_emails.map((r) => r.booking_id)).not.toContain(skippedRow.id);
  });

  it("refuses (503) when the deployment mode is unknown (missing or garbled Stripe key)", async () => {
    process.env.STRIPE_SECRET_KEY = "garbled";
    booking();
    expect((await GET(req())).status).toBe(503);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("stops before claiming anything when the email cannot be built (our config)", async () => {
    const saved = process.env.NEXT_PUBLIC_APP_URL;
    process.env.NEXT_PUBLIC_APP_URL = "not a url";
    try {
      booking();
      booking();
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ ok: false, stoppedEarly: "build", sent: 0, deferredToNextRun: 2 });
      expect(resendSend).not.toHaveBeenCalled();
      expect(db.tables.review_emails).toEqual([]);
    } finally {
      process.env.NEXT_PUBLIC_APP_URL = saved;
    }
  });

  it("stops the run after two sends in a row with an unknown outcome", async () => {
    booking();
    booking();
    booking();
    resendSend.mockRejectedValue(new Error("ECONNRESET"));
    const body = await (await GET(req())).json();
    expect(resendSend).toHaveBeenCalledTimes(2);
    expect(body).toMatchObject({ ok: false, stoppedEarly: "resend_unreachable", unconfirmed: 2, deferredToNextRun: 1 });
  });

  it("fails the run when most checkout bookings have no guest snapshot (shape drift)", async () => {
    booking({ stripe_payment_intent_id: "pi_a" });
    booking({ stripe_payment_intent_id: "pi_b" });
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, guestDrift: true, sent: 0 });
  });
});

describe("GET /api/cron/post-trip-review?backfill=…", () => {
  const bfReq = (q: string) =>
    new NextRequest(`https://www.triplypro.com/api/cron/post-trip-review?${q}`, {
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
  afterEach(() => {
    delete process.env.REVIEW_BACKFILL_ENABLED;
  });

  it("preview counts who would be asked, with every flag off, and writes and sends nothing", async () => {
    delete process.env.POST_TRIP_REVIEW_EMAILS_ENABLED;
    booking({ check_out: "2026-07-15T10:00:00" });
    booking({ check_out: "2026-08-02T10:00:00", airport_code: "EWR", location_name: "Lot B" });
    booking({ check_out: "2026-10-09T10:00:00" }); // today: the daily email's
    const res = await GET(bfReq("backfill=preview"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      preview: true,
      wouldAsk: { total: 2, byAirport: { JFK: 1, EWR: 1 } },
      skipped: { tooRecent: 1 },
    });
    expect(JSON.stringify(body)).not.toContain("@");
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.review_emails).toEqual([]);
  });

  it("will not send without REVIEW_BACKFILL_ENABLED", async () => {
    booking({ check_out: "2026-07-15T10:00:00" });
    const res = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
    expect(await res.json()).toEqual({ ok: true, disabled: true, backfill: true });
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("rejects a malformed run: bad mode, stale or future campaign, bad limit", async () => {
    process.env.REVIEW_BACKFILL_ENABLED = "true";
    for (const q of [
      "backfill=yes",
      "backfill=send&limit=5",
      "backfill=send&campaign=2026-09-01&limit=5",
      "backfill=send&campaign=2026-10-10&limit=5",
      "backfill=send&campaign=2026-10-09",
      "backfill=send&campaign=2026-10-09&limit=0",
      "backfill=send&campaign=2026-10-09&limit=41",
    ]) {
      expect((await GET(bfReq(q))).status, q).toBe(400);
    }
    // One campaign date serves every batch for weeks: up to 30 days back is fine.
    expect((await GET(bfReq("backfill=send&campaign=2026-09-15&limit=5"))).status).toBe(200);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("sends up to the limit, freshest trips first, then never re-asks", async () => {
    process.env.REVIEW_BACKFILL_ENABLED = "true";
    const older = booking({ check_out: "2026-05-01T10:00:00" });
    const newer = booking({ check_out: "2026-09-01T10:00:00" });
    const first = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=1"));
    expect(await first.json()).toMatchObject({ ok: true, backfill: true, sent: 1, backfillCandidates: 2 });
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(resendSend.mock.calls[0][1]).toEqual({ idempotencyKey: `post-trip-review/${newer.id}/backfill/2026-10-09` });
    expect(resendSend.mock.calls[0][0].subject).toBe("How was Jet Parking JFK in September 2026?");
    expect(db.tables.review_emails).toMatchObject([{ booking_id: newer.id, kind: "backfill", status: "sent" }]);

    await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
    expect(resendSend).toHaveBeenCalledTimes(2);
    expect(resendSend.mock.calls[1][1]).toEqual({ idempotencyKey: `post-trip-review/${older.id}/backfill/2026-10-09` });

    const third = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
    expect(await third.json()).toMatchObject({ ok: true, sent: 0, backfillCandidates: 0 });
    expect(resendSend).toHaveBeenCalledTimes(2);
  });

  it("reads the whole year in pages under PostgREST's 1,000-row cap; refuses past its own cap; fails closed on a read error", async () => {
    db.maxRows = 1000; // the server-side truncation a single wide range would hit
    try {
      for (let i = 0; i < 1001; i++) booking({ check_out: "2026-07-15T10:00:00" });
      const res = await GET(bfReq("backfill=preview"));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, preview: true, scanned: 1001, wouldAsk: { total: 1001 } });

      db.failOnce("bookings", "select", "connection reset");
      const failed = await GET(bfReq("backfill=preview"));
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({ ok: false, error: expect.stringContaining("backfill bookings read failed") });

      for (let i = 0; i < 9000; i++) booking({ check_out: "2026-07-15T10:00:00" }); // 10,001 > BACKFILL_ROW_CAP
      const capped = await GET(bfReq("backfill=preview"));
      expect(capped.status).toBe(500);
      expect(await capped.json()).toMatchObject({ ok: false, error: expect.stringContaining("exceeds 10000 rows") });
      expect(resendSend).not.toHaveBeenCalled();
    } finally {
      db.maxRows = null;
    }
    // 10,001 rows through the fake: ~2 s alone, but past the 10 s default when the
    // whole suite runs in parallel (failed once under load, Nov 11 2026).
  }, 30_000);

  it("asks a pre-snapshot-era GUEST checkout through its customer record; a signed-in account's and a later one without a snapshot are skipped", async () => {
    booking({ check_out: "2026-05-01T10:00:00", stripe_payment_intent_id: "pi_old", created_at: "2026-05-01T12:00:00+00:00" });
    const account = booking({ check_out: "2026-06-01T10:00:00", stripe_payment_intent_id: "pi_acct", created_at: "2026-06-01T12:00:00+00:00" });
    const row = db.tables.customers.find((c) => c.id === account.customer_id);
    if (row) row.user_id = "user-1"; // the pre-rework handler attached a signed-in booking to the ACCOUNT's row
    booking({ check_out: "2026-09-01T10:00:00", stripe_payment_intent_id: "pi_new", created_at: "2026-09-01T12:00:00+00:00" });
    const res = await GET(bfReq("backfill=preview"));
    expect(await res.json()).toMatchObject({
      ok: true,
      wouldAsk: { total: 1, byCheckoutMonth: { "2026-05": 1 } },
      viaCustomerRecord: 1,
      legacyAccountHolder: 1,
      noGuestSnapshot: 1,
    });
  });

  it("stops on Resend's daily quota, parks the row, and re-sends it first on the next run", async () => {
    process.env.REVIEW_BACKFILL_ENABLED = "true";
    const a = booking({ check_out: "2026-09-01T10:00:00" });
    booking({ check_out: "2026-08-01T10:00:00" });
    booking({ check_out: "2026-07-01T10:00:00" });
    resendSend.mockResolvedValueOnce({ data: null, error: { message: "quota", statusCode: 429, name: "daily_quota_exceeded" } });
    const first = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
    expect(await first.json()).toMatchObject({ stoppedEarly: "quota", sent: 0, remaining: 3 }); // 2 not reached + 1 parked
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(db.tables.review_emails).toMatchObject([{ booking_id: a.id, kind: "backfill", status: "retry" }]);

    const second = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
    expect(await second.json()).toMatchObject({ ok: true, sent: 3, retrying: 1, remaining: 0 });
    expect(resendSend).toHaveBeenCalledTimes(4);
    expect(resendSend.mock.calls[1][1]).toEqual({ idempotencyKey: `post-trip-review/${a.id}/backfill/2026-10-09` });
    expect(db.tables.review_emails).toHaveLength(3);
    expect(db.tables.review_emails.every((r) => r.status === "sent")).toBe(true);
  });

  it("a single rate limit on the last candidate still counts as remaining", async () => {
    process.env.REVIEW_BACKFILL_ENABLED = "true";
    booking({ check_out: "2026-09-01T10:00:00" });
    booking({ check_out: "2026-08-01T10:00:00" });
    resendSend
      .mockResolvedValueOnce({ data: { id: "e1" }, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "rate limited", statusCode: 429, name: "rate_limit_exceeded" } });
    const res = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
    expect(await res.json()).toMatchObject({ ok: true, sent: 1, stoppedEarly: null, remaining: 1 });
  });

  it("a failed claim still counts as remaining; two in a row stop the run", async () => {
    process.env.REVIEW_BACKFILL_ENABLED = "true";
    booking({ check_out: "2026-09-01T10:00:00" });
    booking({ check_out: "2026-08-01T10:00:00" });
    booking({ check_out: "2026-07-01T10:00:00" });
    db.failAlways("review_emails", "insert", "new row violates check constraint", "23514"); // migration 044 not applied
    try {
      const res = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
      expect(await res.json()).toMatchObject({ ok: false, stoppedEarly: "claim", claimFailed: 2, sent: 0, remaining: 3 });
      expect(resendSend).not.toHaveBeenCalled();
    } finally {
      db.clearFailures();
    }
  });

  it("a legacy guest-checkout send uses the generic greeting (the row's first name may be another guest's)", async () => {
    process.env.REVIEW_BACKFILL_ENABLED = "true";
    booking({ check_out: "2026-05-01T10:00:00", stripe_payment_intent_id: "pi_old", created_at: "2026-05-01T12:00:00+00:00" });
    const res = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=5"));
    expect(await res.json()).toMatchObject({ ok: true, sent: 1, viaCustomerRecord: 1 });
    expect(resendSend.mock.calls[0][0].text).toMatch(/^Hi,/m);
    expect(resendSend.mock.calls[0][0].text).not.toContain("Hi Sam");
  });

  it("alarms when a parked backfill row can never be re-sent", async () => {
    vi.mocked(Sentry.captureMessage).mockClear();
    db.tables.review_emails.push({ id: "led-x", booking_id: "00000000-0000-4000-8000-eeeeeeeeeeee", kind: "backfill", status: "retry", sent_at: null, email: "gone@example.com", livemode: true });
    // A staging run's parked row (livemode false) is not this deployment's: no alarm, no count.
    db.tables.review_emails.push({ id: "led-y", booking_id: "00000000-0000-4000-8000-dddddddddddd", kind: "backfill", status: "retry", sent_at: null, email: "test@example.com", livemode: false });
    booking({ check_out: "2026-07-15T10:00:00" });
    const res = await GET(bfReq("backfill=preview"));
    expect(await res.json()).toMatchObject({ ok: true, wouldAsk: { total: 1 }, skipped: { retryExpired: 1 } });
    const messages = vi.mocked(Sentry.captureMessage).mock.calls.map((c) => String(c[0]));
    expect(messages.some((m) => /parked backfill email/.test(m))).toBe(true);
  });

  it("reaching the batch limit is reported as remaining, not alarmed as a deferral", async () => {
    process.env.REVIEW_BACKFILL_ENABLED = "true";
    vi.mocked(Sentry.captureMessage).mockClear();
    booking({ check_out: "2026-09-01T10:00:00" });
    booking({ check_out: "2026-08-01T10:00:00" });
    const res = await GET(bfReq("backfill=send&campaign=2026-10-09&limit=1"));
    expect(await res.json()).toMatchObject({ ok: true, sent: 1, remaining: 1 });
    const messages = vi.mocked(Sentry.captureMessage).mock.calls.map((c) => String(c[0]));
    expect(messages.filter((m) => /deferred|capped/.test(m))).toEqual([]);
  });

  it("the daily run still works with backfill rows in the ledger", async () => {
    const past = booking({ check_out: "2026-06-01T10:00:00" });
    db.tables.review_emails.push({ id: "led-b", booking_id: past.id, kind: "backfill", status: "sent", sent_at: "2026-10-01T23:00:00Z" });
    booking(); // due today
    const res = await GET(req());
    expect(await res.json()).toMatchObject({ ok: true, sent: 1 });
  });
});

describe("post-trip-review: budget re-check, segments and earlier trips", () => {
  it("re-checks the budget before each send", async () => {
    booking(); booking(); booking();
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    db.tables.checkout_recovery_emails = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, send_started_at: recent }));
    resendSend.mockImplementationOnce(async () => {
      db.tables.trip_emails = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, send_started_at: recent }));
      return { data: { id: "email_1" }, error: null };
    });
    const body = await (await GET(req())).json();
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ sent: 1, deferredToNextRun: 2 });
  });
  it("a budget re-check that fails mid-run stops sending, 500", async () => {
    booking(); booking(); booking();
    resendSend.mockImplementationOnce(async () => {
      db.failOnce("checkout_recovery_emails", "select", "boom");
      return { data: { id: "email_1" }, error: null };
    });
    const res = await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ stoppedEarly: "budget_read" });
  });

  it("a run past its deadline makes no budget read (a failing read would 500)", async () => {
    booking(); booking(); booking();
    resendSend.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(Date.now() + 40_000));
      db.failOnce("checkout_recovery_emails", "select", "boom");
      return { data: { id: "email_1" }, error: null };
    });
    const res = await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sent: 1, deferredToNextRun: 2, stoppedEarly: null, budgetClosedMidRun: false });
  });
});
