/**
 * Admin cancel: a reason is REQUIRED (400 before any side effect when missing),
 * it is recorded as cancelled_by=admin BEFORE the refund — so the
 * charge.refunded webhook that the refund triggers can't relabel it "system" —
 * and the reason feature changes NOTHING about the money: refund amount,
 * idempotency key, Park Guard withholding and PG sync are pinned here, with and
 * without the reason write failing. The staff note lives in its own
 * service-role-only table, never on the customer-readable bookings row.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

const { db, reslabMock, stripeMock, parkGuardMock, sentry, order, sendEmail } = await vi.hoisted(async () => {
  const { FakeSupabase } = await import("@/lib/booking/__tests__/supabase-fake");
  return {
    db: new FakeSupabase(),
    reslabMock: { cancelReservation: vi.fn() },
    stripeMock: { getPaymentIntent: vi.fn(), getPaymentIntentWithCharge: vi.fn(), createRefund: vi.fn(), cancelPaymentIntent: vi.fn() },
    parkGuardMock: { updateReservation: vi.fn() },
    sentry: { captureAPIError: vi.fn(), captureParkGuardError: vi.fn() },
    order: [] as string[],
    sendEmail: vi.fn(async () => ({ success: true })),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { email: "admin@example.com" } } }) },
  }),
  createAdminClient: async () => db,
}));
vi.mock("@/config/admin", () => ({ isAdminEmail: () => true }));
vi.mock("@/lib/reslab/client", () => ({ reslab: reslabMock }));
vi.mock("@/lib/stripe/client", () => stripeMock);
vi.mock("@/lib/resend/send-cancellation-confirmation", () => ({
  sendCancellationConfirmation: sendEmail,
}));
vi.mock("@/lib/sentry", () => sentry);
// The lot-facing notice (4b plan §3.4) has its own tests (direct/lot-notice);
// here it is a recorded call, never a network or DB side effect.
const lotNotice = vi.hoisted(() => ({ sendLotCancelNotice: vi.fn(async () => "not_claimed"), sendLotBookingNotice: vi.fn(async () => "not_claimed") }));
vi.mock("@/lib/direct/lot-notice", () => lotNotice);
vi.mock("@/lib/parkguard/client", () => ({
  parkGuard: parkGuardMock,
  ParkGuardError: class extends Error {},
}));

import { POST } from "../route";
import {
  adminRefundOptions,
  adminRefundRequestFlags,
  paidOnlineCents,
  type AdminRefundRow,
} from "@/lib/cancellation/admin-refund-choice";

const PG_ROW = {
  protection_plan: "parkguard",
  protection_plan_price: "12.99",
  protection_plan_wholesale: "6.00",
  pg_identifier: "pg_1",
};

function seed(over: Record<string, unknown> = {}) {
  db.tables.bookings = [
    {
      id: "b1",
      reslab_reservation_number: "RTL1",
      status: "confirmed",
      location_name: "Lot",
      location_address: "1 Way",
      check_in: "2030-06-15 10:00:00",
      check_out: "2030-06-20 10:00:00",
      grand_total: "90.00",
      triply_service_fee: "5.95",
      protection_plan: null,
      protection_plan_price: null,
      protection_plan_wholesale: null,
      pg_identifier: null,
      stripe_payment_intent_id: "pi_1",
      cancel_claimed_at: null,
      cancel_state: null,
      cancellation_reason: null,
      cancelled_by: null,
      ...over,
    },
  ];
  db.tables.booking_cancellation_notes = [];
}

const req = (body: Record<string, unknown>) =>
  new NextRequest("https://x.test/api/admin/bookings/cancel", {
    method: "POST",
    body: JSON.stringify({ reservationNumber: "RTL1", ...body }),
    headers: { "Content-Type": "application/json" },
  });

const row = () => db.tables.bookings[0];
const failReasonWrite = () =>
  db.failWhen("bookings", "update", (p) => !!p && "cancelled_by" in p, "no column");

beforeEach(() => {
  seed();
  db.clearFailures();
  db.log = [];
  lotNotice.sendLotCancelNotice.mockClear();
  order.length = 0;
  reslabMock.cancelReservation.mockReset().mockImplementation(async () => {
    order.push(`reslab:reason=${String(row().cancellation_reason)}`);
    return { cancelled: true };
  });
  stripeMock.getPaymentIntent.mockReset().mockResolvedValue({ status: "succeeded", amount_received: 10_000 });
  stripeMock.getPaymentIntentWithCharge
    .mockReset()
    .mockResolvedValue({
      status: "succeeded",
      amount_received: 10_000,
      latest_charge: { amount: 10_000, amount_captured: 10_000, amount_refunded: 0 },
    });
  stripeMock.createRefund.mockReset().mockImplementation(async () => {
    order.push(`refund:by=${String(row().cancelled_by)}`);
    return { id: "re_1" };
  });
  stripeMock.cancelPaymentIntent.mockReset();
  parkGuardMock.updateReservation.mockReset().mockResolvedValue({});
  sentry.captureAPIError.mockReset();
  sentry.captureParkGuardError.mockReset();
  sendEmail.mockReset().mockResolvedValue({ success: true });
});

/** Every 400 must happen before ANY side effect: no DB access at all, no Stripe, no PG. */
function expectNoSideEffects() {
  expect(db.log).toEqual([]);
  expect(reslabMock.cancelReservation).not.toHaveBeenCalled();
  expect(stripeMock.getPaymentIntent).not.toHaveBeenCalled();
  expect(stripeMock.getPaymentIntentWithCharge).not.toHaveBeenCalled();
  expect(stripeMock.createRefund).not.toHaveBeenCalled();
  expect(parkGuardMock.updateReservation).not.toHaveBeenCalled();
  expect(row().cancel_claimed_at).toBeNull();
  expect(row().cancel_state).toBeNull();
  expect(row().status).toBe("confirmed");
}

describe("POST /api/admin/bookings/cancel — reason is required", () => {
  it("missing reason → 400, and NOTHING happens (no DB read/write, no claim, no ResLab, no refund)", async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/reason is required/i);
    expectNoSideEffects();
  });

  it("'unknown' and made-up reasons are rejected for admins, with no side effects", async () => {
    for (const reason of ["unknown", "because"]) {
      const res = await POST(req({ reason }));
      expect(res.status).toBe(400);
    }
    expectNoSideEffects();
  });

  it("a note over 500 characters → 400 before any side effect", async () => {
    const res = await POST(req({ reason: "other", note: "x".repeat(501) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/500/);
    expectNoSideEffects();
  });
});

describe("POST /api/admin/bookings/cancel — attribution", () => {
  it("records reason + cancelled_by=admin BEFORE ResLab and the refund; the note goes to its own table", async () => {
    const res = await POST(req({ reason: "lot_turned_away", note: "  gate closed at 3am  ", refundServiceFee: true }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, reasonRecorded: true, noteRecorded: true });
    expect(order).toEqual(["reslab:reason=lot_turned_away", "refund:by=admin"]);
    expect(row()).toMatchObject({
      status: "refunded",
      cancellation_reason: "lot_turned_away",
      cancelled_by: "admin",
    });
    // The staff note is NOT on the customer-readable bookings row.
    expect(Object.keys(row())).not.toContain("cancellation_note");
    expect(db.tables.booking_cancellation_notes).toEqual([
      expect.objectContaining({ booking_id: "b1", note: "gate closed at 3am" }),
    ]);
  });

  it("no note given → noteRecorded is null and the notes table is untouched", async () => {
    const res = await POST(req({ reason: "plans_changed" }));
    expect(res.status).toBe(200);
    expect((await res.json()).noteRecorded).toBeNull();
    expect(db.tables.booking_cancellation_notes).toEqual([]);
    expect(db.log.filter((l) => l.table === "booking_cancellation_notes")).toEqual([]);
  });

  it("a failed reason write does not stop the cancel, is reported to Sentry, and is NOT claimed as recorded", async () => {
    failReasonWrite();
    const res = await POST(req({ reason: "plans_changed", note: "call the lot" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.reasonRecorded).toBe(false);
    // The note write is independent of the reason write.
    expect(body.noteRecorded).toBe(true);
    expect(body.results.errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/cancellation reason NOT recorded/)]),
    );
    expect(row().status).toBe("refunded");
    expect(row().cancellation_reason).toBeNull();
    expect(row().cancelled_by).toBeNull();
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 94.05, "admin-cancel:pi_1");
    expect(
      sentry.captureAPIError.mock.calls.some((c) =>
        /cancellation reason not recorded for RTL1/.test(String((c[0] as Error).message)),
      ),
    ).toBe(true);
  });

  it("a failed note write does not stop the cancel and is NOT claimed as recorded", async () => {
    db.failOnce("booking_cancellation_notes", "insert", "relation does not exist", "42P01");
    const res = await POST(req({ reason: "other", note: "rude on the phone" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, reasonRecorded: true, noteRecorded: false });
    expect(body.results.errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/admin note NOT recorded/)]),
    );
    expect(row()).toMatchObject({ status: "refunded", cancellation_reason: "other", cancelled_by: "admin" });
    expect(db.tables.booking_cancellation_notes).toEqual([]);
    // Never the note text in Sentry.
    for (const c of sentry.captureAPIError.mock.calls) {
      expect(String((c[0] as Error).message)).not.toMatch(/rude on the phone/);
    }
  });
});

/**
 * The money is unchanged by the reason feature. $100.00 received, $5.95 service
 * fee, Park Guard premium $12.99 with $6.00 wholesale:
 *   standard cancel  → refund 100 − 5.95 − 6.00 = 88.05, fee retained
 *   full refund      → refund 100.00, fee refunded
 * Each case is run with the reason write healthy AND failing; the refund
 * arguments must be byte-identical.
 */
describe("POST /api/admin/bookings/cancel — money is unchanged by the reason feature", () => {
  it.each([
    ["healthy reason write", false],
    ["failed reason write", true],
  ])("standard cancel with Park Guard: refund 88.05, PG synced, fee retained (%s)", async (_label, fail) => {
    seed(PG_ROW);
    if (fail) failReasonWrite();
    const res = await POST(req({ reason: "plans_changed" }));
    expect(res.status).toBe(200);
    // Proves the injected failure actually fired in the failing variant.
    expect((await res.json()).reasonRecorded).toBe(!fail);
    expect(stripeMock.createRefund).toHaveBeenCalledTimes(1);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 88.05, "admin-cancel:pi_1");
    expect(parkGuardMock.updateReservation).toHaveBeenCalledTimes(1);
    expect(parkGuardMock.updateReservation).toHaveBeenCalledWith("b1", { status: "cancelled" });
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: false, pg_identifier: null });
  });

  it.each([
    ["healthy reason write", false],
    ["failed reason write", true],
  ])("full refund with Park Guard: refund 100.00, PG synced, fee refunded (%s)", async (_label, fail) => {
    seed(PG_ROW);
    if (fail) failReasonWrite();
    const res = await POST(req({ reason: "lot_turned_away", refundServiceFee: true }));
    expect(res.status).toBe(200);
    expect((await res.json()).reasonRecorded).toBe(!fail);
    expect(stripeMock.createRefund).toHaveBeenCalledTimes(1);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 100, "admin-cancel:pi_1");
    expect(parkGuardMock.updateReservation).toHaveBeenCalledWith("b1", { status: "cancelled" });
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: true, pg_identifier: null });
  });

  it("policy refund (free cancellation) with Park Guard: refund 94.00 — fee refunded, PG wholesale still withheld", async () => {
    seed(PG_ROW);
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(res.status).toBe(200);
    expect(stripeMock.createRefund).toHaveBeenCalledTimes(1);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 94, "admin-cancel:pi_1");
    expect(parkGuardMock.updateReservation).toHaveBeenCalledWith("b1", { status: "cancelled" });
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: true });
  });

  it("policy refund without Park Guard: refund 100.00, fee refunded", async () => {
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(res.status).toBe(200);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 100, "admin-cancel:pi_1");
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: true });
  });

  it("an earlier partial refund is netted out (policy refund, no Park Guard): $100 paid, $20 already back → refund 80.00", async () => {
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: 10_000,
      latest_charge: { amount: 10_000, amount_captured: 10_000, amount_refunded: 2_000 },
    });
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(res.status).toBe(200);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 80, "admin-cancel:pi_1");
  });

  it("an earlier partial refund is netted out (standard cancel with Park Guard): 100 − 5.95 − 6 − 3 → 85.05", async () => {
    seed(PG_ROW);
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: 10_000,
      latest_charge: { amount: 10_000, amount_captured: 10_000, amount_refunded: 300 },
    });
    const res = await POST(req({ reason: "plans_changed" }));
    expect(res.status).toBe(200);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 85.05, "admin-cancel:pi_1");
  });

  it("re-drive after THIS cancel's refund already landed (policy, Park Guard): no second refund, row refunded + fee flag set", async () => {
    seed(PG_ROW);
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: 10_000,
      latest_charge: { amount: 10_000, amount_captured: 10_000, amount_refunded: 9_400 },
    });
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(res.status).toBe(200);
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect((await res.json()).message).toContain("already refunded $94.00 earlier");
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: true });
    expect(parkGuardMock.updateReservation).toHaveBeenCalledWith("b1", { status: "cancelled" });
  });

  it("an earlier refund covering the standard target: no refund, row refunded, fee kept (flag false)", async () => {
    seed(PG_ROW);
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: 10_000,
      latest_charge: { amount: 10_000, amount_captured: 10_000, amount_refunded: 8_805 },
    });
    const res = await POST(req({ reason: "plans_changed" }));
    expect(res.status).toBe(200);
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: false });
  });

  it("a released / expired authorization (canceled PI, charge shows amount_refunded == amount) is NOT a refund: cancelled, no refund claim", async () => {
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "canceled",
      amount_received: 0,
      latest_charge: { amount: 10_000, amount_captured: 0, amount_refunded: 10_000 },
    });
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    const body = await res.json();
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(body.message).not.toContain("already refunded");
    expect(row()).toMatchObject({ status: "cancelled", service_fee_refunded: false });
  });

  it("a $0 target (fee + PG wholesale ≥ captured) with an unrelated earlier refund stays 'cancelled — no refund was due'", async () => {
    seed(PG_ROW);
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: 1_000,
      latest_charge: { amount: 1_000, amount_captured: 1_000, amount_refunded: 200 },
    });
    const res = await POST(req({ reason: "plans_changed" }));
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "cancelled" });
    expect((await res.json()).message).not.toContain("already refunded");
  });

  it("PaymentIntent lookup throws → no refund, 207, Sentry", async () => {
    stripeMock.getPaymentIntentWithCharge.mockRejectedValue(new Error("stripe down"));
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(res.status).toBe(207);
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(sentry.captureAPIError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("lookup failed after ResLab release") }),
      expect.anything()
    );
  });

  it("refund history unreadable (charge not expanded) → 409 BEFORE any side effect: no ResLab cancel, no refund, row untouched", async () => {
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: 10_000,
      latest_charge: "ch_unexpanded",
    });
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(res.status).toBe(409);
    expect(reslabMock.cancelReservation).not.toHaveBeenCalled();
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "confirmed" });
    expect(sentry.captureAPIError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("charge is unreadable") }),
      expect.anything()
    );
  });

  it("refund history unreadable only at the refund step (pre-check read failed) → no refund, 207, Sentry — never a guess", async () => {
    stripeMock.getPaymentIntentWithCharge
      .mockRejectedValueOnce(new Error("blip"))
      .mockResolvedValueOnce({ status: "succeeded", amount_received: 10_000, latest_charge: "ch_unexpanded" });
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(res.status).toBe(207);
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(sentry.captureAPIError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("prior refunds unknown") }),
      expect.anything()
    );
  });

  it("full refund and policy refund together → 400 before any side effect", async () => {
    const res = await POST(req({ reason: "plans_changed", refundServiceFee: true, refundServiceFeeOnly: true }));
    expect(res.status).toBe(400);
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "confirmed" });
  });

  it("standard cancel without Park Guard: refund 94.05 (fee retained), PG never called", async () => {
    const res = await POST(req({ reason: "found_cheaper" }));
    expect(res.status).toBe(200);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 94.05, "admin-cancel:pi_1");
    expect(parkGuardMock.updateReservation).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: false });
  });
});

describe("POST /api/admin/bookings/cancel — direct lots + environment guards (plan 4b §9 H-C/H-D)", () => {
  it("a direct booking never calls ResLab and is refunded with the standard-cancel money", async () => {
    seed({
      ...PG_ROW,
      reslab_reservation_number: "TRP-AB12CD34",
      inventory_source: "direct",
      livemode: false,
      customers: { email: "c@example.com", first_name: "Case", last_name: "Test" },
    });
    const res = await POST(
      new NextRequest("https://x.test/api/admin/bookings/cancel", {
        method: "POST",
        body: JSON.stringify({ reservationNumber: "TRP-AB12CD34", reason: "found_cheaper" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(res.status).toBe(200);
    expect(reslabMock.cancelReservation).not.toHaveBeenCalled();
    // Parity with the ResLab standard cancel: 100 − 5.95 fee − 6.00 PG wholesale.
    expect(stripeMock.createRefund).toHaveBeenCalledTimes(1);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 88.05, "admin-cancel:pi_1");
    expect(parkGuardMock.updateReservation).toHaveBeenCalledWith("b1", { status: "cancelled" });
    expect(row()).toMatchObject({ status: "refunded", service_fee_refunded: false, pg_identifier: null });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "c@example.com",
        confirmationNumber: "TRP-AB12CD34",
        refundAmount: 88.05,
        wasRefunded: true,
      }),
    );
    expect((await res.json()).results.email).toBe(true);
    // The lot is told, once, after the status write (4b plan §3.4).
    expect(lotNotice.sendLotCancelNotice).toHaveBeenCalledTimes(1);
    expect(lotNotice.sendLotCancelNotice).toHaveBeenCalledWith("pi_1");
  });

  it("the lot notice runs AFTER the status write — the row it reads is already terminal", async () => {
    seed({
      reslab_reservation_number: "TRP-AB12CD34",
      inventory_source: "direct",
      livemode: false,
    });
    const seenStatus: unknown[] = [];
    lotNotice.sendLotCancelNotice.mockImplementationOnce(async () => {
      seenStatus.push(row().status);
      return "not_claimed";
    });
    const res = await POST(
      new NextRequest("https://x.test/api/admin/bookings/cancel", {
        method: "POST",
        body: JSON.stringify({ reservationNumber: "TRP-AB12CD34", reason: "found_cheaper" }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(res.status).toBe(200);
    expect(lotNotice.sendLotCancelNotice).toHaveBeenCalledTimes(1);
    expect(lotNotice.sendLotCancelNotice).toHaveBeenCalledWith("pi_1");
    expect(seenStatus).toHaveLength(1);
    expect(["cancelled", "refunded"]).toContain(seenStatus[0]);
  });

  it("a ResLab row read without inventory_source still calls ResLab (and never a lot notice)", async () => {
    await POST(req({ reason: "found_cheaper" }));
    expect(reslabMock.cancelReservation).toHaveBeenCalledWith("RTL1");
    expect(lotNotice.sendLotCancelNotice).not.toHaveBeenCalled();
  });

  it("a booking paid in the other Stripe mode is refused before any side effect", async () => {
    seed({ livemode: true });
    const res = await POST(req({ reason: "found_cheaper" }));
    expect(res.status).toBe(409);
    expect(reslabMock.cancelReservation).not.toHaveBeenCalled();
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "confirmed", cancel_claimed_at: null, cancelled_by: null });
  });

  it("a pre-015 row (NULL livemode = live) is refused under a test key — staging must not cancel it", async () => {
    seed({ livemode: null });
    const res = await POST(req({ reason: "found_cheaper" }));
    expect(res.status).toBe(409);
    expect(reslabMock.cancelReservation).not.toHaveBeenCalled();
    expect(stripeMock.getPaymentIntent).not.toHaveBeenCalled();
  expect(stripeMock.getPaymentIntentWithCharge).not.toHaveBeenCalled();
    expect(row().cancel_claimed_at).toBeNull();
  });

  describe("on a production (LIVE) key", () => {
    beforeEach(() => {
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_x");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("a staging TEST booking (livemode:false) → 409, staff wording, no claim, no ResLab, no refund", async () => {
      seed({ livemode: false });
      const res = await POST(req({ reason: "found_cheaper" }));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/other environment/);
      expect(stripeMock.getPaymentIntent).not.toHaveBeenCalled();
  expect(stripeMock.getPaymentIntentWithCharge).not.toHaveBeenCalled();
      expect(reslabMock.cancelReservation).not.toHaveBeenCalled();
      expect(stripeMock.createRefund).not.toHaveBeenCalled();
      expect(sendEmail).not.toHaveBeenCalled();
      expect(row()).toMatchObject({
        status: "confirmed",
        cancel_claimed_at: null,
        cancel_state: null,
        cancelled_by: null,
      });
    });

    it("a pre-015 NULL row is cancelled exactly as before", async () => {
      seed({ livemode: null });
      const res = await POST(req({ reason: "found_cheaper" }));
      expect(res.status).toBe(200);
      expect(reslabMock.cancelReservation).toHaveBeenCalledWith("RTL1");
      expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 94.05, "admin-cancel:pi_1");
    });
  });

  it("source and number disagreeing is refused before any side effect", async () => {
    seed({ inventory_source: "direct" });
    const res = await POST(req({ reason: "found_cheaper" }));
    expect(res.status).toBe(500);
    expect(reslabMock.cancelReservation).not.toHaveBeenCalled();
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect(row().cancel_claimed_at).toBeNull();
  });
});

/**
 * The response says what THIS request refunded (Dec 20, 2026): the admin
 * dialog's choices are row-based estimates, so the result box shows the figure
 * Stripe accepted. Additive: the money calls are the ones the tests above pin.
 */
describe("POST /api/admin/bookings/cancel — refundedNow in the response", () => {
  it("a standard cancel reports the refund it issued (94.05)", async () => {
    const res = await POST(req({ reason: "plans_changed" }));
    expect(res.status).toBe(200);
    expect((await res.json()).refundedNow).toBe(94.05);
  });

  it("a policy refund with Park Guard reports 94.00", async () => {
    seed(PG_ROW);
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect((await res.json()).refundedNow).toBe(94);
  });

  it("a refund that went out is reported even when a later step failed (Park Guard sync → 207)", async () => {
    seed(PG_ROW);
    parkGuardMock.updateReservation.mockRejectedValue(new Error("pg down"));
    const res = await POST(req({ reason: "plans_changed" }));
    expect(res.status).toBe(207);
    expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", 88.05, "admin-cancel:pi_1");
    expect((await res.json()).refundedNow).toBe(88.05);
  });

  it("an earlier refund already covering the target reports 0 refunded now", async () => {
    seed(PG_ROW);
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: 10_000,
      latest_charge: { amount: 10_000, amount_captured: 10_000, amount_refunded: 9_400 },
    });
    const res = await POST(req({ reason: "plans_changed", refundServiceFeeOnly: true }));
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect((await res.json()).refundedNow).toBe(0);
  });

  it("a refund call that throws reports null (unknown), never a definite 0 (207)", async () => {
    stripeMock.createRefund.mockRejectedValue(new Error("socket hang up"));
    const res = await POST(req({ reason: "plans_changed" }));
    expect(res.status).toBe(207);
    expect((await res.json()).refundedNow).toBeNull();
  });

  it("an uncaptured hold is released, not refunded: 0 refunded now", async () => {
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "requires_capture",
      amount_received: 0,
      latest_charge: { amount: 10_000, amount_captured: 0, amount_refunded: 0 },
    });
    stripeMock.cancelPaymentIntent.mockResolvedValue({ status: "canceled" });
    const res = await POST(req({ reason: "plans_changed" }));
    expect(stripeMock.cancelPaymentIntent).toHaveBeenCalledWith("pi_1");
    expect(stripeMock.createRefund).not.toHaveBeenCalled();
    expect((await res.json()).refundedNow).toBe(0);
  });
});

/**
 * The admin dialog's estimate for each choice equals what this route refunds
 * for the flags that choice sends, when the row matches the Stripe charge (a
 * normally captured booking, no earlier refund). Ties the dialog's module to
 * the route, so a change to the route's withholding the dialog doesn't follow
 * fails here.
 */
describe("POST /api/admin/bookings/cancel — the dialog's estimates match the route", () => {
  const rows: Array<[string, AdminRefundRow]> = [
    ["no Park Guard (Dec 20 screenshot)", { grand_total: "100.91", triply_service_fee: "6.05", protection_plan: null, protection_plan_price: null, protection_plan_wholesale: null, due_at_location: "0", discount_amount: null }],
    ["Park Guard Plan A", { grand_total: "81.06", triply_service_fee: "5.95", protection_plan: "parkguard", protection_plan_price: "12.99", protection_plan_wholesale: "6.00", due_at_location: "0", discount_amount: null }],
    ["Park Guard Plan B", { grand_total: "60.00", triply_service_fee: "5.95", protection_plan: "parkguard", protection_plan_price: "7.99", protection_plan_wholesale: "4.00", due_at_location: "0", discount_amount: null }],
    ["promo discount", { grand_total: "88.40", triply_service_fee: "6.19", protection_plan: null, protection_plan_price: null, protection_plan_wholesale: null, due_at_location: "0", discount_amount: "7.36" }],
    ["pay at the lot", { grand_total: "120.00", triply_service_fee: "7.00", protection_plan: null, protection_plan_price: null, protection_plan_wholesale: null, due_at_location: "100.00", discount_amount: null }],
  ];
  const cases = rows.flatMap(([label, r]) =>
    adminRefundOptions(r).map((o) => [`${label}: ${o.choice}`, r, o] as const),
  );

  it.each(cases)("%s", async (_label, r, o) => {
    seed({ ...r, pg_identifier: r.protection_plan ? "pg_1" : null });
    const paid = paidOnlineCents(r);
    stripeMock.getPaymentIntentWithCharge.mockResolvedValue({
      status: "succeeded",
      amount_received: paid,
      latest_charge: { amount: paid, amount_captured: paid, amount_refunded: 0 },
    });
    const res = await POST(req({ reason: "plans_changed", ...adminRefundRequestFlags(o.choice, r) }));
    expect(res.status).toBe(200);
    expect(o.refundCents).not.toBeNull();
    if (o.refundCents === 0) {
      expect(stripeMock.createRefund).not.toHaveBeenCalled();
    } else {
      expect(stripeMock.createRefund).toHaveBeenCalledWith("pi_1", (o.refundCents ?? 0) / 100, "admin-cancel:pi_1");
    }
    expect((await res.json()).refundedNow).toBe((o.refundCents ?? 0) / 100);
  });
});
