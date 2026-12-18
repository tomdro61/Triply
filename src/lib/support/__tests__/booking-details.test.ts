/**
 * The support panel's booking summary: "Paid online" must equal the Bookings
 * modal's figure, and the email check is what drives the "verify first" warning.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SUPPORT_BOOKING_COLUMNS,
  bookingFailureMessage,
  cancellationHeadline,
  chargeLine,
  isActiveStatus,
  lotMayCollect,
  parseBookingAnswer,
  toSupportBookingDetails,
  type SupportBookingRow,
} from "../booking-details";

const row = (over: Partial<SupportBookingRow> = {}): SupportBookingRow => ({
  id: "b1",
  reslab_reservation_number: "RTL123",
  status: "confirmed",
  livemode: true,
  reslab_location_id: 300,
  inventory_source: "reslab",
  location_name: "Lot A",
  location_address: "1 Airport Rd",
  airport_code: "EWR",
  check_in: "2026-12-01 08:00:00",
  check_out: "2026-12-05 18:00:00",
  grand_total: "100.00",
  triply_service_fee: "5.00",
  protection_plan: "basic",
  protection_plan_price: "7.00",
  due_at_location: "20.00",
  discount_amount: "10.00",
  promo_code: "THANKS10",
  vehicle_info: { make: "Honda", model: "Civic", color: "Blue", licensePlate: "ABC123", state: "NJ" },
  created_at: "2026-11-20T15:00:00Z",
  customers: { email: "Pat@Example.com", first_name: "Pat", last_name: "Lee", phone: "555-0100" },
  ...over,
});

describe("SUPPORT_BOOKING_COLUMNS", () => {
  // The route's fake database can't catch a misspelled column; a real one
  // answers 400 and every panel shows an error. Each column must be created
  // somewhere in supabase/migrations (CREATE TABLE bookings or ADD COLUMN).
  it("every selected bookings column exists in a migration", () => {
    const dir = fileURLToPath(new URL("../../../../supabase/migrations/", import.meta.url));
    const sql = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => readFileSync(`${dir}${f}`, "utf8"))
      .join("\n");
    const columns = SUPPORT_BOOKING_COLUMNS.replace(/customers\([^)]*\)/, "")
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean);
    expect(columns.length).toBeGreaterThan(20);
    // Every field the mapper reads (the fixture row below has them all) must be
    // SELECTED: a fake database returns the fixture whatever is selected, so a
    // column dropped from the string (e.g. livemode, which isTestBooking needs)
    // would pass every route test and read as undefined in production.
    for (const key of Object.keys(row()).filter((k) => k !== "customers")) {
      expect(columns, `selected ${key}`).toContain(key);
    }
    for (const col of columns) {
      const declared = new RegExp(`(ADD COLUMN (IF NOT EXISTS )?${col}\\b|^\\s+${col}\\s+[A-Z])`, "m");
      expect(sql, `column ${col}`).toMatch(declared);
    }
  });
});

describe("toSupportBookingDetails", () => {
  it("paid online = grand total + service fee + premium − due at lot − discount", () => {
    const d = toSupportBookingDetails(row(), "pat@example.com");
    expect(d.money.paidOnline).toBe(82);
    expect(d.money.dueAtLocation).toBe(20);
    expect(d.money.promoCode).toBe("THANKS10");
    expect(d.protection).toEqual({ plan: "basic", price: 7 });
  });

  it("money columns as numbers (what supabase-js returns in production) give the same figures", () => {
    // Checked against the real database Nov 30: DECIMAL columns arrive as numbers, not strings.
    const d = toSupportBookingDetails(
      row({ grand_total: 100, triply_service_fee: 5, protection_plan_price: 7, due_at_location: 20, discount_amount: 10 }),
      "pat@example.com"
    );
    expect(d.money.paidOnline).toBe(82);
    expect(d.protection).toEqual({ plan: "basic", price: 7 });
    expect(toSupportBookingDetails(row({ grand_total: Number.NaN }), "x@y.com").money.paidOnline).toBeNull();
  });

  it("missing or garbage grand total, or a negative sum, is null (not a believable $0.00)", () => {
    expect(toSupportBookingDetails(row({ grand_total: null }), "x@y.com").money.paidOnline).toBeNull();
    expect(toSupportBookingDetails(row({ grand_total: "abc" }), "x@y.com").money.paidOnline).toBeNull();
    expect(toSupportBookingDetails(row({ grand_total: "1.00" }), "x@y.com").money.paidOnline).toBeNull();
  });

  it("a sum that is exactly 0 is $0.00, not 'doesn't add up' (float error below zero)", () => {
    // 0.01 + 2.11 - 2.12 is -4.4e-16 in floating point: round to cents first.
    const d = toSupportBookingDetails(
      row({ grand_total: "0.01", triply_service_fee: "2.11", protection_plan_price: null, due_at_location: "2.12", discount_amount: null }),
      "x@y.com"
    );
    expect(d.money.paidOnline).toBe(0);
    expect(Object.is(d.money.paidOnline, -0)).toBe(false);
  });

  it("the sign check is on the cent: -0.01 doesn't add up, -0.004 rounds to $0.00", () => {
    const at = (due: string) =>
      toSupportBookingDetails(
        row({ grand_total: "10.00", triply_service_fee: null, protection_plan_price: null, discount_amount: null, due_at_location: due }),
        "x@y.com"
      ).money.paidOnline;
    expect(at("10.01")).toBeNull();
    expect(at("10.004")).toBe(0);
  });

  it("optional parts absent count as 0, like the Bookings modal", () => {
    const d = toSupportBookingDetails(
      row({ triply_service_fee: null, protection_plan_price: null, due_at_location: null, discount_amount: null }),
      "x@y.com"
    );
    expect(d.money.paidOnline).toBe(100);
  });

  it("a plan with no recorded price says so instead of $0.00", () => {
    expect(toSupportBookingDetails(row({ protection_plan_price: null }), "x@y.com").protection).toEqual({ plan: "basic", price: null });
  });

  it("matches the ticket email case-insensitively; a different email is flagged", () => {
    expect(toSupportBookingDetails(row(), " PAT@example.com ").emailMatchesTicket).toBe(true);
    expect(toSupportBookingDetails(row(), "someone@else.com").emailMatchesTicket).toBe(false);
    expect(toSupportBookingDetails(row({ customers: null }), "pat@example.com").emailMatchesTicket).toBe(false);
  });

  it("reads the customer from an array join too", () => {
    const d = toSupportBookingDetails(
      row({ customers: [{ email: "pat@example.com", first_name: "Pat", last_name: null, phone: null }] }),
      "pat@example.com"
    );
    expect(d.customer).toEqual({ name: "Pat", email: "pat@example.com", phone: null });
  });

  it("vehicle and plate read naturally; empty vehicle shows nothing", () => {
    const d = toSupportBookingDetails(row(), "pat@example.com");
    expect(d.vehicle.description).toBe("Blue Honda Civic");
    expect(d.vehicle.plate).toBe("ABC123 · NJ");
    const empty = toSupportBookingDetails(row({ vehicle_info: null }), "pat@example.com");
    expect(empty.vehicle).toEqual({ description: null, plate: null, sizeLabel: null });
  });

  it("direct lots carry the at-lot vehicle surcharge; ResLab rows never do", () => {
    const direct = toSupportBookingDetails(
      row({ inventory_source: "direct", vehicle_surcharge_cents: 1500, vehicle_surcharge_tax_cents: 105 }),
      "pat@example.com"
    );
    expect(direct.inventorySource).toBe("direct");
    expect(direct.money.atLotEstimate).toBe(16.05);
    // Paid AT the lot, so never part of what was paid online.
    expect(direct.money.paidOnline).toBe(82);
    // A row with no inventory_source is a ResLab row (the column predates direct lots).
    expect(toSupportBookingDetails(row({ inventory_source: null }), "pat@example.com").inventorySource).toBe("reslab");
    const reslab = toSupportBookingDetails(row({ vehicle_surcharge_cents: 1500 }), "pat@example.com");
    expect(reslab.money.atLotEstimate).toBe(0);
  });

  it("flags a test booking: Stripe test mode or a test lot; NULL livemode and direct rows are live", () => {
    expect(toSupportBookingDetails(row(), "a@b.com").isTest).toBe(false);
    expect(toSupportBookingDetails(row({ livemode: false }), "a@b.com").isTest).toBe(true);
    expect(toSupportBookingDetails(row({ reslab_location_id: 194 }), "a@b.com").isTest).toBe(true);
    // Pre-015 rows have NULL livemode and are real bookings.
    expect(toSupportBookingDetails(row({ livemode: null }), "a@b.com").isTest).toBe(false);
    // Direct lots have no ResLab lot id.
    expect(toSupportBookingDetails(row({ inventory_source: "direct", reslab_location_id: null }), "a@b.com").isTest).toBe(false);
  });

  it("no protection plan or 'none' → null", () => {
    expect(toSupportBookingDetails(row({ protection_plan: "none" }), "a@b.com").protection).toBeNull();
    expect(toSupportBookingDetails(row({ protection_plan: null }), "a@b.com").protection).toBeNull();
  });

  it("cancellation shows only for cancelled or refunded, never for a stray reason on a live booking", () => {
    expect(toSupportBookingDetails(row(), "a@b.com").cancellation).toBeNull();
    expect(toSupportBookingDetails(row({ cancellation_reason: "plans_changed" }), "a@b.com").cancellation).toBeNull();
    const c = toSupportBookingDetails(
      row({ status: "cancelled", cancellation_reason: "lot_sold_out", cancelled_by: "admin" }),
      "a@b.com",
      { note: "Lot full", unavailable: false }
    );
    expect(c.cancellation).toEqual({ reason: "lot_sold_out", note: "Lot full", noteUnavailable: false, by: "admin" });
    const r = toSupportBookingDetails(row({ status: "refunded" }), "a@b.com", { note: null, unavailable: true });
    expect(r.cancellation).toEqual({ reason: null, note: null, noteUnavailable: true, by: null });
  });
});

describe("chargeLine", () => {
  const d = (over: Partial<SupportBookingRow> = {}) => toSupportBookingDetails(row(over), "pat@example.com");

  it("a live booking: 'Paid online' with the figure, no note", () => {
    expect(chargeLine(d())).toEqual({ label: "Paid online", amount: 82, note: null });
  });

  it("a cancelled or refunded booking: the ORIGINAL charge, and the refund is in Stripe", () => {
    for (const status of ["cancelled", "refunded"]) {
      const line = chargeLine(d({ status }));
      expect(line.label).toBe("Original charge");
      expect(line.amount).toBe(82);
      expect(line.note).toMatch(/refund amount isn't shown here/i);
    }
  });

  it("a disputed booking: the original charge, and staff check the dispute (it may have closed) before any promise", () => {
    const line = chargeLine(d({ status: "disputed" }));
    expect(line).toMatchObject({ label: "Original charge", amount: 82 });
    expect(line.note).toMatch(/dispute was filed.*may have closed/i);
    expect(line.note).not.toMatch(/is open/i);
    // Figures that don't add up are still said on a disputed row.
    expect(chargeLine(d({ status: "disputed", grand_total: "1.00" })).note).toMatch(/don't add up/i);
  });

  it("a failed payment shows no amount: nothing was captured", () => {
    const line = chargeLine(d({ status: "payment_failed" }));
    expect(line.amount).toBeNull();
    expect(line.note).toMatch(/not captured/i);
  });

  it("figures that don't add up show no amount, and say so", () => {
    const line = chargeLine(d({ grand_total: "1.00" }));
    expect(line.amount).toBeNull();
    expect(line.note).toMatch(/don't add up/i);
  });
});

describe("cancellationHeadline", () => {
  it("states what the row records for an in-app cancel (admin or customer), with no caution", () => {
    expect(cancellationHeadline("refunded", "admin", "reslab")).toEqual({ title: "Cancelled and refunded by admin", caution: null });
    expect(cancellationHeadline("refunded", "customer", "reslab")).toEqual({ title: "Cancelled and refunded by customer", caution: null });
    expect(cancellationHeadline("cancelled", "admin", "reslab")).toEqual({ title: "Cancelled by admin", caution: null });
    expect(cancellationHeadline("cancelled", null, "reslab")).toEqual({ title: "Cancelled", caution: null });
  });

  it("a ResLab booking refunded outside the app (webhook 'system') or with no canceller: the lot may still hold it", () => {
    const system = cancellationHeadline("refunded", "system", "reslab");
    expect(system.title).toBe("Refunded outside the app (Stripe)");
    expect(system.caution).toMatch(/confirm it with the lot/i);
    const unknown = cancellationHeadline("refunded", null, "reslab");
    expect(unknown.title).toBe("Refunded");
    expect(unknown.caution).toMatch(/confirm it with the lot/i);
  });

  it("a direct lot refunded outside the app gets no caution: the webhook sends the lot its cancel notice", () => {
    expect(cancellationHeadline("refunded", "system", "direct")).toEqual({ title: "Refunded outside the app (Stripe)", caution: null });
  });
});

describe("isActiveStatus / lotMayCollect", () => {
  it("only a confirmed booking can be cancelled by an admin", () => {
    expect(isActiveStatus("confirmed")).toBe(true);
    for (const s of ["cancelled", "refunded", "disputed", "payment_failed", "completed", null]) expect(isActiveStatus(s)).toBe(false);
  });

  it("the lot may still collect on a confirmed or disputed booking (a dispute cancels nothing at the lot)", () => {
    expect(lotMayCollect("confirmed")).toBe(true);
    expect(lotMayCollect("disputed")).toBe(true);
    for (const s of ["cancelled", "refunded", "payment_failed", "completed", null]) expect(lotMayCollect(s)).toBe(false);
  });
});

describe("parseBookingAnswer", () => {
  const good = toSupportBookingDetails(row(), "pat@example.com");

  it("accepts a booking (after a JSON round trip) and an explicit null", () => {
    expect(parseBookingAnswer(JSON.parse(JSON.stringify({ booking: good })))).toEqual({ ok: true, booking: good });
    expect(parseBookingAnswer({ booking: null })).toEqual({ ok: true, booking: null });
    const noDate = toSupportBookingDetails(row({ created_at: null }), "pat@example.com");
    expect(parseBookingAnswer({ booking: noDate })).toEqual({ ok: true, booking: noDate });
  });

  it("anything else is a failure, never 'no booking'", () => {
    for (const bad of [undefined, null, "<html>", {}, { error: "x" }, { booking: {} }, { booking: { ...good, money: {} } }]) {
      expect(parseBookingAnswer(bad)).toEqual({ ok: false });
    }
    expect(parseBookingAnswer({ booking: { ...good, customer: undefined } })).toEqual({ ok: false });
  });
});

describe("bookingFailureMessage", () => {
  it("says what to do for each status", () => {
    expect(bookingFailureMessage(401)).toMatch(/sign in again/i);
    expect(bookingFailureMessage(403)).toMatch(/admins/i);
    expect(bookingFailureMessage(404)).toMatch(/no longer exists/i);
    expect(bookingFailureMessage(500)).toMatch(/error 500/);
  });
});
