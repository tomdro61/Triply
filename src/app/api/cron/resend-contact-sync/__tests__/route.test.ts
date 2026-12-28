import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

const { db, contacts, captureMessage } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return {
    db: new FakeSupabase(),
    contacts: { update: vi.fn(), create: vi.fn(), get: vi.fn(), list: vi.fn(), segments: { add: vi.fn(), remove: vi.fn() } },
    captureMessage: vi.fn(),
  };
});

vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));
const { sleep } = vi.hoisted(() => ({ sleep: vi.fn<(ms: number) => Promise<void>>(async () => {}) }));
vi.mock("@/lib/trip-emails/sleep", () => ({ sleep }));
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
  // A signed-in account (user_id set): the guest snapshot's address wins.
  db.tables.customers.push({ id: customerId, email: email ?? `guest${n}@example.com`, first_name: "Sam", last_name: "Lee", user_id: `user-${n}` });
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
  contacts.list.mockReset().mockResolvedValue({ data: { has_more: false, data: [] }, error: null });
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

  it("copies Resend's unsubscribes into trip_email_optouts (source resend), new addresses only", async () => {
    db.tables.trip_email_optouts.push({ email: "known@example.com", source: "unsubscribe_link" });
    contacts.list.mockResolvedValueOnce({
      data: {
        has_more: false,
        data: [
          { id: "c1", email: "Gone@Example.com", unsubscribed: true },
          { id: "c2", email: "known@example.com", unsubscribed: true },
          { id: "c3", email: "here@example.com", unsubscribed: false },
        ],
      },
      error: null,
    });
    const body = await (await GET(req())).json();
    expect(body.unsubscribeCopy).toMatchObject({ seen: 2, complete: true, failed: false });
    expect(db.tables.trip_email_optouts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: "known@example.com", source: "unsubscribe_link" }),
        expect.objectContaining({ email: "gone@example.com", source: "resend" }),
      ])
    );
    expect(db.tables.trip_email_optouts).toHaveLength(2);
  });

  it("does not copy back contacts WE unsubscribed (a dispute or a newsletter unsubscribe pushed by the clean-up)", async () => {
    db.tables.resend_contact_syncs.push({ booking_id: "b-pushed", email: "disputed@example.com", status: "synced", unsubscribe_pushed_at: new Date().toISOString() });
    contacts.list.mockResolvedValueOnce({
      data: {
        has_more: false,
        data: [
          { id: "c1", email: "disputed@example.com", unsubscribed: true },
          { id: "c2", email: "broadcast@example.com", unsubscribed: true },
        ],
      },
      error: null,
    });
    const body = await (await GET(req())).json();
    expect(body.unsubscribeCopy).toMatchObject({ seen: 2, ours: 1, copied: 1 });
    expect(db.tables.trip_email_optouts.map((r) => r.email)).toEqual(["broadcast@example.com"]);
  });

  it("a failed unsubscribe copy is alarmed and the run goes on (500 at the end)", async () => {
    booking();
    contacts.list.mockResolvedValueOnce({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
    const res = await GET(req());
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(body).toMatchObject({ synced: 1, unsubscribeCopy: { failed: true } });
  });

  it("a transient Resend fault is parked for the next run", async () => {
    const b = booking();
    contacts.update.mockResolvedValueOnce({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
    await GET(req());
    // A retried attempt records no segment: its membership is unknown.
    expect(db.tables.resend_contact_syncs).toMatchObject([{ booking_id: b.id, status: "retry", attempts: 1, segment_id: null }]);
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
    db.failAlways("email_optouts", "select", "boom");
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

    it("every synced booking cancelled: taken out of the segment it was recorded in (not unsubscribed), once", async () => {
      const b = oldBooking({ status: "cancelled" }, "cancel@example.com");
      syncedRow(b.id, "cancel@example.com");
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ removedFromSegments: 1 });
      expect(contacts.segments.remove.mock.calls.map((c) => c[0])).toEqual([{ email: "cancel@example.com", segmentId: "seg-ewr" }]);
      expect(contacts.update).not.toHaveBeenCalled();
      expect(db.tables.resend_contact_syncs[0].withdrawn_at).toEqual(expect.any(String));

      await GET(req());
      expect(contacts.segments.remove).toHaveBeenCalledTimes(1);
    });

    it("no segment recorded on the row: all three of ours, to be sure", async () => {
      const b = oldBooking({ status: "cancelled" }, "noseg@example.com");
      syncedRow(b.id, "noseg@example.com");
      db.tables.resend_contact_syncs[0].segment_id = null;
      await GET(req());
      expect(contacts.segments.remove.mock.calls.map((c) => c[0].segmentId)).toEqual(["seg-ewr", "seg-lax", "seg-general"]);
    });

    it("a row parked as retry or failed is still cleaned up: segment added, removal failed, then the guest opts out", async () => {
      const b = oldBooking({}, "half@example.com");
      syncedRow(b.id, "half@example.com");
      db.tables.resend_contact_syncs[0].status = "failed";
      db.tables.review_email_optouts.push({ email: "half@example.com" });
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ unsubscribed: 1 });
      expect(contacts.update).toHaveBeenCalledWith({ email: "half@example.com", unsubscribed: true });
      expect(db.tables.resend_contact_syncs[0].unsubscribe_pushed_at).toEqual(expect.any(String));
    });

    it("a booking older than 24 months (CASL implied consent): the contact leaves our segments, still subscribed", async () => {
      const b = oldBooking({ created_at: "2024-11-01T12:00:00Z", status: "completed" }, "old@example.com");
      syncedRow(b.id, "old@example.com");
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ removedFromSegments: 1 });
      expect(contacts.segments.remove.mock.calls.map((c) => c[0].segmentId)).toEqual(["seg-ewr"]);
      expect(contacts.update).not.toHaveBeenCalledWith(expect.objectContaining({ unsubscribed: true }));
    });

    it("an address with a dispute on ANY of its bookings is unsubscribed in Resend", async () => {
      const disputedOld = oldBooking({ stripe_payment_intent_id: "pi_dsp" }, "dsp@example.com");
      const fresh = oldBooking({}, "dsp@example.com");
      syncedRow(fresh.id, "dsp@example.com");
      db.tables.disputes.push({ stripe_dispute_id: "dp_9", booking_id: disputedOld.id, payment_intent_id: "pi_dsp" });
      await GET(req());
      expect(contacts.update).toHaveBeenCalledWith({ email: "dsp@example.com", unsubscribed: true });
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

    it("a clean-up read that fails skips the clean-up only (fail closed): nothing is pushed, the sync still runs, 500 + alarm", async () => {
      const b = oldBooking({}, "out@example.com");
      syncedRow(b.id, "out@example.com");
      db.tables.review_email_optouts.push({ email: "out@example.com" });
      booking({}, "new@example.com"); // a fresh booking for the sync
      db.failOnce("resend_contact_sync_optout_pending", "select", "boom");
      const res = await GET(req());
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toMatchObject({ synced: 1, unsubscribed: 0, cleanupPlanned: { readFailed: true } });
      expect(contacts.update).not.toHaveBeenCalledWith({ email: "out@example.com", unsubscribed: true });
      expect(contacts.update).toHaveBeenCalledWith(expect.objectContaining({ email: "new@example.com" }));
      expect(db.tables.resend_contact_syncs.find((r) => r.email === "out@example.com")?.unsubscribe_pushed_at).toBeNull();
      expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining("clean-up read failed"), "error");
    });

    it("the opt-out push reads ONE view of pending rows, not every opted-out address", async () => {
      // 3,000 opt-outs on record, one of them a synced contact not yet pushed.
      for (let i = 0; i < 3_000; i++) db.tables.review_email_optouts.push({ email: `x${i}@example.com` });
      const b = oldBooking({}, "x7@example.com");
      syncedRow(b.id, "x7@example.com");
      db.tables.newsletter_subscribers.push({ id: "n1", email: " Upper@Example.com ", unsubscribed_at: "2026-12-01T00:00:00Z" });
      const u = oldBooking({}, "upper@example.com");
      syncedRow(u.id, "upper@example.com");
      const from = vi.spyOn(db, "from");
      const body = await (await GET(req())).json();
      const tables = from.mock.calls.map((c) => c[0]);
      from.mockRestore();
      expect(body).toMatchObject({ unsubscribed: 2 });
      expect(tables.filter((t) => t === "resend_contact_sync_optout_pending")).toHaveLength(1);
      // The opt-out lists themselves are never read by the clean-up.
      expect(tables).not.toContain("review_email_optouts");
    });

    it("reads only the small sets: 12,000 valid synced rows (past the old 10,000 cap) and the run still works", async () => {
      for (let i = 0; i < 12_000; i++) syncedRow(`valid-${i}`, `valid${i}@example.com`);
      const out = oldBooking({}, "out@example.com");
      syncedRow(out.id, "out@example.com");
      db.tables.newsletter_subscribers.push({ email: "out@example.com", unsubscribed_at: "2026-12-10T00:00:00Z" });
      const gone = oldBooking({ status: "cancelled" }, "gone@example.com");
      syncedRow(gone.id, "gone@example.com");

      const from = vi.spyOn(db, "from");
      const rowsRead: number[] = [];
      const realFrom = (Object.getPrototypeOf(db) as typeof db).from;
      from.mockImplementation((table: string) => {
        const q = realFrom.call(db, table);
        if (table !== "resend_contact_syncs" && table !== "resend_contact_sync_optout_pending") return q;
        // Count what each ledger read hands back.
        type Then = (ok: (r: { data: unknown }) => unknown, ko?: (e: unknown) => unknown) => Promise<unknown>;
        const then = (q.then as unknown as Then).bind(q);
        (q as unknown as { then: Then }).then = (ok, ko) =>
          then((r) => {
            if (Array.isArray(r.data)) rowsRead.push(r.data.length);
            return ok(r);
          }, ko);
        return q;
      });
      const res = await GET(req());
      from.mockRestore();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ unsubscribed: 1, removedFromSegments: 1 });
      // Every ledger read was tiny; nothing close to the 12,000 rows.
      expect(rowsRead.length).toBeGreaterThanOrEqual(3); // opt-out view, withdrawn join, siblings
      expect(Math.max(...rowsRead)).toBeLessThanOrEqual(2);
    });

    it("an old cancelled booking never stamped is NOT 'another valid booking' (statuses, not a 180-day window)", async () => {
      const recent = oldBooking({ status: "refunded" }, "two@example.com");
      const ancient = booking({ status: "cancelled", created_at: "2025-01-01T12:00:00Z", updated_at: "2025-02-01T12:00:00Z" }, "two@example.com");
      syncedRow(recent.id, "two@example.com");
      syncedRow(ancient.id, "two@example.com", { created_at: "2025-01-01T12:00:00Z" });
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ removedFromSegments: 1, withdrawnOnly: 0 });
      expect(db.tables.resend_contact_syncs.every((r) => typeof r.withdrawn_at === "string")).toBe(true);
    });

    it("a booking still confirmed a year on keeps the contact, however old it is", async () => {
      const gone = oldBooking({ status: "cancelled" }, "loyal@example.com");
      const old = booking({ created_at: "2025-01-01T12:00:00Z", updated_at: "2025-01-01T12:00:00Z" }, "loyal@example.com");
      syncedRow(gone.id, "loyal@example.com");
      syncedRow(old.id, "loyal@example.com", { created_at: "2025-01-01T12:00:00Z" });
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ withdrawnOnly: 1, removedFromSegments: 0 });
      expect(contacts.segments.remove).not.toHaveBeenCalled();
    });

    it("a PERMANENT Resend rejection is parked (cleanup_failed_at), alarmed once, never retried, and does not count toward the 3-in-a-row stop", async () => {
      const emails = ["r1@example.com", "r2@example.com", "r3@example.com", "ok@example.com"];
      for (const e of emails) {
        const b = oldBooking({}, e);
        syncedRow(b.id, e);
        db.tables.review_email_optouts.push({ email: e });
      }
      contacts.update.mockImplementation(async (o: { email: string }) =>
        o.email === "ok@example.com"
          ? { data: { id: "c" }, error: null }
          : { data: null, error: { message: "Invalid contact", statusCode: 422, name: "validation_error" } }
      );
      const res = await GET(req());
      const body = await res.json();
      expect(body).toMatchObject({ cleanupRejected: 3, unsubscribed: 1, cleanupFailed: 0 });
      expect(body.stoppedEarly).toBeNull();
      const byEmail = (e: string) => db.tables.resend_contact_syncs.find((r) => r.email === e);
      for (const e of emails.slice(0, 3)) {
        expect(byEmail(e)?.cleanup_failed_at).toEqual(expect.any(String));
        expect(byEmail(e)?.cleanup_error).toContain("Invalid contact");
        expect(byEmail(e)?.unsubscribe_pushed_at).toBeNull();
      }
      expect(byEmail("ok@example.com")?.unsubscribe_pushed_at).toEqual(expect.any(String));
      const rejected = () => captureMessage.mock.calls.filter((c) => String(c[0]).includes("permanently rejected"));
      expect(rejected()).toHaveLength(3);
      expect(rejected()[0][1]).toBe("error");

      // Next run: parked rows are not picked up again — no call, no new alarm.
      contacts.update.mockClear();
      captureMessage.mockClear();
      await GET(req());
      expect(contacts.update).not.toHaveBeenCalled();
      expect(rejected()).toHaveLength(0);
    });

    it("transient faults still stop the clean-up after three in a row", async () => {
      for (const e of ["t1@example.com", "t2@example.com", "t3@example.com", "t4@example.com"]) {
        const b = oldBooking({}, e);
        syncedRow(b.id, e);
        db.tables.review_email_optouts.push({ email: e });
      }
      contacts.update.mockResolvedValue({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
      const body = await (await GET(req())).json();
      expect(body).toMatchObject({ cleanupFailed: 3, cleanupDeferred: 1, stoppedEarly: "resend_unreachable" });
      expect(db.tables.resend_contact_syncs.every((r) => r.cleanup_failed_at == null)).toBe(true);
    });

    it("an address the Resend SDK can't put in a URL is never sent to Resend's contact path: not stamped as pushed, parked and alarmed", async () => {
      const b = oldBooking({}, "a#b@example.com");
      syncedRow(b.id, "a#b@example.com");
      db.tables.trip_email_optouts.push({ email: "a#b@example.com" });
      // Were the call made, the mangled path would 404 — which reads as "done".
      contacts.update.mockResolvedValue({ data: null, error: { message: "nope", statusCode: 404, name: "not_found" } });
      const body = await (await GET(req())).json();
      expect(contacts.update).not.toHaveBeenCalled();
      expect(body).toMatchObject({ unsubscribed: 0, cleanupRejected: 1 });
      expect(db.tables.resend_contact_syncs[0].unsubscribe_pushed_at).toBeNull();
      expect(db.tables.resend_contact_syncs[0].cleanup_failed_at).toEqual(expect.any(String));
      expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining("permanently rejected"), "error");
    });

    it("reads that eat the time budget: every job deferred → 500 + error alarms (not a silent 200)", async () => {
      const b = oldBooking({}, "out@example.com");
      syncedRow(b.id, "out@example.com");
      db.tables.review_email_optouts.push({ email: "out@example.com" });
      booking({}, "new@example.com");
      const from = vi.spyOn(db, "from");
      const realFrom = (Object.getPrototypeOf(db) as typeof db).from;
      from.mockImplementation((table: string) => {
        // A slow database: the opt-out read alone takes 30 s.
        if (table === "resend_contact_sync_optout_pending") vi.setSystemTime(new Date(Date.now() + 30_000));
        return realFrom.call(db, table);
      });
      const res = await GET(req());
      from.mockRestore();
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toMatchObject({ allDeferred: true, unsubscribed: 0, synced: 0, cleanupDeferred: 1, deferredToNextRun: 1 });
      expect(contacts.update).not.toHaveBeenCalled();
      expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining("clean-up job(s) were deferred"), "error");
      expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining("none was synced"), "error");
    });

    it("a normal-speed run still has time for its work (the reserve is one job, not the whole budget)", async () => {
      const b = oldBooking({}, "out@example.com");
      syncedRow(b.id, "out@example.com");
      db.tables.review_email_optouts.push({ email: "out@example.com" });
      booking({}, "new@example.com");
      const from = vi.spyOn(db, "from");
      const realFrom = (Object.getPrototypeOf(db) as typeof db).from;
      from.mockImplementation((table: string) => {
        // 10 s of reads: under the old 46 s reserve this deferred everything.
        if (table === "resend_contact_sync_optout_pending") vi.setSystemTime(new Date(Date.now() + 10_000));
        return realFrom.call(db, table);
      });
      const res = await GET(req());
      from.mockRestore();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ allDeferred: false, unsubscribed: 1, synced: 1 });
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

describe("resend-contact-sync: budget re-check, segments and earlier trips", () => {
  it("a failed / retry row whose booking is now cancelled / refunded still leaves its segment", async () => {
    const a = oldBooking({ status: "cancelled" }, "f@example.com");
    // failed / retry rows record no segment (their attempt did not finish):
    // the contact leaves every segment of ours.
    syncedRow(a.id, "f@example.com", { status: "failed", segment_id: null, synced_at: null });
    const b = oldBooking({ status: "refunded" }, "r@example.com");
    syncedRow(b.id, "r@example.com", { status: "retry", segment_id: null, synced_at: null });
    await GET(req());
    const removed = contacts.segments.remove.mock.calls.map((c) => `${c[0].email}|${c[0].segmentId}`).sort();
    expect(removed).toEqual(
      ["f@example.com", "r@example.com"].flatMap((e) => ["seg-ewr", "seg-general", "seg-lax"].map((g) => `${e}|${g}`))
    );
  });

  it("an earlier synced trip that is later than this run's booking speaks for the contact (PriorTrip)", async () => {
    const prior = oldBooking(
      { airport_code: "LAX", location_timezone: "America/Los_Angeles", check_in: "2027-01-05T10:00:00", check_out: "2027-01-09T10:00:00" },
      "pt@example.com"
    );
    syncedRow(prior.id, "pt@example.com", { segment_id: "seg-lax" });
    booking({}, "pt@example.com"); // new this run: EWR, check-in 2026-12-20 (earlier)
    await GET(req());
    expect(contacts.update).toHaveBeenCalledWith(
      expect.objectContaining({ email: "pt@example.com", properties: { airport_code: "LAX", last_checkin: "2027-01-05", last_checkout: "2027-01-09" } })
    );
  });

  it("a cancelled earlier trip never speaks for the contact", async () => {
    const prior = oldBooking(
      { status: "cancelled", airport_code: "LAX", location_timezone: "America/Los_Angeles", check_in: "2027-01-05T10:00:00", check_out: "2027-01-09T10:00:00" },
      "pc@example.com"
    );
    syncedRow(prior.id, "pc@example.com", { segment_id: "seg-lax" });
    booking({}, "pc@example.com");
    await GET(req());
    expect(contacts.update).toHaveBeenCalledWith(
      expect.objectContaining({ email: "pc@example.com", properties: { airport_code: "EWR", last_checkin: "2026-12-20", last_checkout: "2026-12-24" } })
    );
  });
});

describe("resend-contact-sync: unknown segments and earlier trips mid-cancellation", () => {
  it("synced EWR row + an unfinished (NULL) row: a new general booking leaves EWR AND LAX", async () => {
    const a = oldBooking({}, "u@example.com"); // EWR, synced
    syncedRow(a.id, "u@example.com", { segment_id: "seg-ewr" });
    const b = oldBooking({ airport_code: "LAX", location_timezone: "America/Los_Angeles" }, "u@example.com");
    syncedRow(b.id, "u@example.com", { status: "failed", segment_id: null, synced_at: null });
    booking({ airport_code: "JFK", check_in: "2027-02-01T10:00:00", check_out: "2027-02-03T10:00:00" }, "u@example.com");
    await GET(req());
    const removed = contacts.segments.remove.mock.calls.map((c) => c[0].segmentId).sort();
    expect(removed).toEqual(["seg-ewr", "seg-lax"]);
  });

  it("an earlier trip mid-cancellation never speaks for the contact", async () => {
    const prior = oldBooking(
      { airport_code: "LAX", location_timezone: "America/Los_Angeles", check_in: "2027-01-05T10:00:00", check_out: "2027-01-09T10:00:00", cancel_state: "claimed" },
      "mc@example.com"
    );
    syncedRow(prior.id, "mc@example.com", { segment_id: "seg-lax" });
    booking({}, "mc@example.com"); // new this run: EWR, check-in 2026-12-20
    await GET(req());
    expect(contacts.update).toHaveBeenCalledWith(
      expect.objectContaining({ email: "mc@example.com", properties: expect.objectContaining({ airport_code: "EWR", last_checkin: "2026-12-20" }) })
    );
  });
});
