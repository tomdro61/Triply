/**
 * GET /api/admin/support/[id]/booking: admin-only; finds the booking by the
 * ticket's booking_id, else by its reservation number (and then flags an email
 * mismatch); a ticket with neither answers { booking: null } without a query.
 *
 * The fake Supabase records every query (table, columns, filters, deadline) so
 * a wrong column, a wrong filter or a missing timeout fails a test (#218 review:
 * the first version's fake ignored all three, and 13 of 18 mutations passed).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { SUPPORT_BOOKING_COLUMNS } from "@/lib/support/booking-details";

type Result = { data: unknown; error: null | { message: string } };
type Query = { table: string; select: string | null; eqs: Array<[string, unknown]>; signal: unknown };

const state = vi.hoisted(() => ({
  user: { email: "vin@triplypro.com" } as null | { email: string },
  ticket: { data: null, error: null } as { data: unknown; error: null | { message: string } },
  byId: { data: null, error: null } as { data: unknown; error: null | { message: string } },
  byNumber: { data: null, error: null } as { data: unknown; error: null | { message: string } },
  note: { data: null, error: null } as { data: unknown; error: null | { message: string } },
  queries: [] as Array<{ table: string; select: string | null; eqs: Array<[string, unknown]>; signal: unknown }>,
  adminClientCreated: 0,
}));

vi.mock("@/lib/sentry", () => ({ captureAPIError: vi.fn() }));
// Only the admin list is replaced; isTestBooking stays the real rule.
vi.mock("@/config/admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/config/admin")>()),
  isAdminEmail: (e?: string | null) => !!e && ["vin@triplypro.com", "tom@triplypro.com"].includes(e.toLowerCase()),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: state.user } }) } })),
  createAdminClient: vi.fn(async () => {
    state.adminClientCreated++;
    return {
      from(table: string) {
        const q: Query = { table, select: null, eqs: [], signal: undefined };
        state.queries.push(q);
        const b = {
          select: (cols: string) => ((q.select = cols), b),
          eq: (col: string, v: unknown) => (q.eqs.push([col, v]), b),
          limit: () => b,
          abortSignal: (s: unknown) => ((q.signal = s), b),
          maybeSingle: async (): Promise<Result> => {
            if (table === "support_tickets") return state.ticket;
            if (table === "booking_cancellation_notes") return state.note;
            if (table === "bookings") return q.eqs[0]?.[0] === "id" ? state.byId : state.byNumber;
            throw new Error(`unexpected table ${table}`);
          },
        };
        return b;
      },
    };
  }),
}));

import { GET } from "../[id]/booking/route";
import { captureAPIError } from "@/lib/sentry";

type Ctx = { stage?: string; extra?: Record<string, unknown>; fingerprint?: string[] };
const reports = () => vi.mocked(captureAPIError).mock.calls.map(([e, ctx]) => ({ message: String(e), ...(ctx as Ctx) }));
const reportedStages = () => reports().map((r) => r.stage);
const queriesOn = (table: string) => state.queries.filter((q) => q.table === table);

const ID = "11111111-1111-4111-8111-111111111111";
const call = (id = ID) => GET(new NextRequest(`https://x/api/admin/support/${id}/booking`), { params: Promise.resolve({ id }) });

const BOOKING = {
  id: "b1",
  reslab_reservation_number: "RTL123",
  status: "confirmed",
  livemode: true,
  reslab_location_id: 300,
  location_name: "Lot A",
  check_in: "2026-12-01 08:00:00",
  check_out: "2026-12-05 18:00:00",
  grand_total: "50.00",
  created_at: "2026-11-20T15:00:00Z",
  customers: { email: "pat@example.com", first_name: "Pat", last_name: "Lee", phone: null },
};

beforeEach(() => {
  state.user = { email: "vin@triplypro.com" };
  state.ticket = { data: { email: "pat@example.com", reservation_number: "RTL123", booking_id: "b1" }, error: null };
  state.byId = { data: { ...BOOKING }, error: null };
  state.byNumber = { data: { ...BOOKING }, error: null };
  state.note = { data: null, error: null };
  state.queries = [];
  state.adminClientCreated = 0;
  vi.mocked(captureAPIError).mockClear();
});

describe("GET /api/admin/support/[id]/booking", () => {
  it("checks who is asking before anything else: no service-role client on 401 or 403", async () => {
    state.user = null;
    expect((await call()).status).toBe(401);
    // Signed out with a bad id is still 401: auth comes before input validation.
    expect((await call("not-a-uuid")).status).toBe(401);
    state.user = { email: "someone@example.com" };
    expect((await call()).status).toBe(403);
    expect(state.adminClientCreated).toBe(0);
    expect(state.queries).toEqual([]);
  });

  it("400 for a bad id, before any database read", async () => {
    expect((await call("not-a-uuid")).status).toBe(400);
    expect(state.queries).toEqual([]);
  });

  it("reads the ticket by its id, with exactly the columns it uses", async () => {
    await call();
    expect(queriesOn("support_tickets")).toEqual([
      { table: "support_tickets", select: "email, reservation_number, booking_id", eqs: [["id", ID]], signal: expect.any(AbortSignal) },
    ]);
  });

  it("404 when the ticket doesn't exist", async () => {
    state.ticket = { data: null, error: null };
    expect((await call()).status).toBe(404);
    expect(queriesOn("bookings")).toEqual([]);
  });

  it("matched ticket: one bookings read by booking_id, with the panel's columns", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(queriesOn("bookings")).toEqual([
      { table: "bookings", select: SUPPORT_BOOKING_COLUMNS, eqs: [["id", "b1"]], signal: expect.any(AbortSignal) },
    ]);
    expect(body.booking.reservationNumber).toBe("RTL123");
    expect(body.booking.emailMatchesTicket).toBe(true);
    expect(body.booking.customer.name).toBe("Pat Lee");
  });

  it("no booking_id: falls back to the reservation number and flags a different email", async () => {
    state.ticket = { data: { email: "imposter@example.com", reservation_number: "RTL123", booking_id: null }, error: null };
    const body = await (await call()).json();
    expect(queriesOn("bookings").map((q) => q.eqs)).toEqual([[["reslab_reservation_number", "RTL123"]]]);
    expect(queriesOn("bookings")[0].select).toBe(SUPPORT_BOOKING_COLUMNS);
    expect(body.booking.emailMatchesTicket).toBe(false);
  });

  it("no reservation number and no booking: { booking: null } without querying bookings", async () => {
    state.ticket = { data: { email: "pat@example.com", reservation_number: null, booking_id: null }, error: null };
    expect(await (await call()).json()).toEqual({ booking: null });
    expect(queriesOn("bookings")).toEqual([]);
  });

  it("number not on file: { booking: null }", async () => {
    state.ticket = { data: { email: "pat@example.com", reservation_number: "RTL999", booking_id: null }, error: null };
    state.byNumber = { data: null, error: null };
    expect(await (await call()).json()).toEqual({ booking: null });
  });

  it("a database error on ANY read is a 500 and reported, never { booking: null }", async () => {
    const cases: Array<() => void> = [
      () => (state.ticket = { data: null, error: { message: "boom" } }),
      () => (state.byId = { data: null, error: { message: "boom" } }),
      () => {
        state.ticket = { data: { email: "pat@example.com", reservation_number: "RTL123", booking_id: null }, error: null };
        state.byNumber = { data: null, error: { message: "boom" } };
      },
    ];
    for (const breakIt of cases) {
      vi.mocked(captureAPIError).mockClear();
      breakIt();
      const res = await call();
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Failed to load the booking" });
      expect(reports()[0]?.extra).toEqual({ ticketId: ID });
      state.ticket = { data: { email: "pat@example.com", reservation_number: "RTL123", booking_id: "b1" }, error: null };
      state.byId = { data: { ...BOOKING }, error: null };
      state.byNumber = { data: { ...BOOKING }, error: null };
    }
  });

  it("every read carries a deadline (a hung read must not hold the panel)", async () => {
    state.byId = { data: { ...BOOKING, status: "cancelled" }, error: null };
    await call();
    expect(state.queries.map((q) => q.table)).toEqual(["support_tickets", "bookings", "booking_cancellation_notes"]);
    for (const q of state.queries) expect(q.signal).toBeInstanceOf(AbortSignal);
  });

  it("never selects the staff note from bookings (it lives in a private table, migration 032)", async () => {
    await call();
    for (const q of queriesOn("bookings")) expect(q.select).not.toMatch(/note/);
  });

  it("a cancelled or refunded booking reads its note by booking_id from booking_cancellation_notes; a live one doesn't", async () => {
    await call();
    expect(queriesOn("booking_cancellation_notes")).toEqual([]);
    state.queries = [];
    state.byId = { data: { ...BOOKING, status: "refunded" }, error: null };
    state.note = { data: { note: "Lot overbooked" }, error: null };
    const body = await (await call()).json();
    expect(queriesOn("booking_cancellation_notes")).toEqual([
      { table: "booking_cancellation_notes", select: "note", eqs: [["booking_id", "b1"]], signal: expect.any(AbortSignal) },
    ]);
    expect(body.booking.cancellation).toMatchObject({ note: "Lot overbooked", noteUnavailable: false });
  });

  it("a failed or timed-out note read says 'unavailable', not 'no note', and is reported with the ids", async () => {
    state.byId = { data: { ...BOOKING, status: "cancelled" }, error: null };
    state.note = { data: null, error: { message: "AbortError: The operation was aborted" } };
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).booking.cancellation).toMatchObject({ note: null, noteUnavailable: true });
    const r = reports().find((x) => x.stage === "cancellation_note");
    expect(r?.extra).toEqual({ ticketId: ID, bookingId: "b1" });
    expect(r?.fingerprint).toEqual(["support-booking-panel", "cancellation_note"]);
  });

  it("a normal booking reports nothing to Sentry", async () => {
    await call();
    expect(captureAPIError).not.toHaveBeenCalled();
  });

  it("figures that don't add up are shown as such and reported once per stage, with the ids", async () => {
    state.byId = { data: { ...BOOKING, grand_total: "10.00", due_at_location: "50.00" }, error: null };
    const body = await (await call()).json();
    expect(body.booking.money.paidOnline).toBeNull();
    const r = reports().find((x) => x.stage === "paid_online_unreadable");
    expect(r?.extra).toEqual({ ticketId: ID, bookingId: "b1" });
    expect(r?.fingerprint).toEqual(["support-booking-panel", "paid_online_unreadable"]);
  });

  it("a linked booking deleted between the reads falls back to the reservation number and is reported", async () => {
    state.byId = { data: null, error: null };
    const body = await (await call()).json();
    expect(queriesOn("bookings").map((q) => q.eqs)).toEqual([[["id", "b1"]], [["reslab_reservation_number", "RTL123"]]]);
    expect(body.booking.reservationNumber).toBe("RTL123");
    expect(reports().find((x) => x.stage === "linked_booking_missing")?.extra).toEqual({ ticketId: ID, bookingId: "b1" });
  });

  it("flags a staging (test-mode) booking", async () => {
    state.byId = { data: { ...BOOKING, livemode: false }, error: null };
    expect((await (await call()).json()).booking.isTest).toBe(true);
  });
});
