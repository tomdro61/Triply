/**
 * POST /api/reservations — what the checkout page shows when the payment was
 * already released (2026-12-04 plan, part C). The engine decides the words
 * (outcomeForReleasedStatus, tested in create-booking.test.ts); this pins that
 * the route passes them through as the 409 the page shows, and never answers
 * "This payment was refunded" for a hold that was only released.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const createBooking = vi.hoisted(() => vi.fn());
vi.mock("@/lib/booking/create-booking", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/booking/create-booking")>()),
  createBooking,
}));
vi.mock("@/lib/booking/customer-link", () => ({
  sessionIdentityFromRequest: vi.fn(async () => ({ identity: null, reason: "guest" })),
}));
vi.mock("@/lib/stripe/client", () => ({ stripe: { paymentIntents: { retrieve: vi.fn() } } }));
vi.mock("@/lib/sentry", () => ({ capturePaymentError: vi.fn(), captureBookingError: vi.fn() }));

import { POST } from "../route";
import { outcomeForReleasedStatus } from "@/lib/booking/create-booking";

const reslabBody = {
  locationId: 42,
  costsToken: "tok",
  fromDate: "2026-11-20 10:00:00",
  toDate: "2026-11-24 14:00:00",
  parkingTypeId: 7,
  customer: { firstName: "Ada", lastName: "L", email: "ada@example.com", phone: "555" },
  vehicle: { make: "Volvo", model: "XC60", color: "Blue", licensePlate: "ABC", state: "NY" },
  stripePaymentIntentId: "pi_released",
  protectionPlanCode: null,
};
const post = () =>
  POST(
    new NextRequest("http://localhost/api/reservations", {
      method: "POST",
      body: JSON.stringify(reslabBody),
      headers: { "content-type": "application/json" },
    })
  );

beforeEach(() => vi.clearAllMocks());

describe("POST /api/reservations — a payment already released", () => {
  it("released_failed → 409 'you have not been charged', never 'refunded'", async () => {
    createBooking.mockResolvedValue(outcomeForReleasedStatus("released_failed"));
    const res = await post();
    expect(res.status).toBe(409);
    const { error } = await res.json();
    expect(error).toMatch(/you have not been charged/);
    expect(error).not.toMatch(/refunded/);
  });

  it("refunded_failed → 409 with the refund wording, never 'not been charged'", async () => {
    createBooking.mockResolvedValue(outcomeForReleasedStatus("refunded_failed"));
    const { error } = await (await post()).json();
    expect(error).toMatch(/We've refunded your payment in full/);
    expect(error).not.toMatch(/not been charged/);
  });

  it("released_sold_out → the sold-out answer ('You have not been charged': true for a released hold)", async () => {
    createBooking.mockResolvedValue(outcomeForReleasedStatus("released_sold_out"));
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("This parking option sold out while you were checking out. You have not been charged.");
  });

  it("refunded_sold_out → sold out AND refunded, never 'not been charged'", async () => {
    createBooking.mockResolvedValue(outcomeForReleasedStatus("refunded_sold_out"));
    const { error } = await (await post()).json();
    expect(error).toMatch(/^This parking option sold out .* We've refunded your payment in full/);
    expect(error).not.toMatch(/not been charged/);
  });

  it("any other status has no released answer (the engine keeps its previous one)", () => {
    for (const s of ["pending", "processing", "completed", "expired", "failed", "suspected_duplicate", "needs_reconciliation", "capture_ambiguous", "refunded_after_capture"] as const) {
      expect(outcomeForReleasedStatus(s)).toBeNull();
    }
  });
});
