/**
 * POST /api/reservations — what the checkout page shows when another caller
 * already settled the payment (2026-12-04 plan, part C). The engine decides the
 * words (outcomeForSettledStatus, tested with real rows in create-booking.test.ts);
 * this pins that the route passes them through, and never answers "This payment
 * was refunded" for a hold that was only released.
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
import { outcomeForSettledStatus, PENDING_STATUS } from "@/lib/booking/create-booking";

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

describe("POST /api/reservations — a payment another caller already settled", () => {
  it("released_failed → 409 'You have not been charged', never 'refunded'", async () => {
    createBooking.mockResolvedValue(outcomeForSettledStatus("released_failed"));
    const res = await post();
    expect(res.status).toBe(409);
    const { error } = await res.json();
    expect(error).toBe("This booking couldn't be completed. You have not been charged — please start your booking again.");
  });

  it("refunded_failed → 409 with the refund wording, never 'not been charged'", async () => {
    createBooking.mockResolvedValue(outcomeForSettledStatus("refunded_failed"));
    const { error } = await (await post()).json();
    expect(error).toMatch(/We've refunded your payment in full/);
    expect(error).not.toMatch(/not been charged/i);
  });

  it("released_sold_out → the sold-out answer ('You have not been charged': true for a released hold)", async () => {
    createBooking.mockResolvedValue(outcomeForSettledStatus("released_sold_out"));
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("This parking option sold out while you were checking out. You have not been charged.");
  });

  it("refunded_sold_out → sold out AND refunded, never 'not been charged'", async () => {
    createBooking.mockResolvedValue(outcomeForSettledStatus("refunded_sold_out"));
    const { error } = await (await post()).json();
    expect(error).toMatch(/^This parking option sold out .* We've refunded your payment in full/);
    expect(error).not.toMatch(/not been charged/i);
  });

  it("suspected_duplicate → 'check your email for the original confirmation'", async () => {
    createBooking.mockResolvedValue(outcomeForSettledStatus("suspected_duplicate"));
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already submitted.*check your email for the original confirmation/);
  });

  it("needs_reconciliation / capture_ambiguous → the 'we're confirming, don't rebook' answer, never 'not charged'", async () => {
    for (const status of ["needs_reconciliation", "capture_ambiguous"] as const) {
      createBooking.mockResolvedValue(outcomeForSettledStatus(status));
      const res = await post();
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body.needsSupport).toBe(true);
      expect(body.error).not.toMatch(/not been charged/i);
    }
  });

  it("every status has a decided answer: exactly these seven settle it, the rest leave it to the caller", () => {
    const settles = PENDING_STATUS.filter((s) => outcomeForSettledStatus(s) !== null);
    expect([...settles].sort()).toEqual(
      ["capture_ambiguous", "needs_reconciliation", "refunded_failed", "refunded_sold_out", "released_failed", "released_sold_out", "suspected_duplicate"].sort()
    );
  });
});
