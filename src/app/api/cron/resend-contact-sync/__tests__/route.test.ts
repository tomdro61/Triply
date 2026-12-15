import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

const { db, contacts, captureMessage } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return {
    db: new FakeSupabase(),
    contacts: { update: vi.fn(), create: vi.fn(), get: vi.fn(), segments: { add: vi.fn(), remove: vi.fn() } },
    captureMessage: vi.fn(),
  };
});

vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));
vi.mock("@/lib/resend/client", () => ({
  resend: { contacts, emails: { send: vi.fn() } },
  FROM_EMAIL: "Triply <bookings@triplypro.com>",
}));
vi.mock("@sentry/nextjs", () => ({
  captureMessage,
  captureException: vi.fn(),
  withScope: (fn: (scope: unknown) => void) =>
    fn({ setFingerprint: vi.fn(), setTag: vi.fn(), setContext: vi.fn(), setLevel: vi.fn(), setExtras: vi.fn() }),
  flush: vi.fn().mockResolvedValue(true),
}));

import { GET } from "../route";

const CRON_SECRET = process.env.CRON_SECRET as string;
const SAVED_STRIPE_KEY = process.env.STRIPE_SECRET_KEY;
const NOW = new Date("2026-12-15T15:20:00Z");

function req(auth: string | null = `Bearer ${CRON_SECRET}`) {
  return new NextRequest("https://www.triplypro.com/api/cron/resend-contact-sync", {
    headers: auth ? { authorization: auth } : {},
  });
}

let n = 0;
function booking(o: Record<string, unknown> = {}, email?: string) {
  n++;
  const customerId = `cust-${n}`;
  db.tables.customers.push({ id: customerId, email: email ?? `guest${n}@example.com`, first_name: "Sam", last_name: "Lee" });
  const row = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    customer_id: customerId,
    status: "confirmed",
    cancel_state: null,
    check_in: "2026-12-20T10:00:00",
    check_out: "2026-12-24T18:00:00",
    created_at: "2026-12-15T12:00:00Z",
    location_name: "Jet Parking",
    location_address: null,
    airport_code: "EWR",
    reslab_location_id: 10,
    direct_lot_id: null,
    location_timezone: "America/New_York",
    livemode: true,
    stripe_payment_intent_id: null,
    reslab_reservation_number: `RL${n}`,
    ...o,
  };
  db.tables.bookings.push(row);
  return row;
}

/** A booking synced by an earlier run (its ledger row). */
function syncedRow(bookingId: string, email: string, o: Record<string, unknown> = {}) {
  db.tables.resend_contact_syncs.push({
    booking_id: bookingId,
    email,
    status: "synced",
    segment_id: "seg-ewr",
    attempts: 1,
    last_error: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    synced_at: "2026-12-01T00:00:00Z",
    unsubscribe_pushed_at: null,
    withdrawn_at: null,
    ...o,
  });
}

/** An older booking (outside the 72 h sync window) in a given state. */
function oldBooking(o: Record<string, unknown> = {}, email?: string) {
  return booking({ created_at: "2026-11-01T12:00:00Z", updated_at: "2026-12-14T12:00:00Z", ...o }, email);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db.clearFailures();
  db.tables = {
    pending_bookings: [],
    bookings: [],
    customers: [],
    resend_contact_syncs: [],
    trip_email_optouts: [],
    review_email_optouts: [],
    checkout_recovery_optouts: [],
    newsletter_subscribers: [],
    booking_waitlist: [],
    disputes: [],
  };
  captureMessage.mockReset();
  contacts.update.mockReset().mockResolvedValue({ data: { id: "c1" }, error: null });
  contacts.create.mockReset().mockResolvedValue({ data: { id: "c1" }, error: null });
  contacts.segments.add.mockReset().mockResolvedValue({ data: { id: "s" }, error: null });
  contacts.segments.remove.mockReset().mockResolvedValue({ data: { id: "s", deleted: true }, error: null });
  process.env.RESEND_CONTACT_SYNC_ENABLED = "true";
  process.env.RESEND_SEGMENT_EWR = "seg-ewr";
  process.env.RESEND_SEGMENT_LAX = "seg-lax";
  process.env.RESEND_SEGMENT_GENERAL = "seg-general";
  process.env.STRIPE_SECRET_KEY = "sk_live_dummy_for_unit_tests";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.RESEND_CONTACT_SYNC_ENABLED;
  delete process.env.RESEND_SEGMENT_EWR;
  delete process.env.RESEND_SEGMENT_LAX;
  delete process.env.RESEND_SEGMENT_GENERAL;
  process.env.STRIPE_SECRET_KEY = SAVED_STRIPE_KEY;
});

describe("GET /api/cron/resend-contact-sync", () => {
  it("refuses without the cron secret", async () => {
    expect((await GET(req("Bearer nope"))).status).toBe(401);
  });

  it("does nothing unless enabled", async () => {
    delete process.env.RESEND_CONTACT_SYNC_ENABLED;
    booking();
    expect(await (await GET(req())).json()).toEqual({ ok: true, disabled: true });
    expect(contacts.update).not.toHaveBeenCalled();
  });

  it("503 when a segment id is missing", async () => {
    delete process.env.RESEND_SEGMENT_GENERAL;
    booking();
    expect((await GET(req())).status).toBe(503);
    expect(contacts.update).not.toHaveBeenCalled();
  });

  it("syncs each live paid booking's guest to its airport's segment, once", async () => {
    const ewr = booking({ stripe_payment_intent_id: "pi_1" });
    db.tables.pending_bookings.push({ stripe_payment_intent_id: "pi_1", customer: { email: "Guest@Example.com", firstName: "Ana", lastName: "Diaz" } });
    booking({ airport_code: "LAX", location_timezone: "America/Los_Angeles" });
    booking({ airport_code: "JFK" });
    booking({ livemode: false });
    booking({ status: "cancelled" });

    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ ok: true, synced: 3, bySegment: { ewr: 1, lax: 1, general: 1 } });
    expect(contacts.update).toHaveBeenCalledWith({
      email: "guest@example.com",
      firstName: "Ana",
      lastName: "Diaz",
      properties: { airport_code: "EWR", last_checkin: "2026-12-20", last_checkout: "2026-12-24" },
    });
    const segmentsUsed = contacts.segments.add.mock.calls.map((c) => c[0].segmentId).sort();
    expect(segmentsUsed).toEqual(["seg-ewr", "seg-general", "seg-lax"]);
    expect(db.tables.resend_contact_syncs.find((r) => r.booking_id === ewr.id)).toMatchObject({
      status: "synced",
      email: "guest@example.com",
      segment_id: "seg-ewr",
      attempts: 1,
    });

    await GET(req());
    expect(contacts.update).toHaveBeenCalledTimes(3);
  });

  it("a test-key deployment is a dry run: counts only, no Resend call, no ledger write", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy_for_unit_tests";
    booking();
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ ok: true, dryRun: true, contacts: 1 });
    expect(contacts.update).not.toHaveBeenCalled();
    expect(db.tables.resend_contact_syncs).toEqual([]);
  });

  it("skips opted-out addresses and disputed bookings", async () => {
    booking({}, "out@example.com");
    const d = booking();
    db.tables.newsletter_subscribers.push({ email: "out@example.com", unsubscribed_at: "2026-12-01T00:00:00Z" });
    db.tables.disputes.push({ stripe_dispute_id: "dp_1", booking_id: d.id });
    const body = await (await GET(req())).json();
    expect(body.skipped).toMatchObject({ optedOut: 1, disputed: 1 });
    expect(contacts.update).not.toHaveBeenCalled();
  });

  it("a transient Resend fault is parked for the next run", async () => {
    const b = booking();
    contacts.update.mockResolvedValueOnce({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
    await GET(req());
    expect(db.tables.resend_contact_syncs).toMatchObject([{ booking_id: b.id, status: "retry", attempts: 1 }]);
    await GET(req());
    expect(db.tables.resend_contact_syncs).toMatchObject([{ booking_id: b.id, status: "synced", attempts: 2 }]);
  });

  it("two identical rejections stop the run and park both (a setup fault, not two bad contacts)", async () => {
    booking();
    booking();
    booking();
    contacts.update.mockResolvedValue({ data: null, error: { message: "unknown property", statusCode: 422, name: "validation_error" } });
    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(body).toMatchObject({ stoppedEarly: "systematic_rejection", synced: 0, failed: 0, retry: 2, deferredToNextRun: 1 });
    expect(db.tables.resend_contact_syncs.map((r) => r.status)).toEqual(["retry", "retry"]);
  });

  it("a 401 stops the run without touching the ledger", async () => {
    booking();
    contacts.update.mockResolvedValue({ data: null, error: { message: "bad key", statusCode: 401, name: "invalid_api_key" } });
    const body = await (await GET(req())).json();
    expect(body.stoppedEarly).toBe("config");
    expect(db.tables.resend_contact_syncs).toEqual([]);
  });

  it("an opt-out list that cannot be read: 500, nothing pushed, no ledger rows", async () => {
    booking();
    db.failAlways("newsletter_subscribers", "select", "boom");
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(contacts.update).not.toHaveBeenCalled();
    expect(contacts.create).not.toHaveBeenCalled();
    expect(contacts.segments.remove).not.toHaveBeenCalled();
    expect(db.tables.resend_contact_syncs).toEqual([]);
  });

  it("a stop caused by our own setup (two identical rejections) uses up no attempt", async () => {
    booking();
    booking();
    contacts.update.mockResolvedValue({ data: null, error: { message: "unknown property", statusCode: 422, name: "validation_error" } });
    await GET(req());
    expect(db.tables.resend_contact_syncs.map((r) => [r.status, r.attempts])).toEqual([
      ["retry", 0],
      ["retry", 0],
    ]);
  });

  it("alarms (error) when a booking has used every attempt", async () => {
    const b = booking();
    db.tables.resend_contact_syncs.push({ booking_id: b.id, email: "x@example.com", status: "retry", attempts: 5 });
    const body = await (await GET(req())).json();
    expect(body.skipped.outOfAttempts).toBe(1);
    expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining("used every sync attempt"), "error");
    expect(contacts.update).not.toHaveBeenCalled();
  });

  describe("clean-up: opt-outs and cancellations reach Resend", () => {
    it("an address that opted out (any list) is unsubscribed in Resend, once", async () => {
      const b = oldBooking({}, "out@example.com");
      syncedRow(b.id, "out@example.com");
      db.tables.review_email_optouts.push({ email: "out@example.com" });
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ unsubscribed: 1, cleanupPlanned: { unsubscribe: 1 } });
      expect(contacts.update).toHaveBeenCalledWith({ email: "out@example.com", unsubscribed: true });
      expect(db.tables.resend_contact_syncs[0].unsubscribe_pushed_at).toEqual(expect.any(String));

      await GET(req());
      expect(contacts.update).toHaveBeenCalledTimes(1);
    });

    it("a Stripe dispute on a synced booking unsubscribes the address", async () => {
      const b = oldBooking({}, "chargeback@example.com");
      syncedRow(b.id, "chargeback@example.com");
      db.tables.disputes.push({ stripe_dispute_id: "dp_1", booking_id: b.id });
      await GET(req());
      expect(contacts.update).toHaveBeenCalledWith({ email: "chargeback@example.com", unsubscribed: true });
    });

    it("every synced booking cancelled: taken out of our three segments (not unsubscribed), once", async () => {
      const b = oldBooking({ status: "cancelled" }, "cancel@example.com");
      syncedRow(b.id, "cancel@example.com");
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ removedFromSegments: 1 });
      expect(contacts.segments.remove.mock.calls.map((c) => c[0])).toEqual([
        { email: "cancel@example.com", segmentId: "seg-ewr" },
        { email: "cancel@example.com", segmentId: "seg-lax" },
        { email: "cancel@example.com", segmentId: "seg-general" },
      ]);
      expect(contacts.update).not.toHaveBeenCalled();
      expect(db.tables.resend_contact_syncs[0].withdrawn_at).toEqual(expect.any(String));

      await GET(req());
      expect(contacts.segments.remove).toHaveBeenCalledTimes(3);
    });

    it("a refund on one booking of an address with another valid one: the contact stays", async () => {
      const gone = oldBooking({ status: "refunded" }, "two@example.com");
      const kept = oldBooking({}, "two@example.com");
      syncedRow(gone.id, "two@example.com");
      syncedRow(kept.id, "two@example.com");
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ withdrawnOnly: 1, removedFromSegments: 0 });
      expect(contacts.segments.remove).not.toHaveBeenCalled();
      expect(db.tables.resend_contact_syncs.find((r) => r.booking_id === gone.id)?.withdrawn_at).toEqual(expect.any(String));
      expect(db.tables.resend_contact_syncs.find((r) => r.booking_id === kept.id)?.withdrawn_at).toBeNull();
    });

    it("a failed Resend push is not stamped (pushed again next run)", async () => {
      const b = oldBooking({}, "out@example.com");
      syncedRow(b.id, "out@example.com");
      db.tables.trip_email_optouts.push({ email: "out@example.com" });
      contacts.update.mockResolvedValueOnce({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
      await GET(req());
      expect(db.tables.resend_contact_syncs[0].unsubscribe_pushed_at).toBeNull();
      await GET(req());
      expect(contacts.update).toHaveBeenCalledTimes(2);
      expect(db.tables.resend_contact_syncs[0].unsubscribe_pushed_at).toEqual(expect.any(String));
    });

    it("a clean-up read that fails pushes nothing (fail closed)", async () => {
      const b = oldBooking({}, "out@example.com");
      syncedRow(b.id, "out@example.com");
      db.tables.review_email_optouts.push({ email: "out@example.com" });
      db.failAlways("disputes", "select", "boom");
      const res = await GET(req());
      expect(res.status).toBe(500);
      expect(contacts.update).not.toHaveBeenCalled();
      expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining("nothing was pushed"), "error");
    });

    it("a staging run only reports the clean-up", async () => {
      process.env.STRIPE_SECRET_KEY = "sk_test_dummy_for_unit_tests";
      const b = oldBooking({}, "out@example.com");
      syncedRow(b.id, "out@example.com");
      db.tables.review_email_optouts.push({ email: "out@example.com" });
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ dryRun: true, cleanupPlanned: { unsubscribe: 1 } });
      expect(contacts.update).not.toHaveBeenCalled();
      expect(db.tables.resend_contact_syncs[0].unsubscribe_pushed_at).toBeNull();
    });
  });
});
