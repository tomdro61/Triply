import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

const { db, resendSend, contacts } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return { db: new FakeSupabase(), resendSend: vi.fn(), contacts: { get: vi.fn(), update: vi.fn() } };
});

vi.mock("@/lib/supabase/server", () => ({ createAdminClient: async () => db }));
vi.mock("@/lib/resend/client", () => ({
  resend: { emails: { send: resendSend }, contacts },
  FROM_EMAIL: "Triply <bookings@triplypro.com>",
}));
// No real waits: the 429 back-off and the loop's pacing go through this.
const { sleep } = vi.hoisted(() => ({ sleep: vi.fn<(ms: number) => Promise<void>>(async () => {}) }));
vi.mock("@/lib/trip-emails/sleep", () => ({ sleep }));
vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
  withScope: (fn: (scope: unknown) => void) =>
    fn({ setFingerprint: vi.fn(), setTag: vi.fn(), setContext: vi.fn(), setLevel: vi.fn(), setExtras: vi.fn() }),
  flush: vi.fn().mockResolvedValue(true),
}));

import { GET } from "../route";
import { POST as UNSUBSCRIBE } from "@/app/api/trip-emails/unsubscribe/route";

const CRON_SECRET = process.env.CRON_SECRET as string;
const SAVED_STRIPE_KEY = process.env.STRIPE_SECRET_KEY;
const SAVED_WAITLIST_SECRET = process.env.WAITLIST_SIGNING_SECRET;
// 2026-12-15 10:00 in New York — the daily run.
const NOW = new Date("2026-12-15T15:00:00Z");

function req(auth: string | null = `Bearer ${CRON_SECRET}`) {
  return new NextRequest("https://www.triplypro.com/api/cron/next-trip", {
    headers: auth ? { authorization: auth } : {},
  });
}

let n = 0;
function booking(o: Record<string, unknown> = {}, email?: string) {
  n++;
  const customerId = `cust-${n}`;
  db.tables.customers.push({ id: customerId, email: email ?? `traveller${n}@example.com`, first_name: "Sam" });
  const row = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    customer_id: customerId,
    status: "completed",
    cancel_state: null,
    check_in: "2026-11-10T10:00:00",
    check_out: "2026-11-15T12:00:00",
    created_at: "2026-11-01T12:00:00Z",
    location_name: "Jet Parking EWR",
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

const emptyTables = () => ({
  pending_bookings: [],
  bookings: [],
  customers: [],
  trip_emails: [],
  trip_email_optouts: [],
  review_email_optouts: [],
  checkout_recovery_optouts: [],
  newsletter_subscribers: [],
  booking_waitlist: [],
  disputes: [],
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db.clearFailures();
  db.tables = emptyTables();
  resendSend.mockReset();
  resendSend.mockResolvedValue({ data: { id: "email_1" }, error: null });
  // Default: Resend holds no contact for the address.
  contacts.get.mockReset().mockResolvedValue({ data: null, error: { message: "Contact not found", statusCode: 404, name: "not_found" } });
  contacts.update.mockReset().mockResolvedValue({ data: { id: "c1" }, error: null });
  process.env.NEXT_TRIP_EMAILS_ENABLED = "true";
  process.env.TRIPLY_POSTAL_ADDRESS = "88 Broadway, Revere, MA 02151";
  process.env.STRIPE_SECRET_KEY = "sk_live_dummy_for_unit_tests";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.NEXT_TRIP_EMAILS_ENABLED;
  delete process.env.TRIPLY_POSTAL_ADDRESS;
  process.env.STRIPE_SECRET_KEY = SAVED_STRIPE_KEY;
  process.env.WAITLIST_SIGNING_SECRET = SAVED_WAITLIST_SECRET;
});

describe("GET /api/cron/next-trip", () => {
  it("refuses without the cron secret", async () => {
    expect((await GET(req(null))).status).toBe(401);
  });

  it("does nothing unless enabled", async () => {
    delete process.env.NEXT_TRIP_EMAILS_ENABLED;
    booking();
    expect(await (await GET(req())).json()).toEqual({ ok: true, disabled: true });
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("503 without TRIPLY_POSTAL_ADDRESS", async () => {
    delete process.env.TRIPLY_POSTAL_ADDRESS;
    booking();
    expect((await GET(req())).status).toBe(503);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("503 without the unsubscribe signing secret", async () => {
    delete process.env.WAITLIST_SIGNING_SECRET;
    booking();
    expect((await GET(req())).status).toBe(503);
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.trip_emails).toEqual([]);
  });

  it("emails a trip 30 days on once, with unsubscribe headers, and is idempotent", async () => {
    const due = booking();
    booking({ status: "cancelled" });
    booking({ status: "refunded" });
    booking({ status: "disputed" });
    booking({ check_out: "2026-11-20T12:00:00" }); // 25 days

    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, sent: 1, candidates: 1 });
    const [payload, opts] = resendSend.mock.calls[0];
    expect(payload.to).toEqual([`traveller${n - 4}@example.com`]);
    expect(payload.subject).toBe("Flying from EWR again?");
    expect(payload.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(payload.text).toContain("88 Broadway, Revere, MA 02151");
    expect(opts).toEqual({ idempotencyKey: `next-trip/${due.id}` });
    expect(db.tables.trip_emails).toMatchObject([{ booking_id: due.id, kind: "next_trip", status: "sent" }]);

    await GET(req());
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("skips anyone with a future booking — matched through the guest snapshot, case-insensitively", async () => {
    booking({}, "flyer@example.com");
    booking(
      { status: "confirmed", check_in: "2027-01-10T08:00:00", check_out: "2027-01-14T08:00:00", stripe_payment_intent_id: "pi_future" },
      "someone-else@example.com"
    );
    db.tables.pending_bookings.push({ stripe_payment_intent_id: "pi_future", customer: { email: "FLYER@example.com", firstName: "S" } });
    const body = await (await GET(req())).json();
    expect(body.skipped.laterTrip).toBe(1);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("honours every opt-out list", async () => {
    booking({}, "a@example.com");
    booking({}, "b@example.com");
    booking({}, "c@example.com");
    booking({}, "d@example.com");
    booking({}, "e@example.com");
    db.tables.trip_email_optouts.push({ email: "a@example.com" });
    db.tables.review_email_optouts.push({ email: "b@example.com" });
    db.tables.checkout_recovery_optouts.push({ email: "c@example.com" });
    db.tables.newsletter_subscribers.push({ email: "d@example.com", unsubscribed_at: "2026-11-01T00:00:00Z" });
    db.tables.booking_waitlist.push({ email: "e@example.com", unsubscribed_at: "2026-11-01T00:00:00Z" });
    const body = await (await GET(req())).json();
    expect(body.skipped.optedOut).toBe(5);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("fails closed when an opt-out list cannot be read", async () => {
    booking();
    db.failAlways("email_optouts", "select", "boom");
    expect((await GET(req())).status).toBe(500);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("fails closed (500, nothing claimed or sent) when the disputes or the ledger cannot be read", async () => {
    for (const table of ["disputes", "trip_emails"]) {
      db.clearFailures();
      booking();
      db.failAlways(table, "select", "boom");
      expect((await GET(req())).status).toBe(500);
      expect(resendSend).not.toHaveBeenCalled();
      expect(db.tables.trip_emails).toEqual([]);
    }
  });

  it("holds an address to one email per 90 days", async () => {
    booking({}, "repeat@example.com");
    db.tables.trip_emails.push({
      id: "led-1",
      booking_id: "00000000-0000-4000-8000-0000000000ff",
      kind: "next_trip",
      status: "sent",
      email: "repeat@example.com",
      livemode: true,
      created_at: "2026-10-20T15:00:00Z",
      claimed_at: "2026-10-20T15:00:00Z",
      sent_at: "2026-10-20T15:00:02Z",
    });
    const body = await (await GET(req())).json();
    expect(body.skipped.recentlyEmailed).toBe(1);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("a staging (test-mode) next-trip email does not count toward a live address's 90-day cap", async () => {
    booking({}, "repeat@example.com");
    db.tables.trip_emails.push({
      id: "led-1",
      booking_id: "00000000-0000-4000-8000-0000000000fe",
      kind: "next_trip",
      status: "sent",
      email: "repeat@example.com",
      livemode: false,
      created_at: "2026-10-20T15:00:00Z",
      claimed_at: "2026-10-20T15:00:00Z",
      sent_at: "2026-10-20T15:00:02Z",
    });
    expect(await (await GET(req())).json()).toMatchObject({ sent: 1 });
  });

  it("skips an address that unsubscribed in Resend (e.g. from a broadcast); nothing is claimed", async () => {
    booking({}, "gone@example.com");
    contacts.get.mockResolvedValue({ data: { id: "c", email: "gone@example.com", unsubscribed: true }, error: null });
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ sent: 0, precheckSkipped: 1 });
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.trip_emails).toEqual([]);
  });

  it("sends to a subscribed Resend contact", async () => {
    booking({}, "here@example.com");
    contacts.get.mockResolvedValue({ data: { id: "c", email: "here@example.com", unsubscribed: false }, error: null });
    expect(await (await GET(req())).json()).toMatchObject({ sent: 1 });
  });

  it("an unreadable Resend state sends nothing; two in a row stop the run", async () => {
    booking();
    booking();
    booking();
    contacts.get.mockResolvedValue({ data: null, error: { message: "down", statusCode: 500, name: "application_error" } });
    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ sent: 0, precheckUnknown: 2, stoppedEarly: "precheck" });
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.trip_emails).toEqual([]);
  });

  it("a 429 on the Resend check waits ~1 s and reads again, then sends", async () => {
    booking({}, "busy@example.com");
    sleep.mockClear();
    contacts.get
      .mockResolvedValueOnce({ data: null, error: { message: "Too many requests", statusCode: 429, name: "rate_limit_exceeded" } })
      .mockResolvedValueOnce({ data: { id: "c", email: "busy@example.com", unsubscribed: false }, error: null });
    expect(await (await GET(req())).json()).toMatchObject({ sent: 1, precheckUnknown: 0 });
    expect(contacts.get).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1_000);
  });

  it("paces EVERY Resend call (pre-check and send alike) through the one shared pacer", async () => {
    booking();
    booking();
    booking();
    sleep.mockClear();
    expect(await (await GET(req())).json()).toMatchObject({ sent: 3 });
    // Clock frozen in this suite, so each call's booked slot is 550 ms after
    // the one before it: the waits grow by exactly the gap (6 calls: 3
    // pre-checks + 3 sends; the first may not wait).
    const waits = sleep.mock.calls.map((c) => c[0]);
    expect(waits.length).toBeGreaterThanOrEqual(5);
    for (let k = 1; k < waits.length; k++) expect(waits[k] - waits[k - 1]).toBe(550);
  });

  it("a slow Resend check that runs past the deadline defers the email: nothing claimed, nothing sent", async () => {
    booking({}, "slow@example.com");
    contacts.get.mockImplementation(async () => {
      // The check takes 45 s (a timeout + back-off): too late to claim and send safely.
      vi.setSystemTime(new Date(Date.now() + 45_000));
      return { data: { id: "c", email: "slow@example.com", unsubscribed: false }, error: null };
    });
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ sent: 0, deferredToNextRun: 1 });
    expect(resendSend).not.toHaveBeenCalled();
    expect(db.tables.trip_emails).toEqual([]);
  });

  it("an address Resend's SDK can't look up (# ? / % in it) is skipped without a Resend call; the run goes on", async () => {
    booking({}, "odd#name@example.com");
    booking({}, "fine@example.com");
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({ sent: 1, precheckSkipped: 1, precheckUnknown: 0 });
    expect(contacts.get.mock.calls.map((c) => c[0].email)).toEqual(["fine@example.com"]);
    expect(resendSend.mock.calls[0][0].to).toEqual(["fine@example.com"]);
  });

  it("the unsubscribe link also marks the address unsubscribed in Resend (best effort)", async () => {
    booking({}, "leaving@example.com");
    await GET(req());
    const url = resendSend.mock.calls[0][0].headers["List-Unsubscribe"].slice(1, -1);
    contacts.update.mockResolvedValueOnce({ data: null, error: { message: "down", statusCode: 503, name: "application_error" } });
    // Resend failing does not undo the opt-out.
    const res = await UNSUBSCRIBE(new NextRequest(url, { method: "POST" }));
    expect(res.status).toBe(200);
    expect(contacts.update).toHaveBeenCalledWith({ email: "leaving@example.com", unsubscribed: true });
    expect(db.tables.trip_email_optouts).toMatchObject([{ email: "leaving@example.com" }]);
  });

  it("the unsubscribe link opts the address out, and the next run skips it", async () => {
    booking({}, "leaving@example.com");
    await GET(req());
    const url = resendSend.mock.calls[0][0].headers["List-Unsubscribe"].slice(1, -1);
    const res = await UNSUBSCRIBE(new NextRequest(url, { method: "POST" }));
    expect(res.status).toBe(200);
    expect(db.tables.trip_email_optouts).toMatchObject([{ email: "leaving@example.com" }]);

    // A second trip for the same address 90+ days later is still skipped.
    db.tables.trip_emails = [];
    vi.setSystemTime(new Date("2027-03-20T15:00:00Z"));
    booking({ check_in: "2027-02-10T10:00:00", check_out: "2027-02-15T12:00:00" }, "leaving@example.com");
    const body = await (await GET(req())).json();
    expect(body.skipped.optedOut).toBe(1);
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("an unsubscribe link with a bad token changes nothing", async () => {
    const b = booking();
    await GET(req());
    const res = await UNSUBSCRIBE(
      new NextRequest(`https://www.triplypro.com/api/trip-emails/unsubscribe?id=${b.id}&token=forged`, { method: "POST" })
    );
    expect(res.status).toBe(400);
    expect(db.tables.trip_email_optouts).toEqual([]);
  });
});
