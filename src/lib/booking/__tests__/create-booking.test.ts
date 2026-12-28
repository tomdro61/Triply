/**
 * P0 tests for the booking engine.
 *
 * These encode the invariants that four review passes established. The rule they
 * all serve, stated once:
 *
 *   No path may end with money taken and no booking, or a booking with no money.
 *
 * Every case below is a specific way that was violated at some point during
 * development. They exist so the next round of fixes cannot quietly re-break
 * them — four passes each found bugs introduced by the previous pass's fixes,
 * and nothing but tests stops a fifth.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { FakeSupabase } from "./supabase-fake";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BookingConfirmationEmail } from "@/lib/resend/templates/booking-confirmation";
import { __setAuthUserLookupForTests, LOOKUP_TIMEOUT_MS } from "../customer-link";

// ---------------------------------------------------------------------------
// Mocks. ReslabError is kept REAL — classification is instanceof-based, and a
// fake class would silently reclassify every ambiguous timeout as definitive.
// ---------------------------------------------------------------------------

const db = new FakeSupabase();

const stripeMock = {
  paymentIntents: {
    retrieve: vi.fn(),
    capture: vi.fn(),
    cancel: vi.fn(),
  },
};
const capturePaymentIntent = vi.fn();
const cancelPaymentIntent = vi.fn();
const createRefund = vi.fn();

const reslabMock = {
  createReservation: vi.fn(),
  getReservation: vi.fn(),
  getCost: vi.fn(),
  // persistBooking's single fallback fetch for timezone + coordinates. Absent
  // from the mock it threw "not a function" (swallowed) and every airport test
  // would have passed with NULL, proving nothing.
  getLocation: vi.fn(),
};

vi.mock("@/lib/booking/reconciliation-alert", () => ({
  RECONCILIATION_ALERT_COLUMNS: "stripe_payment_intent_id, livemode, customer, location_name, airport_code, from_date, to_date, reslab_reservation_number, inventory_source",
  alertNeedsReconciliation: vi.fn(async () => ({ team: "discord", customer: "sent" })),
  scheduleReconciliationAlert: vi.fn(async () => undefined),
}));
vi.mock("@/lib/booking/property-down-alert", () => ({
  schedulePropertyDownAlert: vi.fn(async () => undefined),
}));
vi.mock("@/lib/supabase/server", () => ({
  createAdminClient: async () => db,
}));

vi.mock("@/lib/stripe/client", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/stripe/client")
  >("@/lib/stripe/client");
  return {
    stripe: stripeMock,
    capturePaymentIntent,
    cancelPaymentIntent,
    createRefund,
    // The refund-state predicate is pure logic worth exercising for real.
    paymentIntentRefundState: actual.paymentIntentRefundState,
  };
});

vi.mock("@/lib/reslab/client", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/reslab/client")
  >("@/lib/reslab/client");
  return { reslab: reslabMock, ReslabError: actual.ReslabError, isReslabSignInFailure: actual.isReslabSignInFailure, stripHtml: actual.stripHtml };
});

vi.mock("@/lib/resend/send-booking-confirmation", () => ({
  // The real sender resolves { success, emailId } and never throws on a Resend
  // error; fulfilment only counts an accepted send as sent.
  sendBookingConfirmation: vi.fn(async () => ({ success: true, emailId: "em_1" })),
}));
vi.mock("@/lib/resend/send-admin-booking-notification", () => ({
  sendAdminBookingNotification: vi.fn(async () => undefined),
}));
vi.mock("@/lib/parkguard/client", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/parkguard/client")
  >("@/lib/parkguard/client");
  return { ...actual, parkGuard: { captureReservation: vi.fn(), updateReservation: vi.fn() } };
});
vi.mock("@/lib/sentry", () => ({
  capturePaymentError: vi.fn(),
  captureBookingError: vi.fn(),
  captureParkGuardError: vi.fn(),
  captureAPIError: vi.fn(),
  capturePaymentCompare: vi.fn(),
}));
// Only flush is watched (an unrecorded reservation number is flushed to Sentry
// before the next write); the rest of the SDK stays real.
vi.mock("@sentry/nextjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/nextjs")>()),
  flush: vi.fn(async () => true),
}));

const { createBooking, PaymentNotConfirmedError, shouldStripeRedeliver } =
  await import("../create-booking");
const { ReslabError } = await import("@/lib/reslab/client");
const { parkGuard } = await import("@/lib/parkguard/client");
const { captureBookingError, capturePaymentError } = await import("@/lib/sentry");
const { sendBookingConfirmation } = await import("@/lib/resend/send-booking-confirmation");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PI = "pi_test_123";
const FROM = "2026-08-14 10:00:00";
const TO = "2026-08-18 14:00:00";

function pendingRow(over: Record<string, unknown> = {}) {
  return {
    stripe_payment_intent_id: PI,
    status: "pending",
    reslab_reservation_number: null,
    claimed_at: null,
    email_sent: false,
    livemode: false,
    location_id: 42,
    costs_token: "tok_1",
    from_date: FROM,
    to_date: TO,
    parking_type_id: 7,
    customer: {
      firstName: "Ada",
      lastName: "Lovelace",
      email: "Ada.Lovelace@Example.com",
      phone: "555-0100",
    },
    vehicle: {
      make: "Volvo",
      model: "XC60",
      color: "Blue",
      licensePlate: "ABC123",
      state: "NY",
    },
    extra_fields: null,
    location_name: "Lot A",
    location_address: "1 Road",
    airport_code: "JFK",
    inventory_source: "reslab",
    subtotal: "80.00",
    tax_total: "5.00",
    fees_total: "3.00",
    grand_total: "88.00",
    triply_service_fee: "6.00",
    user_id: null,
    has_protection_plan: false,
    protection_plan_code: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  };
}

function paymentIntent(over: Record<string, unknown> = {}) {
  return {
    id: PI,
    status: "requires_capture",
    amount: 9400,
    livemode: false,
    metadata: { customerEmail: "Ada.Lovelace@Example.com" },
    latest_charge: null,
    ...over,
  };
}

function reslabReservation(num = "RTL999") {
  return {
    reservation_number: num,
    cancelled: false,
    history: [
      {
        id: 1,
        grand_total: 88,
        due_at_location_total: 20,
        subtotal: 80,
        total_tax: 5,
        total_fees: 3,
        location: {
          id: 42,
          name: "Lot A",
          address: "1 Road",
          city: "Queens",
          state: { code: "NY" },
          zip_code: "11430",
        },
        dates: [],
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.tables = { pending_bookings: [], bookings: [], cart_claims: [], customers: [] };
  db.log = [];
  db.signalled = [];
  // A failure a test injected but never consumed must not fail the next test.
  db.clearFailures();
  reslabMock.getCost.mockResolvedValue({
    costs_token: "tok_2",
    reservation: {
      sold_out: false,
      sub_total: 80,
      fees_total: 3,
      tax_total: 5,
      grand_total: 88,
      due_at_location: 20,
    },
  });
  reslabMock.createReservation.mockResolvedValue(reslabReservation());
  reslabMock.getLocation.mockResolvedValue(undefined);
  // Echo the requested number, as the real GET does — otherwise the resume
  // test would pass even if the engine looked up the wrong reservation.
  reslabMock.getReservation.mockImplementation(async (num: string) =>
    reslabReservation(num)
  );
  capturePaymentIntent.mockResolvedValue({ status: "succeeded" });
  cancelPaymentIntent.mockResolvedValue({ status: "canceled" });
  createRefund.mockResolvedValue({ id: "re_1" });
});

const reconciliationAlerts = async () => {
  const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
  return vi.mocked(scheduleReconciliationAlert);
};
const paymentErrorCalls = () => vi.mocked(capturePaymentError).mock.calls;

// ---------------------------------------------------------------------------

describe("the refund gate (G1)", () => {
  it("never books a PaymentIntent that already carries a refund", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({
        status: "succeeded",
        latest_charge: { amount_refunded: 9400 },
      })
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("already_refunded");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("refuses without asserting a refund happened when the state is undeterminable", async () => {
    // A succeeded PI with no charge: we cannot tell. Writing a terminal
    // `refunded_after_capture` here would permanently block a customer who
    // actually paid, on the basis of a read that failed.
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", latest_charge: null })
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("needs_reconciliation");
    expect(out).toMatchObject({ retryable: true });
    expect(db.tables.pending_bookings[0].status).not.toBe("refunded_after_capture");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });
});

describe("idempotency", () => {
  it("returns the existing reservation instead of booking twice", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "processing" })]);
    db.seed("bookings", [
      { stripe_payment_intent_id: PI, reslab_reservation_number: "RTL111" },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "already_exists", reservationNumber: "RTL111" });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("reports a completed row as already_exists, never as a failure", async () => {
    // Omitting this case told a paying customer whose booking WORKED that it had
    // failed, as a terminal screen with no retry.
    db.seed("pending_bookings", [
      pendingRow({ status: "completed", reslab_reservation_number: "RTL222" }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "complete", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "already_exists", reservationNumber: "RTL222" });
  });

  it("never fabricates an empty reservation number for a completed row", async () => {
    db.seed("pending_bookings", [
      pendingRow({ status: "completed", reslab_reservation_number: null }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "complete", stripePaymentIntentId: PI });

    // `?? ""` here built /confirmation/?lot=... — a broken URL for a paid customer.
    if (out.kind === "already_exists") {
      expect(out.reservationNumber).not.toBe("");
    } else {
      expect(out.kind).toBe("needs_reconciliation");
    }
  });
});

describe("the mutex", () => {
  it("refuses to proceed while another caller holds a fresh claim", async () => {
    db.seed("pending_bookings", [
      pendingRow({ status: "processing", claimed_at: new Date().toISOString() }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("in_progress");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });

  it("steals a claim that has gone stale, so a dead browser cannot strand a booking", async () => {
    db.seed("pending_bookings", [
      pendingRow({
        status: "processing",
        claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
  });

  it("treats a database fault as retryable, never as benign contention", async () => {
    // The defect this pins: `{ data: null }` means both "no row matched" and
    // "the query failed". Reading the second as the first made a degraded DB
    // look like "someone else is working on it" while money was already gone.
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failOnce("pending_bookings", "update", "connection reset");

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("needs_reconciliation");
    expect(out).toMatchObject({ retryable: true });
    expect(out.kind === "needs_reconciliation" && out.reason).toContain("claim");
  });
});

describe("the resume path", () => {
  it("adopts an existing reservation instead of creating a second one", async () => {
    // ResLab has no idempotency key, so re-creating here double-books a real
    // customer at a real lot.
    db.seed("pending_bookings", [
      pendingRow({
        status: "processing",
        claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        reslab_reservation_number: "RTL777",
      }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "created", reservationNumber: "RTL777" });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(reslabMock.getReservation).toHaveBeenCalledWith("RTL777");
  });

  it("re-fetches rather than fabricating, so due_at_location is never silently zero", async () => {
    db.seed("pending_bookings", [
      pendingRow({
        status: "processing",
        claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        reslab_reservation_number: "RTL777",
      }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    // The stub-cast version stored 0 here and emailed the customer "$0 due at
    // the lot" when they actually owed money on arrival.
    expect(db.tables.bookings[0].due_at_location).toBe(20);
  });

  it("stays retryable when the re-fetch fails, because a GET cannot double-book", async () => {
    db.seed("pending_bookings", [
      pendingRow({
        status: "processing",
        claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        reslab_reservation_number: "RTL777",
      }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getReservation.mockRejectedValue(new ReslabError(502, "upstream"));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    // Must NOT be poisoned — a later attempt has to be able to finish this.
    expect(db.tables.pending_bookings[0].status).toBe("pending");
  });
});

describe("what ResLab is sent", () => {
  it("sends exactly the extra-field map the pending route validated before the charge", async () => {
    db.seed("pending_bookings", [
      pendingRow({ extra_fields: { return_flight_number: "N/A", license_plate_number: "ABC123" } }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(reslabMock.createReservation).toHaveBeenCalledWith(
      expect.objectContaining({
        car_make: "Volvo",
        car_model: "XC60",
        car_makemodel: "Volvo XC60",
        car_color: "Blue",
        license_plate: "ABC123",
        license_plate_state: "NY",
        return_flight_number: "N/A",
        license_plate_number: "ABC123",
      })
    );
  });
});

describe("ResLab failure classification", () => {
  it("redacts customer data from the stored ResLab rejection but keeps the field names", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(
      new ReslabError(
        422,
        'API request failed: {"message":"Validation failed for ada@example.com, plate ABC1234, phone 617-555-0134","errors":{"vehicle_make":["required"],"return_flight_number":["required"]}}'
      )
    );

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    const row = db.tables.pending_bookings[0] as { last_error: string | null };
    expect(row.last_error).toMatch(/ — HTTP 422: /); // "<customer message> — HTTP 422: <redacted body> [fields: …]"
    expect(row.last_error).toContain("[fields: vehicle_make, return_flight_number]");
    expect(row.last_error).not.toMatch(/example.com|ABC1234|555-0134/);
  });

  it("releases the authorization on a definitive rejection", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(
      new ReslabError(409, 'API request failed: {"message":"Sold out"}')
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("sold_out");
    expect(cancelPaymentIntent).toHaveBeenCalledWith(PI);
    expect(createRefund).not.toHaveBeenCalled(); // never captured — cancel, don't refund
    expect(db.tables.bookings).toHaveLength(0);
  });

  it.each([
    ["an aborted request", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["a 5xx", new ReslabError(502, "bad gateway")],
    ["a 429", new ReslabError(429, "slow down")],
  ])("leaves the money alone on %s, because a reservation may exist", async (_label, err) => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(err);

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("needs_reconciliation");
    // The whole point: no cancel, no refund, and above all no retry.
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
  });

  it("never re-attempts a reservation once the row is needs_reconciliation", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "needs_reconciliation" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });
});

describe("capture — the moment money moves", () => {
  it("captures only after ResLab has confirmed a reservation", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const order = reslabMock.createReservation.mock.invocationCallOrder[0];
    const captureOrder = capturePaymentIntent.mock.invocationCallOrder[0];
    expect(order).toBeLessThan(captureOrder);
  });

  it("defers every side effect while the payment is still settling", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "processing" })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("deferred");
    // Creating the reservation here made a billable commitment before the money
    // was known to arrive, and payment_failed could not release it.
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
    // The mutex is handed back so the settle-time re-drive isn't stalled 90s.
    expect(db.tables.pending_bookings[0].status).toBe("pending");
    // ...but the cart stays claimed, so a retry can't book the same cart.
    expect(db.tables.cart_claims.filter((c) => c.released_at == null)).toHaveLength(1);
  });

  it("does not roll back when a capture error turns out to have captured", async () => {
    // Stripe can capture and then drop the HTTP response. Rolling back here
    // deletes a booking the customer has already paid for.
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve
      .mockResolvedValueOnce(paymentIntent())
      .mockResolvedValueOnce(paymentIntent({ status: "succeeded" }));
    capturePaymentIntent.mockRejectedValue(new Error("network blip"));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
  });

  it("skips capture for a PaymentIntent that already succeeded", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", latest_charge: { amount_refunded: 0 } })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });
});

describe("payment state", () => {
  it.each(["requires_payment_method", "requires_action"])(
    "refuses to fulfil a PaymentIntent in %s",
    async (status) => {
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status }));

      await expect(
        createBooking({ source: "client", stripePaymentIntentId: PI })
      ).rejects.toBeInstanceOf(PaymentNotConfirmedError);
      expect(reslabMock.createReservation).not.toHaveBeenCalled();
    }
  );

  // Since PR 1 (part C): a canceled PaymentIntent is answered, not thrown — it
  // was never captured, so "not charged" is a fact, and a webhook redelivery
  // for it no longer ends in an error that asks Stripe to redeliver again.
  it("never fulfils a canceled PaymentIntent: answers 'not charged'", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "canceled" }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: expect.stringMatching(/You have not been charged/) });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });
});

describe("price integrity", () => {
  it("refuses to book above the authorized amount", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ amount: 9400 }));
    reslabMock.getCost.mockResolvedValue({
      costs_token: "tok_2",
      reservation: {
        sold_out: false,
        sub_total: 120,
        fees_total: 3,
        tax_total: 5,
        grand_total: 140,
        due_at_location: 20,
      },
    });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).toHaveBeenCalled();
  });

  it("applies the promo discount, so a discounted booking is not read as price drift", async () => {
    // Without this, EVERY promo-code booking was blocked with "the price changed
    // while you were checking out".
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({
        // online = grand_total 88 + serviceFee 6 − due 20 − discount 8 = 66
        amount: 6600,
        metadata: { customerEmail: "a@b.com", discountPercent: "10" },
      })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
  });

  it("records the promo code + discount, derived from the real Stripe charge (migration 016)", async () => {
    // The discount was charged by Stripe but not stored, so admin overstated
    // "Paid online". discount_amount is derived from pi.amount so it reconciles
    // to Stripe EXACTLY: pre-discount online (88+6−20 = 74) − charged (66) = 8.00.
    // promo_code stored uppercased.
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({
        amount: 6600,
        metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" },
      })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const booking = db.tables.bookings[0];
    expect(booking.discount_amount).toBe(8); // 74 − 66, matches Stripe exactly
    expect(booking.promo_code).toBe("SAVE10");
  });

  it("derives the discount from the charge to the CENT (not re-rounded percent×subtotal)", async () => {
    // Regression lock for the reviewed 1¢ drift. pre-discount online = 74.00;
    // Stripe actually charged 66.01, so the true discount is 7.99. A percent×
    // subtotal re-round (round(80×10)/100) would wrongly store 8.00 and understate
    // "Paid online" by a cent. Deriving from pi.amount stores exactly 7.99.
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({
        amount: 6601,
        metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" },
      })
    );

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(db.tables.bookings[0].discount_amount).toBe(7.99);
  });

  it("stores no promo when none was applied (discount_amount defaults to 0)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    const booking = db.tables.bookings[0];
    expect(booking.discount_amount).toBe(0);
    expect(booking.promo_code ?? null).toBeNull();
  });

  it("writes bookings.livemode from the PaymentIntent — live charge (migration 034)", async () => {
    // The only staging/prod marker on the shared bookings table. Fulfilment
    // omitted it from Oct 5, 2026, so every booking was NULL and a staging test
    // booking would have counted as live revenue in the admin numbers.
    db.seed("pending_bookings", [pendingRow({ livemode: true })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ livemode: true }));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].livemode).toBe(true);
  });

  it("writes bookings.livemode from the PaymentIntent — test-mode charge", async () => {
    // The staged row deliberately disagrees: the charge itself is the source of
    // truth, so a call site reading the pending row instead would fail here.
    db.seed("pending_bookings", [pendingRow({ livemode: true })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ livemode: false }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].livemode).toBe(false);
  });

  it("releases the payment when the lot sold out during checkout", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getCost.mockResolvedValue({
      costs_token: "tok_2",
      reservation: {
        sold_out: true,
        sub_total: 80,
        fees_total: 3,
        tax_total: 5,
        grand_total: 88,
        due_at_location: 20,
      },
    });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("sold_out");
    expect(cancelPaymentIntent).toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
  });
});

describe("duplicate carts", () => {
  it("refuses a concurrent PaymentIntent while another live cart_claim holds the cart", async () => {
    // Prevention lives in the cart_claims lock, NOT in a bookings-table heuristic.
    // A different PI holds a LIVE claim on this exact cart → the new PI must lose
    // and be released, never fulfilled.
    db.seed("pending_bookings", [pendingRow()]);
    db.seed("cart_claims", [
      {
        id: "cc1",
        cart_key: ["test", "ada.lovelace@example.com", 42, FROM, TO, 7].join("|"),
        stripe_payment_intent_id: "pi_concurrent_other",
        claimed_at: new Date().toISOString(),
        released_at: null,
        livemode: false,
      },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("suspected_duplicate");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).toHaveBeenCalledWith(PI);
  });

  it("ALLOWS a second vehicle at the same lot and dates (there is no bookings-table auto-refund)", async () => {
    // Every reservation is number_of_spots: 1, so a family parking two cars MUST
    // check out twice with the identical email+lot+dates. A prior revision matched
    // that tuple in the bookings table and auto-refunded the second booking as a
    // duplicate — refunding real customers (and, with no livemode filter, live
    // customers from staging tests). That heuristic was removed; only a live
    // cart_claims collision blocks, and a completed prior booking released its
    // claim, so the second vehicle proceeds. Even booked the SAME instant.
    db.seed("customers", [{ id: "c1", email: "Ada.Lovelace@Example.com" }]);
    db.seed("bookings", [
      {
        customer_id: "c1",
        stripe_payment_intent_id: "pi_first_vehicle",
        reslab_reservation_number: "RTL555",
        reslab_location_id: 42,
        check_in: FROM,
        check_out: TO,
        status: "confirmed",
        created_at: new Date().toISOString(), // same day — the case that used to fail
      },
    ]);
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("keeps staging and production carts apart on the shared database", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    db.seed("cart_claims", [
      {
        id: "cc1",
        // Same cart identity, LIVE mode — must not collide with this test-mode PI.
        cart_key: ["live", "ada.lovelace@example.com", 42, FROM, TO, 7].join("|"),
        stripe_payment_intent_id: "pi_live_other",
        claimed_at: new Date().toISOString(),
        released_at: null,
        livemode: true,
      },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ livemode: false })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
  });
});

describe("emails", () => {
  it("sends only on a genuinely new booking", async () => {
    const { sendBookingConfirmation } = await import(
      "@/lib/resend/send-booking-confirmation"
    );
    db.seed("pending_bookings", [pendingRow({ status: "processing" })]);
    db.seed("bookings", [
      { stripe_payment_intent_id: PI, reslab_reservation_number: "RTL111" },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(sendBookingConfirmation).not.toHaveBeenCalled();
  });

  it("does not re-send when the row already recorded one", async () => {
    const { sendBookingConfirmation } = await import(
      "@/lib/resend/send-booking-confirmation"
    );
    db.seed("pending_bookings", [pendingRow({ email_sent: true })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(sendBookingConfirmation).not.toHaveBeenCalled();
  });

  it("records the email as sent only when Resend accepted it (the sender reports failure by RETURNING, not throwing)", async () => {
    const { sendBookingConfirmation } = await import(
      "@/lib/resend/send-booking-confirmation"
    );
    vi.mocked(sendBookingConfirmation).mockResolvedValueOnce({ success: false, error: new Error("resend 500") });
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.pending_bookings[0].email_sent).toBe(false);
    expect(capturePaymentError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("confirmation email did not send") }),
      expect.anything()
    );
  });

  it("an accepted send is recorded", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(db.tables.pending_bookings[0].email_sent).toBe(true);
  });
});

describe("capture failure — reservation live, must never roll back", () => {
  it("escalates (not roll back) when re-retrieve shows the capture did NOT happen", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve
      .mockResolvedValueOnce(paymentIntent()) // step 1
      .mockResolvedValueOnce(paymentIntent()); // re-retrieve after capture throw → still requires_capture
    capturePaymentIntent.mockRejectedValue(new Error("capture network error"));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    // The reservation exists and is unpaid — never cancel/refund it blindly.
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("capture_ambiguous");
  });

  it("escalates when the capture result is entirely unknown (re-retrieve fails)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve
      .mockResolvedValueOnce(paymentIntent())
      .mockRejectedValueOnce(new Error("stripe unreachable")); // re-retrieve throws
    capturePaymentIntent.mockRejectedValue(new Error("capture network error"));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
  });
});

describe("already-captured path (PI already succeeded: a Link payment from before 2026-12-04, or the break-glass)", () => {
  it("REFUNDS (not cancels) when ResLab definitively rejects an already-captured PI, and says so (never 'not charged')", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", latest_charge: { amount_refunded: 0 } })
    );
    reslabMock.createReservation.mockRejectedValue(
      new ReslabError(409, 'API request failed: {"message":"Sold out"}')
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    // Not `sold_out`: both routes word that "You have not been charged".
    expect(out).toMatchObject({ kind: "failed" });
    if (out.kind !== "failed") return;
    expect(out.userMessage).toMatch(/^This parking option sold out .* We've refunded your payment in full/);
    expect(out.userMessage).not.toMatch(/not been charged/);
    // Money already moved → refund, never a hold-cancel.
    expect(createRefund).toHaveBeenCalledWith(PI, undefined, `refund:${PI}`);
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("refunded_sold_out");
  });
});

describe("booking insert failure classification", () => {
  it("is RETRYABLE for a transient DB error after capture (self-heals on re-drive)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failOnce("bookings", "insert", "connection reset");

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
  });

  it("is NON-retryable for a Postgres constraint violation (would fail identically forever)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    // 23514 = CHECK violation — deterministic; retrying burns Stripe's budget.
    db.failOnce("bookings", "insert", "check constraint violated", "23514");

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
  });
});

describe("shouldStripeRedeliver — the 503-vs-2xx contract", () => {
  it("asks for redelivery only where a later attempt can help", () => {
    expect(shouldStripeRedeliver({ kind: "in_progress" })).toBe(true);
    expect(shouldStripeRedeliver({ kind: "deferred" })).toBe(true);
    expect(
      shouldStripeRedeliver({ kind: "needs_reconciliation", reason: "db", retryable: true })
    ).toBe(true);
  });

  it("does NOT redeliver terminal outcomes (retrying would double-book or is pointless)", () => {
    expect(
      shouldStripeRedeliver({ kind: "needs_reconciliation", reason: "reslab", retryable: false })
    ).toBe(false);
    expect(shouldStripeRedeliver({ kind: "already_exists", reservationNumber: "R" })).toBe(false);
    expect(shouldStripeRedeliver({ kind: "already_refunded" })).toBe(false);
    expect(shouldStripeRedeliver({ kind: "sold_out" })).toBe(false);
    expect(shouldStripeRedeliver({ kind: "suspected_duplicate" })).toBe(false);
    expect(shouldStripeRedeliver({ kind: "failed", reason: "x", userMessage: "y" })).toBe(false);
  });
});

describe("Park Guard tiers (migration 021)", () => {
  // The PaymentIntent's metadata pair is what fulfilment books; the staged
  // row's tier is advisory. Fixtures carry both so each test says which wins.
  const meta = (extra: Record<string, string> = {}) => ({
    customerEmail: "Ada.Lovelace@Example.com",
    ...extra,
  });

  it("persists the tier snapshot, enrols Park Guard on the charged tier, and tells the customer the same thing (Plan B)", async () => {
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "B" })]);
    // 88 + 6 − 20 parking-only = 74, plus the $7.99 premium = 81.99 < the $94 hold.
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 9400, metadata: meta({ protectionPlanCode: "B", protectionPlanPrice: "7.99" }) })
    );
    vi.mocked(parkGuard.captureReservation).mockResolvedValue({ pg_identifier: "PG-B-1", message: "ok" });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const booking = db.tables.bookings[0];
    // Display name for emails/pages, code for PG, charged premium + wholesale for money.
    expect(booking.protection_plan).toBe("$500 Protection");
    expect(booking.protection_plan_code).toBe("B");
    expect(booking.protection_plan_price).toBe(7.99);
    expect(booking.protection_plan_wholesale).toBe(4);
    // Park Guard gets the contractual code for THIS tier, never the display name
    // and never Plan A by default.
    expect(parkGuard.captureReservation).toHaveBeenCalledWith(
      expect.objectContaining({ protection_plan: "Plan B", protection_plan_price: 7.99 })
    );
    // The email of record and the API response say the same tier at the same price.
    expect(sendBookingConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ protectionPlan: "$500 Protection", protectionPlanPrice: 7.99 })
    );
    expect(out.kind === "created" && out.reservation).toMatchObject({
      protectionPlan: "$500 Protection",
      protectionPlanPrice: 7.99,
    });
    expect(capturePaymentError).not.toHaveBeenCalled();
  });

  it("writes no tier columns at all on a no-protection booking", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    const booking = db.tables.bookings[0];
    expect(booking.protection_plan ?? null).toBeNull();
    expect(booking.protection_plan_code ?? null).toBeNull();
    expect(booking.protection_plan_wholesale ?? null).toBeNull();
    expect(parkGuard.captureReservation).not.toHaveBeenCalled();
  });

  it("books what the PaymentIntent was charged for, not the stale row: row says C, Stripe holds A", async () => {
    // Declined card → the customer switches Plan C → Plan A → retries. The row
    // from the first attempt still says C; the hold and its metadata say A.
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "C" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 8699, metadata: meta({ protectionPlanCode: "A", protectionPlanPrice: "12.99" }) })
    );
    vi.mocked(parkGuard.captureReservation).mockResolvedValue({ pg_identifier: "PG-A-2", message: "ok" });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0]).toMatchObject({
      protection_plan: "$1,000 Protection",
      protection_plan_code: "A",
      protection_plan_price: 12.99,
      protection_plan_wholesale: 6,
    });
    expect(parkGuard.captureReservation).toHaveBeenCalledWith(
      expect.objectContaining({ protection_plan: "Plan A", protection_plan_price: 12.99 })
    );
    // …and the disagreement is loud, because it means a bug or a tampered request.
    expect(capturePaymentError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/tier mismatch/) }),
      expect.anything()
    );
  });

  it("does not record or enrol protection the PaymentIntent never carried, even if the row claims it", async () => {
    // Reverse direction: row says B, Stripe holds parking-only (the customer
    // dropped protection before retrying). Nothing was charged → nothing booked.
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "B" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ amount: 7400 }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].protection_plan ?? null).toBeNull();
    expect(parkGuard.captureReservation).not.toHaveBeenCalled();
    expect(capturePaymentError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/tier mismatch/) }),
      expect.anything()
    );
  });

  it("records the CHARGED premium, not the live retail: a pre-tier $10.99 PaymentIntent fulfils as Plan A at $10.99", async () => {
    // Staged by the pre-tier code (no tier column) on a PaymentIntent the old
    // update-pi stamped with a price only. The live Plan A retail is $12.99;
    // using it would trip the drift guard (84.99 hold < 74 + 12.99) and, on
    // the ResLab-wobble branch, record a price Stripe never took.
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: null })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 8499, metadata: meta({ protectionPlanPrice: "10.99" }) })
    );
    vi.mocked(parkGuard.captureReservation).mockResolvedValue({ pg_identifier: "PG-A-1", message: "ok" });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0]).toMatchObject({
      protection_plan_code: "A",
      protection_plan_price: 10.99,
      protection_plan_wholesale: 6,
    });
    expect(parkGuard.captureReservation).toHaveBeenCalledWith(
      expect.objectContaining({ protection_plan: "Plan A", protection_plan_price: 10.99 })
    );
    expect(sendBookingConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ protectionPlan: "$1,000 Protection", protectionPlanPrice: 10.99 })
    );
    // Both the row rule and the PI rule announce themselves so ops can count the window.
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/pre-tier/) }),
      expect.anything()
    );
    // Row and PI agree (both Plan A) — no mismatch alert.
    expect(capturePaymentError).not.toHaveBeenCalled();
  });

  it("refuses to fulfil a contradictory row (a tier code on a row that says no protection)", async () => {
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: false, protection_plan_code: "B" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ amount: 9400 }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    // An unparseable staged row is terminal (needs_reconciliation): money is
    // held, nothing was booked, and a retry would fail identically.
    expect(out.kind).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
  });

  it("treats a MISSING protection_plan_code column (migration 021 not applied yet) as retryable, never terminal", async () => {
    // A dead-browser fulfilment that lands minutes before the migration must
    // be re-driven once the column exists — not retired to needs_reconciliation.
    const row: Record<string, unknown> = { ...pendingRow({ has_protection_plan: false }) };
    delete row.protection_plan_code;
    db.seed("pending_bookings", [row]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("needs_reconciliation");
    expect(out).toMatchObject({ retryable: true });
    expect(out.kind === "needs_reconciliation" && out.reason).toContain("migration 021");
    expect(shouldStripeRedeliver(out)).toBe(true);
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
  });

  it("refuses an inconsistent PaymentIntent protection pair and releases the hold", async () => {
    // A code with no price: nothing downstream may guess what was sold.
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "A" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 8699, metadata: meta({ protectionPlanCode: "A" }) })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
    expect(out.kind === "failed" && out.userMessage).toBe(
      "We couldn't verify your protection selection. You have not been charged — please start your booking again."
    );
  });

  it("an inconsistent protection pair on an AUTO-CAPTURED payment: refunded, and the customer is told so", async () => {
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "A" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", amount: 8699, latest_charge: { amount_refunded: 0 }, metadata: meta({ protectionPlanCode: "A" }) })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(createRefund).toHaveBeenCalled();
    expect(out.kind === "failed" && out.userMessage).toBe(
      "We couldn't verify your protection selection. We've refunded your payment in full — refunds take 5–10 business days to appear on your statement. Please start your booking again."
    );
  });

  it("counts the charged premium in the price-drift guard (a parking price rise still blocks a tier booking)", async () => {
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "A" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 8699, metadata: meta({ protectionPlanCode: "A", protectionPlanPrice: "12.99" }) })
    );
    // Parking rose from 88 to 140 since authorization: fresh = 140 + 6 − 20 + 12.99 > 86.99.
    reslabMock.getCost.mockResolvedValue({
      costs_token: "tok_2",
      reservation: { sold_out: false, sub_total: 120, fees_total: 3, tax_total: 5, grand_total: 140, due_at_location: 20 },
    });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Attribution + derived airport (migration 023)
// ---------------------------------------------------------------------------

describe("attribution (migration 023)", () => {
  const ATTR = {
    v: 1 as const,
    first: { src: "google", med: "cpc", click: "gclid:x", land: "/new-york-jfk/airport-parking", at: 1 },
    apt: "JFK",
  };
  // PARK AC JFK — ~2 mi from JFK. Strings, as ResLab returns them.
  const LOT_JFK = { id: 42, latitude: "40.6675", longitude: "-73.7845", timezone: { code: "America/New_York" } };

  function clientPayload() {
    const r = pendingRow();
    return {
      locationId: r.location_id,
      costsToken: r.costs_token,
      fromDate: r.from_date,
      toDate: r.to_date,
      parkingTypeId: r.parking_type_id,
      customer: r.customer,
      vehicle: r.vehicle,
      locationName: r.location_name,
      locationAddress: r.location_address,
      airportCode: "RESLAB",
      subtotal: 80,
      taxTotal: 5,
      feesTotal: 3,
      grandTotal: 88,
      triplyServiceFee: 6,
      userId: null,
      stripePaymentIntentId: PI,
      protectionPlanCode: null,
    };
  }

  it("a webhook fulfilment from a staged row carries attribution, channel and a derived airport", async () => {
    // THE regression this pins: attribution rides OUTSIDE BookingPayload. Inside
    // it, reservationSchema would strip it on every dead-browser path.
    db.seed("pending_bookings", [pendingRow({ attribution: ATTR })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getLocation.mockResolvedValue(LOT_JFK);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const b = db.tables.bookings[0];
    expect(b.attribution).toEqual(ATTR);
    expect(b.channel).toBe("paid_search");
    // Derived from the lot's coordinates — never the client's "RESLAB".
    expect(b.airport_code).toBe("JFK");
    // ONE fetch serves timezone AND coordinates (the fixture's embedded
    // location carries neither) — never the shared location-list sweep.
    expect(reslabMock.getLocation).toHaveBeenCalledTimes(1);
    expect(b.location_timezone).toBe("America/New_York");
  });

  it("no cookie: NULL attribution and channel; airport still derived; booking succeeds", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getLocation.mockResolvedValue(LOT_JFK);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const b = db.tables.bookings[0];
    expect(b.attribution).toBeNull();
    expect(b.channel).toBeNull();
    expect(b.airport_code).toBe("JFK");
  });

  it("the client route cookie is the fallback for a row staged without attribution", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getLocation.mockResolvedValue(LOT_JFK);

    const out = await createBooking({
      source: "client",
      stripePaymentIntentId: PI,
      payload: clientPayload(),
      attribution: ATTR,
    });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].attribution).toEqual(ATTR);
    expect(db.tables.bookings[0].channel).toBe("paid_search");
  });

  it("the ROW wins over the client cookie when both exist", async () => {
    const rowAttr = { ...ATTR, first: { src: "newsletter", med: "email", land: "/", at: 1 } };
    db.seed("pending_bookings", [pendingRow({ attribution: rowAttr })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({
      source: "client",
      stripePaymentIntentId: PI,
      payload: clientPayload(),
      attribution: ATTR,
    });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].channel).toBe("email");
  });

  it("the embedded reservation location coordinates are used with NO extra fetch", async () => {
    db.seed("pending_bookings", [pendingRow({ attribution: ATTR })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const res = reslabReservation();
    res.history[0].location = { ...res.history[0].location, ...LOT_JFK } as unknown as typeof res.history[0]["location"];
    reslabMock.createReservation.mockResolvedValue(res);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].airport_code).toBe("JFK");
    expect(reslabMock.getLocation).not.toHaveBeenCalled();
  });

  it("the searched airport wins in a multi-airport metro; a stale one falls through to nearest", async () => {
    // A Long-Island-City hotel lot: nearer LGA, but the customer searched JFK.
    const LIC = { id: 42, latitude: "40.75", longitude: "-73.95", timezone: { code: "America/New_York" } };
    db.seed("pending_bookings", [pendingRow({ attribution: { ...ATTR, apt: "JFK" } })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getLocation.mockResolvedValue(LIC);
    let out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].airport_code).toBe("JFK");

    db.tables = { pending_bookings: [], bookings: [], cart_claims: [], customers: [] };
    db.seed("pending_bookings", [pendingRow({ attribution: { ...ATTR, apt: "BOS" } })]);
    out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].airport_code).toBe("LGA");
  });

  it("an invalid-cookie marker is stored as-is with a NULL channel", async () => {
    db.seed("pending_bookings", [pendingRow({ attribution: { v: null, invalid: true } })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].attribution).toEqual({ v: null, invalid: true });
    expect(db.tables.bookings[0].channel).toBeNull();
  });

  it("corrupt attribution JSON never fails the money-committed insert", async () => {
    // {v:1} with no `first` fails the persisted-shape parser at the row
    // boundary and is stored as the invalid marker — it never reaches the
    // classifier, and the booking is unaffected. (The classifier's own
    // try/catch is exercised by the partners-read-error test below.)
    db.seed("pending_bookings", [pendingRow({ attribution: { v: 1 } })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getLocation.mockResolvedValue(LOT_JFK);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings).toHaveLength(1);
    expect(db.tables.bookings[0].attribution).toEqual({ v: null, invalid: true });
    expect(db.tables.bookings[0].channel).toBeNull();
    expect(db.tables.bookings[0].airport_code).toBe("JFK");
  });

  it("unresolvable coordinates: NULL airport, never a guess, booking succeeds", async () => {
    db.seed("pending_bookings", [pendingRow({ attribution: ATTR })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getLocation.mockRejectedValue(new Error("ResLab 502"));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    // apt is known (JFK) but unverifiable — still NULL.
    expect(db.tables.bookings[0].airport_code).toBeNull();
    expect(db.tables.bookings[0].channel).toBe("paid_search");
  });

  it("a partner tag earns the partner channel only for an ACTIVE partner", async () => {
    const tagged = { ...ATTR, first: { src: "partner-416", med: "referral", land: "/", at: 1 } };
    db.seed("partners", [{ reslab_location_id: 416, is_active: true }]);
    db.seed("pending_bookings", [pendingRow({ attribution: tagged })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    let out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].channel).toBe("partner");

    db.tables = { pending_bookings: [], bookings: [], cart_claims: [], customers: [], partners: [] };
    db.seed("pending_bookings", [pendingRow({ attribution: tagged })]);
    out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].channel).toBe("referral");
  });
});

describe("attribution (migration 023) — review pass 1 additions", () => {
  const ATTR = {
    v: 1 as const,
    first: { src: "google", med: "cpc", click: "gclid:x", land: "/new-york-jfk/airport-parking", at: 1 },
    apt: "JFK",
  };
  const LOT_JFK = { id: 42, latitude: "40.6675", longitude: "-73.7845", timezone: { code: "America/New_York" } };

  it("an INACTIVE partner does not earn partner credit (the is_active filter is load-bearing)", async () => {
    const tagged = { ...ATTR, first: { src: "partner-416", med: "referral", land: "/", at: 1 } };
    db.seed("partners", [{ reslab_location_id: 416, is_active: false }]);
    db.seed("pending_bookings", [pendingRow({ attribution: tagged })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].channel).toBe("referral");
  });

  it("a partners-table read error leaves the channel UNKNOWN (null) and is captured — never a silent 'referral'", async () => {
    const tagged = { ...ATTR, first: { src: "partner-416", med: "referral", land: "/", at: 1 } };
    db.seed("partners", [{ reslab_location_id: 416, is_active: true }]);
    db.seed("pending_bookings", [pendingRow({ attribution: tagged })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failOnce("partners", "select", "connection reset");

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].channel).toBeNull();
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("partners lookup failed") }),
      expect.objectContaining({ confirmationNumber: "RTL999" })
    );
  });

  it("the browser path with NO staged row writes attribution onto the pending row it self-creates", async () => {
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.getLocation.mockResolvedValue(LOT_JFK);
    const r = pendingRow();
    const payload = {
      locationId: r.location_id, costsToken: r.costs_token, fromDate: r.from_date, toDate: r.to_date,
      parkingTypeId: r.parking_type_id, customer: r.customer, vehicle: r.vehicle,
      locationName: r.location_name, locationAddress: r.location_address, airportCode: "RESLAB",
      subtotal: 80, taxTotal: 5, feesTotal: 3, grandTotal: 88, triplyServiceFee: 6,
      userId: null, stripePaymentIntentId: PI, protectionPlanCode: null,
    };

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI, payload, attribution: ATTR });

    expect(out.kind).toBe("created");
    expect(db.tables.pending_bookings[0].attribution).toEqual(ATTR);
    expect(db.tables.bookings[0].channel).toBe("paid_search");
  });

  it("a coordinate-only fetch failure never wipes a timezone the reservation already supplied", async () => {
    // Reservation carries tz but no coords → one getLocation for coords → it
    // fails → tz must survive (the self-cancel gate depends on it).
    db.seed("pending_bookings", [pendingRow({ attribution: ATTR })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const res = reslabReservation();
    res.history[0].location = { ...res.history[0].location, timezone: { code: "America/New_York" } } as unknown as typeof res.history[0]["location"];
    reslabMock.createReservation.mockResolvedValue(res);
    reslabMock.getLocation.mockRejectedValue(new Error("ResLab 502"));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].location_timezone).toBe("America/New_York");
    expect(db.tables.bookings[0].airport_code).toBeNull();
  });

  it("a row whose attribution JSONB does not match the persisted schema is stored as the invalid marker", async () => {
    db.seed("pending_bookings", [pendingRow({ attribution: { v: 1, first: { at: "not-a-number" } } })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].attribution).toEqual({ v: null, invalid: true });
    expect(db.tables.bookings[0].channel).toBeNull();
  });
});


describe("customer linking at fulfilment — the account-takeover fix (2026-09-24)", () => {
  beforeEach(() => {
    db.tables = { pending_bookings: [], bookings: [], cart_claims: [], customers: [] };
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
  });
  afterEach(() => __setAuthUserLookupForTests(null));

  it("does NOT attach a victim's existing customer row to the booker's account when the booker's email differs (the attack)", async () => {
    db.seed("customers", [{ id: "victim", email: "Ada.Lovelace@Example.com", user_id: null }]);
    // Staged by the pending route from the ATTACKER's session; the typed email is the victim's.
    db.seed("pending_bookings", [pendingRow({ user_id: "attacker-uid" })]);
    __setAuthUserLookupForTests(async (id) =>
      id === "attacker-uid" ? { verifiedEmail: "attacker@example.com" } : null
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const victim = db.tables.customers.find((c) => c.id === "victim");
    expect(victim?.user_id).toBeNull();
    // No second row was created for the victim's email either.
    expect(db.tables.customers.filter((c) => String(c.email).toLowerCase() === "ada.lovelace@example.com")).toHaveLength(1);
  });

  it("links a guest customer row to the account whose VERIFIED email is that address (the legitimate case)", async () => {
    db.seed("customers", [{ id: "ada", email: "Ada.Lovelace@Example.com", user_id: null }]);
    db.seed("pending_bookings", [pendingRow({ user_id: "ada-uid" })]);
    __setAuthUserLookupForTests(async (id) =>
      id === "ada-uid" ? { verifiedEmail: "ada.lovelace@example.com" } : null
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.customers.find((c) => c.id === "ada")?.user_id).toBe("ada-uid");
  });

  it("never overwrites a row that already belongs to a different account", async () => {
    db.seed("customers", [{ id: "ada", email: "Ada.Lovelace@Example.com", user_id: "someone-else" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: "ada-uid" })]);
    __setAuthUserLookupForTests(async (id) =>
      id === "ada-uid"
        ? { verifiedEmail: "ada.lovelace@example.com" }
        : id === "someone-else"
          ? { verifiedEmail: "someone@example.com" }
          : null
    );

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(db.tables.customers.find((c) => c.id === "ada")?.user_id).toBe("someone-else");
    // The booker's verified email IS the address, so the booking goes to a
    // new row linked to the booker, not the other account's row.
    const filedUnder = db.tables.customers.find((c) => c.id === db.tables.bookings[0].customer_id);
    expect(filedUnder?.id).not.toBe("ada");
    expect(filedUnder?.user_id).toBe("ada-uid");
  });

  it("a signed-in booker using a different email gets a plain guest row for that address, not one attached to their account", async () => {
    db.seed("pending_bookings", [pendingRow({ user_id: "booker-uid" })]);
    __setAuthUserLookupForTests(async () => ({ verifiedEmail: "booker@example.com" }));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const row = db.tables.customers.find((c) => String(c.email).toLowerCase() === "ada.lovelace@example.com");
    expect(row).toBeDefined();
    expect(row?.user_id ?? null).toBeNull();
  });

  it("a signed-in booker's OWN row is used for a booking under someone else's email, and the other person's name/phone do not overwrite the account holder's", async () => {
    db.seed("customers", [
      { id: "booker", email: "booker@example.com", first_name: "Bo", last_name: "Oker", phone: "111", user_id: "booker-uid" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: "booker-uid" })]);
    const lookup = vi.fn(async () => ({ verifiedEmail: "booker@example.com" }));
    __setAuthUserLookupForTests(lookup);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const booker = db.tables.customers.find((c) => c.id === "booker");
    expect(booker?.first_name).toBe("Bo");
    expect(booker?.phone).toBe("111");
    expect(booker?.user_id).toBe("booker-uid");
    expect(db.tables.bookings[0].customer_id).toBe("booker");
    // Already linked → nothing the auth lookup returns can change the outcome, so it is not made.
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a customers SELECT fault (not PGRST116) is reported to Sentry rather than read as 'no customer'", async () => {
    db.seed("customers", [{ id: "ada", email: "Ada.Lovelace@Example.com", user_id: "ada-uid" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: "ada-uid" })]);
    db.failOnce("customers", "select", "connection reset", "08006");
    __setAuthUserLookupForTests(async () => ({ verifiedEmail: "ada.lovelace@example.com" }));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/customers lookup by user_id failed .*connection reset/) }),
      expect.objectContaining({ step: "checkout" })
    );
    // The email lookup then found the row — no duplicate customer was inserted.
    expect(db.tables.customers).toHaveLength(1);
    expect(db.tables.bookings[0].customer_id).toBe("ada");
  });

  it("duplicate customers rows (no UNIQUE on email) are NOT read as 'no customer': the oldest wins, it is reported, and no third row is inserted", async () => {
    db.seed("customers", [
      { id: "newer", email: "Ada.Lovelace@Example.com", user_id: null, created_at: "2026-09-02T00:00:00Z" },
      { id: "older", email: "Ada.Lovelace@Example.com", user_id: null, created_at: "2026-09-01T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.customers).toHaveLength(2);
    expect(db.tables.bookings[0].customer_id).toBe("older");
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/2 customers rows share the same email/) }),
      expect.objectContaining({ step: "checkout" })
    );
  });

  it("a session that lapses between staging and completion does not downgrade the booking to a guest one (the staged server id wins)", async () => {
    db.seed("customers", [{ id: "ada", email: "Ada.Lovelace@Example.com", user_id: "ada-uid" }]);
    const r = pendingRow({ user_id: "ada-uid" });
    db.seed("pending_bookings", [r]);
    __setAuthUserLookupForTests(async () => ({ verifiedEmail: "ada.lovelace@example.com" }));

    // Browser path: the route could not read a session this time, so the
    // server-overwritten payload carries userId: null.
    const out = await createBooking({
      source: "client",
      stripePaymentIntentId: PI,
      payload: {
        locationId: r.location_id,
        costsToken: r.costs_token,
        fromDate: r.from_date,
        toDate: r.to_date,
        parkingTypeId: r.parking_type_id,
        customer: r.customer,
        vehicle: r.vehicle,
        locationName: r.location_name,
        locationAddress: r.location_address,
        airportCode: "RESLAB",
        subtotal: 80,
        taxTotal: 5,
        feesTotal: 3,
        grandTotal: 88,
        triplyServiceFee: 6,
        userId: null,
        stripePaymentIntentId: PI,
        protectionPlanCode: null,
      },
    });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).toBe("ada");
  });

  // A row found by EMAIL is the booker's record only when nobody owns it, or
  // its owner's VERIFIED email is that address — the same rule linking uses.
  it("a guest booking is not filed under an email-matched row owned by an account whose verified email is a different address", async () => {
    db.seed("customers", [
      { id: "owned", email: "Ada.Lovelace@Example.com", user_id: "other-uid", first_name: "Mal", last_name: "Lory", phone: "000", created_at: "2026-02-20T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    __setAuthUserLookupForTests(async (id) => (id === "other-uid" ? { verifiedEmail: "other@example.com" } : null));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const owned = db.tables.customers.find((c) => c.id === "owned");
    expect(owned).toMatchObject({ user_id: "other-uid", first_name: "Mal", last_name: "Lory", phone: "000" });
    const filedUnder = db.tables.customers.find((c) => c.id === db.tables.bookings[0].customer_id);
    expect(filedUnder?.id).not.toBe("owned");
    expect(filedUnder?.user_id ?? null).toBeNull();
    // The owned row was found by email and actively skipped (not missed by the query).
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/customers row owned not used/) }),
      expect.objectContaining({ fingerprint: ["customers-owned-row-skipped", "mismatch"] })
    );
  });

  it("skipping such a row falls through to a newer UNLINKED row for the same address, not a new one", async () => {
    db.seed("customers", [
      { id: "owned", email: "Ada.Lovelace@Example.com", user_id: "other-uid", created_at: "2026-02-20T00:00:00Z" },
      { id: "guest", email: "Ada.Lovelace@Example.com", user_id: null, created_at: "2026-09-01T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    __setAuthUserLookupForTests(async (id) => (id === "other-uid" ? { verifiedEmail: "other@example.com" } : null));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).toBe("guest");
    expect(db.tables.customers).toHaveLength(2);
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/customers row owned not used/) }),
      expect.objectContaining({ fingerprint: ["customers-owned-row-skipped", "mismatch"] })
    );
    // The skipped row is not a duplicate to merge: only one row could take the booking.
    expect(captureBookingError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/dedupe needed/) }),
      expect.anything()
    );
  });

  it("a signed-out booking by an account holder under their own verified email is still filed under their row", async () => {
    db.seed("customers", [
      { id: "ada", email: "Ada.Lovelace@Example.com", user_id: "ada-uid", first_name: "Ada", last_name: "Byron", phone: "999" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    const lookup = vi.fn(async (id: string) => (id === "ada-uid" ? { verifiedEmail: "ada.lovelace@example.com" } : null));
    __setAuthUserLookupForTests(lookup);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).toBe("ada");
    expect(db.tables.customers).toHaveLength(1);
    expect(lookup).toHaveBeenCalledWith("ada-uid");
    // A signed-out booking leaves the account holder's details alone.
    expect(db.tables.customers[0]).toMatchObject({ first_name: "Ada", last_name: "Byron", phone: "999" });
    expect(captureBookingError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/customers row .* not used/) }),
      expect.anything()
    );
  });

  it("an owned row whose account isn't found is skipped and reported under its own fingerprint — not as a mismatch", async () => {
    db.seed("customers", [{ id: "owned", email: "Ada.Lovelace@Example.com", user_id: "gone-uid" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    __setAuthUserLookupForTests(async () => null);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).not.toBe("owned");
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/customers row owned not used .*could not be checked/) }),
      { step: "checkout", fingerprint: ["customers-owned-row-skipped", "unknown"] }
    );
    expect(captureBookingError).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fingerprint: ["customers-owned-row-skipped", "mismatch"] })
    );
  });

  it("a mismatch is reported under its own fingerprint, and no email address reaches Sentry", async () => {
    db.seed("customers", [{ id: "owned", email: "Ada.Lovelace@Example.com", user_id: "other-uid" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    __setAuthUserLookupForTests(async (id) => (id === "other-uid" ? { verifiedEmail: "other@example.com" } : null));

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    const call = vi.mocked(captureBookingError).mock.calls.find(
      ([, ctx]) => JSON.stringify(ctx.fingerprint) === JSON.stringify(["customers-owned-row-skipped", "mismatch"])
    );
    expect(call).toBeDefined();
    expect(call?.[0].message).toMatch(/customers row owned not used .*not this address/);
    expect(call?.[1].level).toBeUndefined();
    for (const [err, ctx] of vi.mocked(captureBookingError).mock.calls) {
      expect(`${err.message} ${JSON.stringify(ctx)}`).not.toMatch(/@/);
    }
  });

  it("makes no auth lookup when the oldest row for the address has no account (guest booker)", async () => {
    db.seed("customers", [
      { id: "guest", email: "Ada.Lovelace@Example.com", user_id: null, created_at: "2026-02-20T00:00:00Z" },
      { id: "owned", email: "Ada.Lovelace@Example.com", user_id: "other-uid", created_at: "2026-09-01T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    const lookup = vi.fn(async () => ({ verifiedEmail: "other@example.com" }));
    __setAuthUserLookupForTests(lookup);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).toBe("guest");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("a guest booking on a row with no account still refreshes that row's name and phone", async () => {
    db.seed("customers", [
      { id: "guest", email: "Ada.Lovelace@Example.com", user_id: null, first_name: "Old", last_name: "Name", phone: "000" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(db.tables.customers[0]).toMatchObject({ first_name: "Ada", phone: "555-0100" });
  });

  it("a signed-in booker's own row for the same address still refreshes their name and phone", async () => {
    db.seed("customers", [
      { id: "ada", email: "Ada.Lovelace@Example.com", user_id: "ada-uid", first_name: "Old", last_name: "Name", phone: "000" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: "ada-uid" })]);
    const lookup = vi.fn(async () => ({ verifiedEmail: "ada.lovelace@example.com" }));
    __setAuthUserLookupForTests(lookup);

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(db.tables.bookings[0].customer_id).toBe("ada");
    expect(db.tables.customers[0]).toMatchObject({ first_name: "Ada", phone: "555-0100" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("when the owner can't be looked up, the booking is still created — under an unlinked row, never the owned one", async () => {
    db.seed("customers", [{ id: "owned", email: "Ada.Lovelace@Example.com", user_id: "other-uid" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    __setAuthUserLookupForTests(async () => {
      throw new Error("GoTrue 503");
    });

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).not.toBe("owned");
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/GoTrue 503/) }),
      expect.objectContaining({ step: "checkout" })
    );
  });
});

// ---------------------------------------------------------------------------
// Which customers row a booking is filed under — the gaps.
// ---------------------------------------------------------------------------
describe("customer filing — multi-row, parallel, bounded, re-drive", () => {
  const E = "Ada.Lovelace@Example.com";
  beforeEach(() => {
    db.tables = { pending_bookings: [], bookings: [], cart_claims: [], customers: [] };
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
  });
  afterEach(() => {
    __setAuthUserLookupForTests(null);
    vi.useRealTimers();
  });
  const filedUnder = () => db.tables.customers.find((c) => c.id === db.tables.bookings[0]?.customer_id);
  const skipReports = () =>
    vi.mocked(captureBookingError).mock.calls.filter(([, ctx]) => ctx.fingerprint?.[0] === "customers-owned-row-skipped");

  // P1 (Critical)
  it.each<[string, (id: string) => Promise<{ verifiedEmail: string | null } | null>]>([
    ["the lookup throws", async () => { throw new Error("GoTrue 503"); }],
    ["the account is not found", async () => null],
  ])("a signed-in booker whose own check is unknown (%s) is never linked — not the matched unlinked row, not a new row", async (_label, impl) => {
    db.seed("customers", [{ id: "victim", email: E, user_id: null, created_at: "2026-02-20T00:00:00Z" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: "attacker-uid" })]);
    __setAuthUserLookupForTests(impl);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).toBe("victim");
    expect(db.tables.customers.find((c) => c.id === "victim")?.user_id ?? null).toBeNull();

    // Same rule on the new-row branch.
    db.tables = { pending_bookings: [pendingRow({ user_id: "attacker-uid", stripe_payment_intent_id: "pi_2" })], bookings: [], cart_claims: [], customers: [] };
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ id: "pi_2" }));
    const out2 = await createBooking({ source: "webhook", stripePaymentIntentId: "pi_2" });
    expect(out2.kind).toBe("created");
    expect(db.tables.customers).toHaveLength(1);
    expect(db.tables.customers[0].user_id ?? null).toBeNull();
  });

  // P2 (High)
  it("after a user_id lookup fault, the booker's own row found by email is used even when their verified email no longer matches it", async () => {
    db.seed("customers", [{ id: "ada", email: E, user_id: "ada-uid", created_at: "2026-02-20T00:00:00Z" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: "ada-uid" })]);
    db.failOnce("customers", "select", "connection reset", "08006");
    const lookup = vi.fn(async () => ({ verifiedEmail: "ada.new@example.com" }));
    __setAuthUserLookupForTests(lookup);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).toBe("ada");
    expect(db.tables.customers).toHaveLength(1);
    expect(lookup).toHaveBeenCalledTimes(1); // the booker's own check — not again as an "owner"
    expect(skipReports()).toHaveLength(0);
  });

  // P3 (High)
  it("scans oldest-first by created_at: skips a mismatch and an unknown, files under the first owned row whose account holds the address — ahead of a newer unlinked row", async () => {
    db.seed("customers", [ // seeded NEWEST first on purpose
      { id: "d-guest", email: E, user_id: null, first_name: "Dee", created_at: "2026-04-01T00:00:00Z" },
      { id: "c-holder", email: E, user_id: "uid-c", first_name: "Cee", phone: "333", created_at: "2026-03-01T00:00:00Z" },
      { id: "b-unknown", email: E, user_id: "uid-b", created_at: "2026-02-01T00:00:00Z" },
      { id: "a-other", email: E, user_id: "uid-a", created_at: "2026-01-01T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    const lookup = vi.fn(async (id: string) =>
      id === "uid-a" ? { verifiedEmail: "someone@example.com" } : id === "uid-c" ? { verifiedEmail: "ada.lovelace@example.com" } : null
    );
    __setAuthUserLookupForTests(lookup);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].customer_id).toBe("c-holder");
    expect(db.tables.customers).toHaveLength(4);
    expect(lookup.mock.calls.map(([id]) => id).sort()).toEqual(["uid-a", "uid-b", "uid-c"]);
    expect(db.tables.customers.find((c) => c.id === "c-holder")).toMatchObject({ user_id: "uid-c", first_name: "Cee", phone: "333" });
    expect(db.tables.customers.find((c) => c.id === "d-guest")).toMatchObject({ user_id: null, first_name: "Dee" });
    // b-unknown is NOT reported: c-holder's account holds the address, and an
    // auth email belongs to one account only, so b's owner can't — the booking
    // is where it belongs and there is nothing to relink.
    expect(skipReports().map(([e, ctx]) => [e.message.match(/customers row (\S+)/)?.[1], ctx.fingerprint?.[1]])).toEqual([
      ["a-other", "mismatch"],
    ]);
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/^2 customers rows share the same email and could each take this booking .*dedupe needed$/) }),
      expect.anything()
    );
    for (const [err, ctx] of vi.mocked(captureBookingError).mock.calls) {
      expect(`${err.message} ${JSON.stringify(ctx)}`).not.toMatch(/@/);
    }
  });

  // P4 (Medium)
  it("one account owning two rows is looked up once and reported once; with nothing usable the booking gets a new unlinked row and no dedupe report", async () => {
    db.seed("customers", [
      { id: "x2", email: E, user_id: "uid-x", created_at: "2026-02-01T00:00:00Z" },
      { id: "x1", email: E, user_id: "uid-x", created_at: "2026-01-01T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    const lookup = vi.fn(async () => ({ verifiedEmail: "x@example.com" }));
    __setAuthUserLookupForTests(lookup);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(skipReports()).toHaveLength(1);
    expect(skipReports()[0][0].message).toMatch(/customers row x1 not used/);
    expect(db.tables.customers).toHaveLength(3);
    expect(["x1", "x2"]).not.toContain(filedUnder()?.id);
    expect(filedUnder()?.user_id ?? null).toBeNull();
    expect(captureBookingError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/dedupe needed/) }),
      expect.anything()
    );
  });

  // P5 (High)
  it("the booker's own check and the owner checks are all in flight before any answers; the unlinked row behind a skipped owned row is linked to the booker", async () => {
    db.seed("customers", [
      { id: "guest", email: E, user_id: null, created_at: "2026-09-01T00:00:00Z" },
      { id: "owned", email: E, user_id: "uid-x", created_at: "2026-02-01T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: "ada-uid" })]);
    const answers: Record<string, { verifiedEmail: string }> = {
      "uid-x": { verifiedEmail: "x@example.com" },
      "ada-uid": { verifiedEmail: "ada.lovelace@example.com" },
    };
    const release: Array<() => void> = [];
    const lookup = vi.fn(
      (id: string) => new Promise<{ verifiedEmail: string } | null>((resolve) => release.push(() => resolve(answers[id] ?? null)))
    );
    __setAuthUserLookupForTests(lookup);

    const run = createBooking({ source: "webhook", stripePaymentIntentId: PI });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2)); // sequential checks stall at 1
    release.forEach((r) => r());
    const out = await run;

    expect(out.kind).toBe("created");
    expect(lookup.mock.calls.map(([id]) => id).sort()).toEqual(["ada-uid", "uid-x"]);
    expect(db.tables.bookings[0].customer_id).toBe("guest");
    expect(db.tables.customers.find((c) => c.id === "guest")?.user_id).toBe("ada-uid");
    expect(db.tables.customers.find((c) => c.id === "owned")?.user_id).toBe("uid-x");
    expect(db.tables.customers).toHaveLength(2);
  });

  // P6 (High)
  it("owner lookups that never answer are cut off together at LOOKUP_TIMEOUT_MS; the booking is still created under an unlinked row", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    db.seed("customers", [
      { id: "a", email: E, user_id: "uid-a", created_at: "2026-01-01T00:00:00Z" },
      { id: "b", email: E, user_id: "uid-b", created_at: "2026-02-01T00:00:00Z" },
      { id: "c", email: E, user_id: "uid-c", created_at: "2026-03-01T00:00:00Z" },
    ]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    const lookup = vi.fn(() => new Promise<never>(() => {}));
    __setAuthUserLookupForTests(lookup);

    let settled = false;
    const run = createBooking({ source: "webhook", stripePaymentIntentId: PI }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS + 1);
    await vi.waitFor(() => expect(settled).toBe(true)); // sequential would need 3 × LOOKUP_TIMEOUT_MS
    const out = await run;

    expect(out.kind).toBe("created");
    expect(["a", "b", "c"]).not.toContain(filedUnder()?.id);
    expect(filedUnder()?.user_id ?? null).toBeNull();
    expect(
      vi.mocked(captureBookingError).mock.calls.filter(([e]) => /auth user lookup timed out after/.test(e.message))
    ).toHaveLength(3);
    expect(skipReports().map(([, ctx]) => ctx.fingerprint?.[1])).toEqual(["unknown", "unknown", "unknown"]);
  });

  // P7 (Medium)
  it("a failed email lookup is reported and the booking still completes, with no auth lookups", async () => {
    db.seed("customers", [{ id: "guest", email: E, user_id: null, created_at: "2026-02-20T00:00:00Z" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    db.failOnce("customers", "select", "connection reset", "08006");
    const lookup = vi.fn(async () => ({ verifiedEmail: "x@example.com" }));
    __setAuthUserLookupForTests(lookup);

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/customers lookup by email failed .*connection reset/) }),
      expect.objectContaining({ step: "checkout" })
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  // P8 (Medium)
  it("a re-drive after a failed bookings insert reuses the unlinked row the first attempt created — one new row, not one per attempt", async () => {
    db.seed("customers", [{ id: "owned", email: E, user_id: "uid-x", created_at: "2026-02-01T00:00:00Z" }]);
    db.seed("pending_bookings", [pendingRow({ user_id: null })]);
    __setAuthUserLookupForTests(async () => ({ verifiedEmail: "x@example.com" }));
    db.failOnce("bookings", "insert", "connection reset");

    const first = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(first).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(db.tables.customers).toHaveLength(2);
    const firstNew = db.tables.customers.find((c) => c.id !== "owned")?.id;

    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "succeeded", latest_charge: { amount_refunded: 0 } }));
    const second = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(second.kind).toBe("created");
    expect(db.tables.customers).toHaveLength(2);
    expect(db.tables.bookings[0].customer_id).toBe(firstNew);
  });
});

describe("inventory source guard (direct lots, A-29/A-31)", () => {
  const resLabPayload = () => {
    const r = pendingRow();
    return {
      locationId: r.location_id,
      costsToken: r.costs_token,
      fromDate: r.from_date,
      toDate: r.to_date,
      parkingTypeId: r.parking_type_id,
      customer: r.customer,
      vehicle: r.vehicle,
      subtotal: 80,
      taxTotal: 5,
      feesTotal: 3,
      grandTotal: 88,
      triplyServiceFee: 6,
      userId: null,
      stripePaymentIntentId: PI,
      protectionPlanCode: null,
    };
  };

  it("a ResLab payload on a DIRECT PaymentIntent (card confirmed without staging) self-creates nothing and books nothing", async () => {
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ metadata: { customerEmail: "Ada.Lovelace@Example.com", inventorySource: "direct", lotId: "direct-1" } })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI, payload: resLabPayload() });

    // 4b-2 (§9 H-A, §10 F-10): the payload is ignored, nothing is self-created,
    // and with no staged row the authorization is RELEASED — the customer is
    // told "not charged", which is now true.
    expect(out).toMatchObject({ kind: "failed", reason: "direct booking was never staged" });
    expect(db.tables.pending_bookings).toHaveLength(0);
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).toHaveBeenCalledWith(PI);
    expect(capturePaymentError).toHaveBeenCalled();
  });

  it("…and if that release throws, it is needs_reconciliation — never 'not charged' (§10 F-10)", async () => {
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ metadata: { customerEmail: "Ada.Lovelace@Example.com", inventorySource: "direct", lotId: "direct-1" } })
    );
    cancelPaymentIntent.mockRejectedValueOnce(new Error("stripe 500"));
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
  });

  it("a direct PaymentIntent whose staged row says ResLab is refused after the claim, with no money moved", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ metadata: { inventorySource: "direct" } }));
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("an unknown inventory source is refused before any write", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ metadata: { inventorySource: "hotel" } }));
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(db.tables.pending_bookings[0].status).toBe("pending");
  });

  it("the webhook path refuses a direct PaymentIntent too", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ metadata: { inventorySource: "direct" } }));
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });

  it("a PaymentIntent stamped inventorySource: reslab books exactly as before", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ metadata: { customerEmail: "Ada.Lovelace@Example.com", inventorySource: "reslab" } })
    );
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out.kind).toBe("created");
  });
});

describe("confirmation-email money invariant (promo bookings)", () => {
  // The customer email states "Total" and "Due at the lot"; the difference is
  // what the card was charged. A promo discount comes off the ONLINE charge, so
  // the email total must subtract it — or a promo customer is told they paid
  // more than Stripe took. The admin notification states the same total.
  for (const amount of [6600, 6601]) {
    it(`totalAmount − dueAtLocation === pi.amount/100 to the cent, and the admin email gets the same total (pi.amount ${amount})`, async () => {
      const { sendAdminBookingNotification } = await import("@/lib/resend/send-admin-booking-notification");
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(
        paymentIntent({ amount, metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" } })
      );

      const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

      expect(out.kind).toBe("created");
      expect(db.tables.bookings[0].discount_amount).toBeGreaterThan(0);
      expect(sendBookingConfirmation).toHaveBeenCalledTimes(1);
      const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
      expect(customer.dueAtLocation).toBe(20);
      // NaN (never 0) if the due amount went missing, so the equality fails loudly.
      expect(Math.round((customer.totalAmount - (customer.dueAtLocation ?? Number.NaN)) * 100)).toBe(amount);
      expect(sendAdminBookingNotification).toHaveBeenCalledTimes(1);
      const admin = vi.mocked(sendAdminBookingNotification).mock.calls[0][0];
      expect(admin.totalAmount).toBe(customer.totalAmount);
      expect(admin.dueAtLocation).toBe(customer.dueAtLocation);
    });
  }
});

describe("admin notification failure", () => {
  // The sender reports its own Resend failure (send-admin-booking-notification.ts),
  // so fulfilment adds nothing — but a refused admin email must never fail the
  // booking or become a money event.
  it("a { success: false } return neither fails the booking nor raises a payment error", async () => {
    const { sendAdminBookingNotification } = await import("@/lib/resend/send-admin-booking-notification");
    vi.mocked(sendAdminBookingNotification).mockResolvedValueOnce({ success: false, error: new Error("resend 429") });
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(capturePaymentError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("Admin notification") }),
      expect.anything()
    );
  });
});


describe("a declined card, then a retry on the SAME PaymentIntent (fixed 2026-10-11)", () => {
  // payment_intent.payment_failed marks the row `failed`; the customer then
  // enters another card on the same PaymentIntent and it is authorized. The
  // row must be reopened and booked — not left `failed` with a live hold.
  const failedRow = (over: Record<string, unknown> = {}) =>
    pendingRow({ status: "failed", last_error: "PaymentIntent failed: Your card was declined.", ...over });

  it.each(["client", "webhook", "complete", "sweep"] as const)("%s: the authorized retry is booked and captured", async (source) => {
    db.seed("pending_bookings", [failedRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source, stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "created", reservationNumber: "RTL999" });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).toHaveBeenCalledWith(PI);
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(1);
    expect(db.tables.pending_bookings[0]).toMatchObject({ status: "completed", reslab_reservation_number: "RTL999" });
    expect(String(db.tables.pending_bookings[0].last_error)).toMatch(/^revived: PaymentIntent requires_capture after an earlier failed attempt \(PaymentIntent failed: Your card was declined\.\)/);
    expect(captureBookingError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/reopened for fulfilment/) }),
      expect.anything()
    );
  });

  it("three entry points at once revive it once and book it once", async () => {
    db.seed("pending_bookings", [failedRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const outs = await Promise.all([
      createBooking({ source: "client", stripePaymentIntentId: PI }),
      createBooking({ source: "webhook", stripePaymentIntentId: PI }),
      createBooking({ source: "complete", stripePaymentIntentId: PI }),
    ]);

    expect(outs.filter((o) => o.kind === "created")).toHaveLength(1);
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).toHaveBeenCalledTimes(1);
    expect(db.tables.bookings).toHaveLength(1);
  });

  it("an already-captured retry (an old Link payment, or the break-glass) is booked without a second capture", async () => {
    db.seed("pending_bookings", [failedRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", latest_charge: { amount_refunded: 0 } })
    );
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out.kind).toBe("created");
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("a `failed` row whose PaymentIntent is NOT authorized is still refused (nothing to book)", async () => {
    db.seed("pending_bookings", [failedRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "requires_payment_method" }));
    await expect(createBooking({ source: "client", stripePaymentIntentId: PI })).rejects.toThrow(PaymentNotConfirmedError);
    expect(db.tables.pending_bookings[0].status).toBe("failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });

  it("a `failed` row that already carries a reservation number is NOT reopened — and is a loud reconciliation, never a quiet 'failed'", async () => {
    db.seed("pending_bookings", [failedRow({ reslab_reservation_number: "RTL555" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    // Moved into the reconciliation queue, so the sweep's declined-retry scan stops re-alerting.
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(String(vi.mocked(capturePaymentError).mock.calls.at(-1)?.[0])).toMatch(/HAS paid and has no booking.*RTL555|RTL555.*HAS paid/);
    expect(vi.mocked(capturePaymentError).mock.calls.at(-1)?.[1]).toMatchObject({ fingerprint: ["failed-row-holds-money", PI] });
  });

  it("a `failed` row a caller is STILL working on (fresh claim — a late payment_failed flipped it) is not revived: in_progress", async () => {
    db.seed("pending_bookings", [failedRow({ claimed_at: new Date().toISOString() })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const out = await createBooking({ source: "complete", stripePaymentIntentId: PI });
    expect(out).toEqual({ kind: "in_progress" });
    expect(db.tables.pending_bookings[0].status).toBe("failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });

  it.each([
    ["a stale claim", { claimed_at: "2026-01-01T00:00:00.000Z" }],
    ["a ResLab attempt that began", { reslab_attempt_started_at: "2026-01-01T00:00:00.000Z" }],
  ])("a `failed` row with %s is never revived: loud reconciliation, money untouched", async (_n, over) => {
    db.seed("pending_bookings", [failedRow(over)]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(String(vi.mocked(capturePaymentError).mock.calls.at(-1)?.[0])).toMatch(/NOT reopened automatically/);
  });

  it("other terminal statuses are untouched (released_failed stays refused)", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "released_failed" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out.kind).toBe("failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });

  it("a DB fault while reopening is retryable — never a terminal refusal", async () => {
    db.seed("pending_bookings", [failedRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failWhen("pending_bookings", "update", (p) => !!p && p.status === "pending" && "last_error" in p, "connection reset");
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(db.tables.pending_bookings[0].status).toBe("failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });
});

describe("recordReslabNumber hits 23505 — the number is already on another pending row (034)", () => {
  it("needs_reconciliation, NOT retryable: no capture, no second reservation, the authorization left intact", async () => {
    db.seed("pending_bookings", [
      pendingRow(),
      // Another PaymentIntent's row already holds the number ResLab just returned.
      pendingRow({ stripe_payment_intent_id: "pi_other", status: "completed", reslab_reservation_number: "RTL900" }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockResolvedValue(reslabReservation("RTL900"));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(shouldStripeRedeliver(out)).toBe(false);
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
    const ours = db.tables.pending_bookings.find((r) => r.stripe_payment_intent_id === PI)!;
    expect(ours.status).toBe("needs_reconciliation");
    expect(ours.reslab_reservation_number).toBeNull();
    expect(String(ours.last_error)).toMatch(/RTL900/);
    // The other row is untouched.
    expect(db.tables.pending_bookings.find((r) => r.stripe_payment_intent_id === "pi_other")).toMatchObject({
      status: "completed",
      reslab_reservation_number: "RTL900",
    });
    expect(capturePaymentError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/RTL900.*already recorded on another pending row/) }),
      expect.anything()
    );

    // A redelivery must not book a SECOND reservation either.
    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(again.kind).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });
});

describe("the emails' cost breakdown (plan 2026-10-12)", () => {
  /** The customer email as it would render from the arguments fulfilment passed. */
  function renderCustomerEmail(): string {
    const args = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    return renderToStaticMarkup(createElement(BookingConfirmationEmail, { ...args, confirmationUrl: "https://x.test/confirmation" }));
  }

  // Fixture money: ResLab 80 + fees 3 + tax 5 = grand 88, of which 20 is due at
  // the location; service fee 6. Card = 88 + 6 − 20 = 74.00 (no promo).
  it("a normal ResLab booking: both emails get an ok breakdown anchored to pi.amount", async () => {
    const { sendAdminBookingNotification } = await import("@/lib/resend/send-admin-booking-notification");
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ amount: 7400 }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown).toMatchObject({
      ok: true,
      source: "reslab",
      totalLabel: "Total",
      totalCents: 9400,
      paidOnlineCents: 7400, // = pi.amount — the anchor
      dueAtLocationCents: 2000,
    });
    expect(vi.mocked(sendAdminBookingNotification).mock.calls[0][0].breakdown).toEqual(customer.breakdown);
    expect(captureBookingError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("cost breakdown fell back") }),
      expect.anything()
    );
  });

  it("a promo: the discount line and code come from the charge (88 + 6 − 20 − 8 = 66)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 6600, metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: " save10 " } })
    );

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const b = vi.mocked(sendBookingConfirmation).mock.calls[0][0].breakdown;
    expect(b?.ok).toBe(true);
    if (!b?.ok) return;
    expect(b.paidOnlineCents).toBe(6600);
    expect(b.lines.find((l) => l.key === "promo")).toEqual({ key: "promo", label: "Promo discount (SAVE10)", cents: 800, credit: true });
  });

  it("a typed code that applied no discount is not shown", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 7400, metadata: { customerEmail: "a@b.com", promoCode: "nope" } })
    );

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const b = vi.mocked(sendBookingConfirmation).mock.calls[0][0].breakdown;
    expect(b?.ok && b.lines.some((l) => l.key === "promo")).toBe(false);
  });

  it("parts that do not add up to the charge → ok:false (fallback layout), reported once, and the fallback total is unchanged", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    // 94.00 charged against parts that add up to 74.00 online.
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ amount: 9400 }));

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown).toEqual({ ok: false, reason: "the parts do not add up to what the card was charged" });
    expect(customer.totalAmount).toBe(94);
    const reports = vi
      .mocked(captureBookingError)
      .mock.calls.filter(([e]) => e.message.startsWith("Booking email cost breakdown fell back"));
    expect(reports).toHaveLength(1);
    expect(reports[0][1]).toMatchObject({
      step: "confirmation",
      confirmationNumber: "RTL999",
      inventorySource: "reslab",
      // One Sentry issue per reason class, not per booking.
      fingerprint: ["email-cost-breakdown-fallback", "the parts do not add up to what the card was charged"],
    });
    // The fallback states the charge itself, not a total re-added from the parts;
    // the recorded $20 due is believable (≤ the $88 parking total), so it is shown as recorded.
    const fallback = { chargedCents: 9400, due: { kind: "amount", cents: 2000 }, protection: null, reason: "the parts do not add up to what the card was charged" };
    expect(customer.anchoredFallback).toEqual(fallback);
    expect(vi.mocked((await import("@/lib/resend/send-admin-booking-notification")).sendAdminBookingNotification).mock.calls[0][0].anchoredFallback).toEqual(fallback);
  });

  it("a price drop after authorization with a promo: the derived discount is $0 but the code had a percent → ok:false (never a receipt without the promo)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    // Charged 74.00 = the full pre-discount online amount: the derived discount is 0.
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 7400, metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" } })
    );

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown).toEqual({ ok: false, reason: "promo discount does not match the code's percent" });
    // The due amount is not in doubt here, so it is stated.
    expect(customer.anchoredFallback).toEqual({
      chargedCents: 7400,
      due: { kind: "amount", cents: 2000 },
      protection: null,
      reason: "promo discount does not match the code's percent",
    });
  });

  it("a pay-at-lot promo where ResLab omits due_at_location → ok:false, never a due amount swallowed into the promo line", async () => {
    const r = reslabReservation();
    delete (r.history[0] as Record<string, unknown>).due_at_location_total;
    reslabMock.createReservation.mockResolvedValue(r);
    db.seed("pending_bookings", [pendingRow()]);
    // 88 + 6 − 20 − 8 = 66 charged; with the due amount missing the derived "discount" would be 28.
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 6600, metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" } })
    );

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown?.ok).toBe(false);
    // ResLab sent no due amount: unconfirmed, never silent and never a number.
    expect(customer.anchoredFallback).toMatchObject({ chargedCents: 6600, due: { kind: "unconfirmed" } });
    expect(renderCustomerEmail()).toContain("The lot will confirm any amount due when you arrive. Questions?");
  });

  // Codex's reproductions (review round 3): subtotal 80, fees 3, tax 5, fee 6, a 10 % promo, $66 charged.
  const codexPromoPi = () =>
    paymentIntent({ amount: 6600, metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" } });
  function reservationWithDue(due: number) {
    const r = reslabReservation();
    r.history[0].due_at_location_total = due;
    return r;
  }

  it("a recorded $200 due on an $88 booking (promo refused first) → unconfirmed, the $200 never printed", async () => {
    reslabMock.createReservation.mockResolvedValue(reservationWithDue(200));
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(codexPromoPi());

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown?.ok).toBe(false);
    expect(customer.anchoredFallback?.due).toEqual({ kind: "unconfirmed" });
    const html = renderCustomerEmail();
    expect(html).not.toContain("$200.00");
    expect(html).toContain("The lot will confirm any amount due when you arrive. Questions?");
    expect(html).toContain("$66.00");
  });

  it("a recorded $0 due with the promo refused (an unexplained $20) → the unconfirmed copy, not silence", async () => {
    reslabMock.createReservation.mockResolvedValue(reservationWithDue(0));
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(codexPromoPi());

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown).toEqual({ ok: false, reason: "promo discount does not match the code's percent" });
    expect(customer.anchoredFallback?.due).toEqual({ kind: "unconfirmed" });
    expect(renderCustomerEmail()).toContain("The lot will confirm any amount due when you arrive. Questions?");
  });

  it("a believable $40 due after an anchor mismatch → shown 'as recorded'", async () => {
    reslabMock.createReservation.mockResolvedValue(reservationWithDue(40));
    db.seed("pending_bookings", [pendingRow()]);
    // 88 + 6 − 40 = 54 would be the card; 74.00 was charged → the anchor refuses.
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ amount: 7400 }));

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown).toEqual({ ok: false, reason: "the parts do not add up to what the card was charged" });
    expect(customer.anchoredFallback?.due).toEqual({ kind: "amount", cents: 4000 });
    const html = renderCustomerEmail();
    expect(html).toContain("Due at location (as recorded)");
    expect(html).toContain("$40.00");
    expect(html).toContain("$74.00");
    expect(html).not.toContain("The lot will confirm");
  });

  it("the anchored fallback labels the plan 'Plan B', not the tier's display name", async () => {
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "B" })]);
    // Inconsistent on purpose (the parts give 81.99 online) → fallback.
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 9400, metadata: { customerEmail: "a@b.com", protectionPlanCode: "B", protectionPlanPrice: "7.99" } })
    );

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    expect(vi.mocked(sendBookingConfirmation).mock.calls[0][0].anchoredFallback?.protection).toEqual({ label: "Plan B", premiumCents: 799 });
  });

  it("the plan line reads 'Plan B' (the charged plan's code), not the tier's display name", async () => {
    db.seed("pending_bookings", [pendingRow({ has_protection_plan: true, protection_plan_code: "B" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 7400 + 799, metadata: { customerEmail: "a@b.com", protectionPlanCode: "B", protectionPlanPrice: "7.99" } })
    );

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const b = vi.mocked(sendBookingConfirmation).mock.calls[0][0].breakdown;
    expect(b?.ok && b.lines.find((l) => l.key === "protection")).toEqual({
      key: "protection",
      label: "Parking Protection — Plan B",
      cents: 799,
      credit: false,
    });
  });

  it("the POST response's dueNow is what the card was charged — net of the promo (plan §4)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 6600, metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" } })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    if (out.kind !== "created") return;
    expect(out.reservation?.dueNow).toBe(66);
    expect(out.reservation?.grandTotal).toBe(94); // unchanged (GA4 reads it)
  });
});

describe("reconciliation alert hook (P1b, Oct 28 2026)", () => {
  it("fires ONCE on the transition to needs_reconciliation, with the row the UPDATE returned; a second drive does not re-alert", async () => {
    const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(new ReslabError(502, "bad gateway"));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });
    expect(out.kind).toBe("needs_reconciliation");
    expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
    expect(vi.mocked(scheduleReconciliationAlert).mock.calls[0][0]).toMatchObject({
      stripePaymentIntentId: PI,
      status: "needs_reconciliation",
      source: "engine",
      reason: expect.stringContaining("ResLab ambiguous failure"),
      row: expect.objectContaining({ from_date: expect.any(String), to_date: expect.any(String) }),
    });

    // The row is terminal now: the next caller short-circuits and nothing re-alerts.
    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(again.kind).toBe("needs_reconciliation");
    expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
  });

  it("fires with capture_ambiguous when the capture failed after the reservation was made", async () => {
    const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve
      .mockResolvedValueOnce(paymentIntent())
      .mockResolvedValueOnce(paymentIntent());
    capturePaymentIntent.mockRejectedValue(new Error("capture network error"));

    await createBooking({ source: "client", stripePaymentIntentId: PI });
    expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
    expect(vi.mocked(scheduleReconciliationAlert).mock.calls[0][0]).toMatchObject({ status: "capture_ambiguous", source: "engine" });
  });

  it("a row that is already needs_reconciliation never re-alerts", async () => {
    const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
    db.seed("pending_bookings", [pendingRow({ status: "needs_reconciliation" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    await createBooking({ source: "client", stripePaymentIntentId: PI });
    expect(scheduleReconciliationAlert).not.toHaveBeenCalled();
  });

  it("a `completed` row with no reservation number and no bookings row is moved into the queue and alerts once (every poll re-runs the engine)", async () => {
    const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
    db.seed("pending_bookings", [pendingRow({ status: "completed", reslab_reservation_number: null })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent()); // a hold: the refund gate does not apply
    const out = await createBooking({ source: "complete", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false, reason: expect.not.stringContaining("DurableState") });
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
    const again = await createBooking({ source: "complete", stripePaymentIntentId: PI });
    expect(again.kind).toBe("needs_reconciliation");
    expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
  });

  it("no pending row and no payload (money held, nothing staged) → alerts with row null and the PaymentIntent's email + mode as fallbacks", async () => {
    const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
    const call = vi.mocked(scheduleReconciliationAlert).mock.calls[0][0];
    expect(call).toMatchObject({ row: null, source: "webhook", reason: "no pending row and no payload" });
    expect(call.fallback).toEqual({ customerEmail: paymentIntent().metadata?.customerEmail ?? null, livemode: paymentIntent().livemode });
  });

  it("every column the alert reads from the UPDATE's RETURNING exists on a pending row (the fake returns whole rows, so this is the only check)", async () => {
    const { RECONCILIATION_ALERT_COLUMNS } = await import("@/lib/booking/reconciliation-alert");
    const fixture = pendingRow();
    for (const col of RECONCILIATION_ALERT_COLUMNS.split(",").map((c) => c.trim())) {
      expect(fixture, `column ${col}`).toHaveProperty(col);
    }
  });

  it("an `expired` row whose PaymentIntent carries money is moved into the queue and alerts once", async () => {
    const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
    db.seed("pending_bookings", [pendingRow({ status: "expired" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    const out = await createBooking({ source: "sweep", stripePaymentIntentId: PI });
    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
  });
});

describe("a stamped discountCents — ResLab (promo plan Part 1, readers)", () => {
  // Fixture money: grand 88, of which 20 is due at the location; fee 6.
  // Parking paid online before the promo = 88 − 20 = 68.00; the card before it
  // = 88 + 6 − 20 = 74.00. JFK5 ($5 off) → 69.00.
  // Checkout's own figures, which PR 2 makes REQUIRED beside a stamp: online
  // parking 6800, pre-discount online 7400 (parking 68.00 + fee 6.00),
  // parking-only charge 6900.
  const CHECKOUT = { onlineParkingCents: "6800", preDiscountOnlineCents: "7400", parkingOnlyChargeAmountCents: "6900", serviceFee: "6" };
  // A stamp WITHOUT its figures: refused before capture since PR 2; only a
  // payment already captured (a resume) can still reach the backstop with one.
  const NO_FIGURES = { onlineParkingCents: undefined, preDiscountOnlineCents: undefined };
  // `undefined` in `metadata` removes a default key.
  const fixedPi = (over: { amount?: number; status?: string; latest_charge?: unknown; metadata?: Record<string, string | undefined> } = {}) =>
    paymentIntent({
      amount: over.amount ?? 6900,
      ...(over.status && { status: over.status }),
      ...(over.latest_charge !== undefined && { latest_charge: over.latest_charge }),
      metadata: Object.fromEntries(
        Object.entries({ customerEmail: "a@b.com", discountCents: "500", promoCode: "jfk5", ...CHECKOUT, ...over.metadata }).filter(
          (e): e is [string, string] => e[1] !== undefined
        )
      ),
    });
  const stampAlerts = () =>
    vi.mocked(capturePaymentError).mock.calls.filter(([e]) => e.message.startsWith("Promo discountCents"));
  const blockAlerts = () =>
    vi.mocked(capturePaymentError).mock.calls.filter(([e]) => e.message.startsWith("Fulfilment blocked before booking"));
  const renderEmail = () => {
    const args = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    return renderToStaticMarkup(createElement(BookingConfirmationEmail, { ...args, confirmationUrl: "https://x.test/confirmation" }));
  };
  const resumeRow = () =>
    pendingRow({
      status: "processing",
      claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      reslab_reservation_number: "RTL777",
    });

  it("refreshCost: a fixed code with no percent passes at the authorized amount (74.00 − 5.00), and books", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(capturePaymentIntent).toHaveBeenCalled();
  });

  it("refreshCost: with both keys the stamp is the authority — the percent beside it is NOT reapplied", async () => {
    // 5 % of the 80.00 sub_total = 4.00 would expect 70.00 and block the
    // authorized 69.00 as price drift; the 5.00 stamp expects exactly 69.00.
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: { discountPercent: "5" } }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings[0].discount_amount).toBe(5);
  });

  it("refreshCost: still blocks a real price rise on a stamped PaymentIntent", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());
    reslabMock.getCost.mockResolvedValue({
      costs_token: "tok_2",
      reservation: { sold_out: false, sub_total: 90, fees_total: 3, tax_total: 5, grand_total: 98, due_at_location: 20 },
    });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed" });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).toHaveBeenCalled();
    expect(String(blockAlerts()[0][0])).toMatch(/price drift: fresh 7900 cents exceeds authorized 6900/);
  });

  it.each([
    ["not a whole number of cents", { discountCents: "5.00" }, 6900],
    ["zero", { discountCents: "0" }, 7400],
    // PR 2: the figures are required beside a stamp (the old no-figures bound
    // against a fresh price is gone).
    ["stamped without its checkout figures", NO_FIGURES, 6900],
  ])(
    "refreshCost: refuses a stamp that is %s — before capture and before ResLab, released, reported as its own class",
    async (_label, metadata, amount) => {
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ amount, metadata }));

      const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

      const cause = "stamp_invalid";
      expect(out).toEqual({
        kind: "failed",
        reason: expect.stringContaining(`promo discount stamp refused (${cause})`),
        userMessage: "We couldn't read the promo discount on your payment. You have not been charged — please start your booking again.",
      });
      // An unusable stamp is refused BEFORE asking ResLab for a price.
      expect(reslabMock.getCost).not.toHaveBeenCalled();
      expect(reslabMock.createReservation).not.toHaveBeenCalled();
      expect(capturePaymentIntent).not.toHaveBeenCalled();
      expect(cancelPaymentIntent).toHaveBeenCalled();
      expect(blockAlerts()).toHaveLength(1);
      expect(blockAlerts()[0][1]).toMatchObject({ stripePaymentIntentId: PI, fingerprint: ["promo-discount-stamp", "refresh", cause] });
    }
  );

  it("an unusable stamp is refused even when ResLab is down (no getCost needed)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: { discountCents: "5.00" } }));
    reslabMock.getCost.mockRejectedValue(new ReslabError(502, "upstream"));

    expect(await createBooking({ source: "client", stripePaymentIntentId: PI })).toMatchObject({ kind: "failed" });
    expect(reslabMock.getCost).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("a REFUNDED customer (auto-captured PaymentIntent) is told they were refunded, never 'not charged' — stamp refusal", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      fixedPi({ status: "succeeded", latest_charge: { amount_refunded: 0 }, metadata: { discountCents: "5.00" } })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(createRefund).toHaveBeenCalled();
    expect(out).toMatchObject({ kind: "failed" });
    if (out.kind !== "failed") return;
    expect(out.userMessage).toBe(
      "We couldn't read the promo discount on your payment. We've refunded your payment in full — refunds take 5–10 business days to appear on your statement. Please start your booking again."
    );
    expect(out.userMessage).not.toMatch(/not been charged/);
  });

  it("a REFUNDED customer is told they were refunded — price drift too (no stamp; the pre-existing wording fixed)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", amount: 7400, latest_charge: { amount_refunded: 0 } })
    );
    reslabMock.getCost.mockResolvedValue({
      costs_token: "tok_2",
      reservation: { sold_out: false, sub_total: 90, fees_total: 3, tax_total: 5, grand_total: 98, due_at_location: 20 },
    });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(createRefund).toHaveBeenCalled();
    expect(out).toMatchObject({
      kind: "failed",
      userMessage:
        "The price for this parking option changed while you were checking out. We've refunded your payment in full — refunds take 5–10 business days to appear on your statement. Please search again.",
    });
  });

  it("price drift on a RELEASED authorization keeps today's exact wording", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ amount: 7400 }));
    reslabMock.getCost.mockResolvedValue({
      costs_token: "tok_2",
      reservation: { sold_out: false, sub_total: 90, fees_total: 3, tax_total: 5, grand_total: 98, due_at_location: 20 },
    });

    expect(await createBooking({ source: "client", stripePaymentIntentId: PI })).toMatchObject({
      kind: "failed",
      userMessage: "The price for this parking option changed while you were checking out. You have not been charged — please search again.",
    });
  });

  describe("checkout's own figures stamped beside discountCents (exact, no ResLab)", () => {
    it("figures that add up to the charge: books", async () => {
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: CHECKOUT }));
      expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
    });

    it.each([
      ["pre-discount − discount ≠ parking-only charge", { parkingOnlyChargeAmountCents: "6800" }, 6900, "stamp_inconsistent"],
      ["parking-only + premium ≠ pi.amount", {}, 6950, "stamp_inconsistent"],
      ["only one of the pair", { preDiscountOnlineCents: undefined }, 6900, "stamp_invalid"],
      ["a figure that is not whole cents", { onlineParkingCents: "68.00" }, 6900, "stamp_invalid"],
    ])("refused before ResLab: %s", async (_label, over, amount, cause) => {
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ amount, metadata: over }));

      expect(await createBooking({ source: "client", stripePaymentIntentId: PI })).toMatchObject({
        kind: "failed",
        reason: expect.stringContaining(`(${cause})`),
      });
      expect(reslabMock.getCost).not.toHaveBeenCalled();
      expect(capturePaymentIntent).not.toHaveBeenCalled();
    });

    it("a stamp larger than the online parking AT CHECKOUT is a writer bug: refused before ResLab, its own wording", async () => {
      // 10.00 online at checkout, a 5.00 stamp would fit, but 12.00 does not:
      // pre-discount 16.00 − 12.00 = parking-only 4.00 = pi.amount.
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(
        fixedPi({
          amount: 400,
          metadata: { discountCents: "1200", onlineParkingCents: "1000", preDiscountOnlineCents: "1600", parkingOnlyChargeAmountCents: "400", serviceFee: "6" },
        })
      );

      expect(await createBooking({ source: "client", stripePaymentIntentId: PI })).toEqual({
        kind: "failed",
        reason: expect.stringContaining("(stamp_exceeds_checkout_online_parking)"),
        userMessage:
          "Your promo discount is more than the parking you'd pay online for this booking, so it can't be applied here. You have not been charged — please start your booking again.",
      });
      expect(reslabMock.getCost).not.toHaveBeenCalled();
    });

    it("a FRESH price drop below the stamp is not a block: booked at the authorized amount, reported at warning level", async () => {
      // Fresh: grand 24, due 20 → 4.00 online, below the 5.00 stamp checkout vouched for.
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: CHECKOUT }));
      reslabMock.getCost.mockResolvedValue({
        costs_token: "tok_2",
        reservation: { sold_out: false, sub_total: 20, fees_total: 0, tax_total: 4, grand_total: 24, due_at_location: 20 },
      });
      // …and the reservation it creates is priced the same.
      const dropped = reslabReservation();
      Object.assign(dropped.history[0], { grand_total: 24, subtotal: 20, total_fees: 0, total_tax: 4, due_at_location_total: 20 });
      reslabMock.createReservation.mockResolvedValue(dropped);

      expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
      expect(capturePaymentIntent).toHaveBeenCalled();
      const drops = vi.mocked(captureBookingError).mock.calls.filter(([e]) => /a price drop/.test(e.message));
      expect(drops).toHaveLength(1);
      expect(drops[0][1]).toMatchObject({ level: "warning", fingerprint: ["promo-discount-stamp", "price_drop_below_stamp"] });
      expect(blockAlerts()).toEqual([]);
      // Measured against checkout's figures, the charge matches: no error-level mismatch…
      expect(stampAlerts()).toEqual([]);
      // …but the row's totals no longer reproduce Stripe's charge: one price_moved, at warning.
      const moved = vi.mocked(captureBookingError).mock.calls.filter(([e]) => /price_moved/.test(e.message));
      expect(moved).toHaveLength(1);
      expect(moved[0][1]).toMatchObject({ level: "warning", fingerprint: ["promo-discount-stamp", "price_moved"] });
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
    });

    it("the fresh price is measured with the CHARGED service fee, never the payload's page-load figure", async () => {
      // The page loaded at a price whose fee was 9.00; the PaymentIntent was
      // created at the fresh price, fee 6.00 (metadata.serviceFee). Re-pricing
      // with the page's 9.00 would expect 72.00 and block 69.00 as drift.
      db.seed("pending_bookings", [pendingRow({ triply_service_fee: 9 })]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

      expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
      expect(blockAlerts()).toEqual([]);
      // …and the row records the charged fee too (a webhook / sweep finish reads this row).
      expect(db.tables.bookings[0]).toMatchObject({ triply_service_fee: 6, discount_amount: 5 });
    });

    it("the BROWSER's finishing call carries its own payload (page-load fee 9.00): the row, the response and the emails use the CHARGED 6.00", async () => {
      // Server review, PR 2 round 1: the client body wins over the staged row,
      // so the fee must be corrected in the engine, whichever path finishes.
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());
      const r = pendingRow();
      const out = await createBooking({
        source: "client",
        stripePaymentIntentId: PI,
        payload: {
          locationId: r.location_id,
          costsToken: r.costs_token,
          fromDate: r.from_date,
          toDate: r.to_date,
          parkingTypeId: r.parking_type_id,
          customer: r.customer,
          vehicle: r.vehicle,
          subtotal: 80,
          taxTotal: 5,
          feesTotal: 3,
          grandTotal: 88,
          triplyServiceFee: 9,
          userId: null,
          stripePaymentIntentId: PI,
          protectionPlanCode: null,
        },
      });

      expect(out.kind).toBe("created");
      if (out.kind !== "created") return;
      expect(db.tables.bookings[0]).toMatchObject({ triply_service_fee: 6, discount_amount: 5 });
      expect(out.reservation?.dueNow).toBe(69); // = pi.amount
      expect(vi.mocked(sendBookingConfirmation).mock.calls[0][0].breakdown).toMatchObject({ ok: true, paidOnlineCents: 6900 });
      expect(stampAlerts()).toEqual([]);
    });
  });

  describe("Step 9.5: a stamp Step 8 did not check is checked against the reservation BEFORE capture", () => {
    it("RESUME with a stamp WITHOUT its checkout figures → needs_reconciliation, never captured, never booked", async () => {
      const { scheduleReconciliationAlert } = await import("@/lib/booking/reconciliation-alert");
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: NO_FIGURES }));

      const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

      expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false, reason: expect.stringContaining("(stamp_invalid)") });
      expect(capturePaymentIntent).not.toHaveBeenCalled();
      expect(cancelPaymentIntent).not.toHaveBeenCalled();
      expect(reslabMock.createReservation).not.toHaveBeenCalled();
      expect(db.tables.bookings).toHaveLength(0);
      expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
      expect(scheduleReconciliationAlert).toHaveBeenCalledTimes(1);
      const alert = vi.mocked(capturePaymentError).mock.calls.find(([e]) => /refused before capture/.test(e.message));
      expect(alert?.[0].message).toMatch(/RTL777 is LIVE; payment NOT captured/);
      expect(alert?.[1]).toMatchObject({ fingerprint: ["promo-discount-stamp", "before-capture", "stamp_invalid", PI] });
    });

    it("RESUME of an ALREADY-CAPTURED payment with an out-of-range stamp still books (nothing left to protect; refused stamp reported)", async () => {
      // An earlier attempt captured, then the booking insert failed. Refusing
      // here would strand a paid customer with no booking row (Codex round 2).
      // No figures: the backstop bounds the stamp against the reservation.
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(
        fixedPi({ status: "succeeded", amount: 599, latest_charge: { amount_refunded: 0 }, metadata: { discountCents: "6801", ...NO_FIGURES } })
      );

      expect(await createBooking({ source: "webhook", stripePaymentIntentId: PI })).toMatchObject({ kind: "created", reservationNumber: "RTL777" });
      expect(capturePaymentIntent).not.toHaveBeenCalled();
      expect(createRefund).not.toHaveBeenCalled();
      expect(db.tables.bookings).toHaveLength(1);
      // Derived from the charge: 74.00 before the promo − 5.99 charged = 68.01, with the code.
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 68.01, promo_code: "JFK5" });
      expect(db.tables.pending_bookings[0].status).toBe("completed");
      expect(vi.mocked(capturePaymentError).mock.calls.some(([e]) => /refused before capture/.test(e.message))).toBe(false);
      const refused = vi.mocked(capturePaymentError).mock.calls.filter(([e]) => /discountCents refused/.test(e.message));
      expect(refused).toHaveLength(1);
      expect(refused[0][1]).toMatchObject({ fingerprint: ["promo-discount-stamp", "refused", PI] });
    });

    it("FIRST attempt of an auto-captured payment (an old Link payment, or the break-glass), ResLab down, a stamp without figures: refused at Step 8 before any reservation, refunded", async () => {
      // Before PR 2 this booked and the backstop derived the discount; with the
      // figures required, Step 8 refuses it from the PaymentIntent alone.
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(
        fixedPi({ status: "succeeded", amount: 599, latest_charge: { amount_refunded: 0 }, metadata: { discountCents: "6801", ...NO_FIGURES } })
      );
      reslabMock.getCost.mockRejectedValue(new ReslabError(502, "upstream"));

      expect(await createBooking({ source: "client", stripePaymentIntentId: PI })).toMatchObject({
        kind: "failed",
        reason: expect.stringContaining("(stamp_invalid)"),
      });
      expect(reslabMock.getCost).not.toHaveBeenCalled();
      expect(reslabMock.createReservation).not.toHaveBeenCalled();
      expect(createRefund).toHaveBeenCalled();
      expect(db.tables.bookings).toHaveLength(0);
    });

    it.each([
      // Codex round 3: the pre-discount figure is 80.00 though the reservation's is 74.00.
      ["figures that fail the fee identity", { preDiscountOnlineCents: "8000", parkingOnlyChargeAmountCents: "7500" }],
      ["figures that do not add up to the charge", {}],
    ])(
      "RESUME of an ALREADY-CAPTURED payment with %s: books, the stamp is refused (never recorded from those figures) and reported per PaymentIntent",
      async (_label, overrides) => {
        db.seed("pending_bookings", [resumeRow()]);
        stripeMock.paymentIntents.retrieve.mockResolvedValue(
          fixedPi({ status: "succeeded", amount: 7500, latest_charge: { amount_refunded: 0 }, metadata: { ...CHECKOUT, ...overrides } })
        );

        expect(await createBooking({ source: "webhook", stripePaymentIntentId: PI })).toMatchObject({ kind: "created" });
        // Derived from the reservation: 74.00 before the promo, 75.00 charged → no discount, no code.
        expect(db.tables.bookings[0].discount_amount).toBe(0);
        expect(db.tables.bookings[0].promo_code ?? null).toBeNull();
        const refused = stampAlerts().filter(([e]) => /discountCents refused/.test(e.message));
        expect(refused).toHaveLength(1);
        expect(refused[0][0].message).toMatch(/stamp_inconsistent/);
        expect(refused[0][1]).toMatchObject({ fingerprint: ["promo-discount-stamp", "refused", PI] });
      }
    );

    it("RESUME of an ALREADY-CAPTURED payment with an UNUSABLE stamp beside figures: the figures are not trusted either (derived from the reservation)", async () => {
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(
        fixedPi({
          status: "succeeded",
          amount: 7500,
          latest_charge: { amount_refunded: 0 },
          metadata: { ...CHECKOUT, discountCents: "5.00", preDiscountOnlineCents: "8000", parkingOnlyChargeAmountCents: "7500" },
        })
      );

      expect(await createBooking({ source: "webhook", stripePaymentIntentId: PI })).toMatchObject({ kind: "created" });
      // From the figures it would be 80.00 − 75.00 = 5.00; from the reservation 74.00 − 75.00 → 0.
      expect(db.tables.bookings[0].discount_amount).toBe(0);
      const refused = stampAlerts().filter(([e]) => /discountCents refused/.test(e.message));
      expect(refused).toHaveLength(1);
      // The refusal keeps the bad stamp's raw value.
      expect(refused[0][0].message).toMatch(/stamp_invalid: discountCents "5\.00" is not a positive whole number/);
    });

    it("the created reservation omits due_at_location: checkout's figures vouch for the stamp — booked with 5.00 (not 25.00 from 'due 0'), nothing reported", async () => {
      const r = reslabReservation();
      delete (r.history[0] as Record<string, unknown>).due_at_location_total;
      reslabMock.createReservation.mockResolvedValue(r);
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

      expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
      expect(capturePaymentIntent).toHaveBeenCalled();
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
      expect(stampAlerts()).toEqual([]);
    });

    it("a CAPTURED resume whose stamp has no figures and whose reservation omits due_at_location: books with the stamp, reported unverified per PaymentIntent", async () => {
      // The one path left without figures (the backstop, on a payment already
      // captured): the 'due 0' trap must still not record 25.00.
      const r = reslabReservation("RTL777");
      delete (r.history[0] as Record<string, unknown>).due_at_location_total;
      reslabMock.getReservation.mockResolvedValue(r);
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(
        fixedPi({ status: "succeeded", latest_charge: { amount_refunded: 0 }, metadata: NO_FIGURES })
      );

      expect((await createBooking({ source: "webhook", stripePaymentIntentId: PI })).kind).toBe("created");
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
      const unverified = stampAlerts().filter(([e]) => /discountCents unverified/.test(e.message));
      expect(unverified).toHaveLength(1);
      expect(unverified[0][1]).toMatchObject({ fingerprint: ["promo-discount-stamp", "unverified", PI] });
    });

    it("RESUME with an unusable stamp → needs_reconciliation, never captured", async () => {
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: { discountCents: "5.00" } }));

      expect(await createBooking({ source: "webhook", stripePaymentIntentId: PI })).toMatchObject({
        kind: "needs_reconciliation",
        reason: expect.stringContaining("(stamp_invalid)"),
      });
      expect(capturePaymentIntent).not.toHaveBeenCalled();
      expect(db.tables.bookings).toHaveLength(0);
    });

    it("RESUME with a good stamp books normally (Step 9.5 only refuses a bad one)", async () => {
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

      expect(await createBooking({ source: "webhook", stripePaymentIntentId: PI })).toMatchObject({ kind: "created", reservationNumber: "RTL777" });
      expect(capturePaymentIntent).toHaveBeenCalled();
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
    });

    it("getCost THROWS, a good stamp: books (checked against the created reservation)", async () => {
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());
      reslabMock.getCost.mockRejectedValue(new ReslabError(502, "upstream"));

      expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
      expect(capturePaymentIntent).toHaveBeenCalled();
    });

    it.each([
      ["getCost THROWS", () => reslabMock.getCost.mockRejectedValue(new ReslabError(502, "upstream"))],
      [
        "ResLab's price UNREADABLE (NaN)",
        () =>
          reslabMock.getCost.mockResolvedValue({
            costs_token: "tok_2",
            reservation: { sold_out: false, sub_total: 80, fees_total: 3, tax_total: 5, grand_total: Number.NaN, due_at_location: 20 },
          }),
      ],
    ])(
      "%s, then the created reservation is priced below the stamp: checkout's figures vouch for it — a price drop, captured and booked at warning",
      async (_label, arrangeCost) => {
        // Before PR 2 a stamp without figures was bounded against this
        // reservation and refused (4.00 online < 5.00); the figures make it a drop.
        arrangeCost();
        const r = reslabReservation();
        Object.assign(r.history[0], { due_at_location_total: 84 });
        reslabMock.createReservation.mockResolvedValue(r);
        db.seed("pending_bookings", [pendingRow()]);
        stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

        expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
        expect(capturePaymentIntent).toHaveBeenCalled();
        const drops = vi.mocked(captureBookingError).mock.calls.filter(([e]) => /a price drop/.test(e.message));
        expect(drops).toHaveLength(1);
        expect(drops[0][1]).toMatchObject({ level: "warning" });
        expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
      }
    );

    it("ResLab's price UNREADABLE (NaN) is reported as that, not as a stamp problem — and the stamp is checked against the reservation", async () => {
      db.seed("pending_bookings", [pendingRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());
      reslabMock.getCost.mockResolvedValue({
        costs_token: "tok_2",
        reservation: { sold_out: false, sub_total: 80, fees_total: 3, tax_total: 5, grand_total: Number.NaN, due_at_location: 20 },
      });

      expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
      const unreadable = vi.mocked(captureBookingError).mock.calls.filter(([e]) => /unreadable price/.test(e.message));
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0][1]).toMatchObject({ fingerprint: ["promo-discount-stamp", "reslab_cost_unreadable"] });
      expect(blockAlerts()).toEqual([]);
    });

    it("RESUME, the reservation has no due_at_location: checkout's figures vouch for the stamp — captured and booked (PR 1 review M4)", async () => {
      const r = reslabReservation("RTL777");
      delete (r.history[0] as Record<string, unknown>).due_at_location_total;
      reslabMock.getReservation.mockResolvedValue(r);
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

      expect(await createBooking({ source: "webhook", stripePaymentIntentId: PI })).toMatchObject({ kind: "created", reservationNumber: "RTL777" });
      expect(capturePaymentIntent).toHaveBeenCalled();
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
    });

    it("RESUME with checkout figures: a reservation priced below the stamp is a price drop — booked, reported at warning", async () => {
      // The adopted reservation: grand 24, due 20 → 4.00 online < the 5.00 stamp.
      const r = reslabReservation("RTL777");
      Object.assign(r.history[0], { grand_total: 24, subtotal: 20, total_fees: 0, total_tax: 4, due_at_location_total: 20 });
      reslabMock.getReservation.mockResolvedValue(r);
      db.seed("pending_bookings", [resumeRow()]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: CHECKOUT }));

      expect((await createBooking({ source: "webhook", stripePaymentIntentId: PI })).kind).toBe("created");
      expect(capturePaymentIntent).toHaveBeenCalled();
      const drops = vi.mocked(captureBookingError).mock.calls.filter(([e]) => /a price drop/.test(e.message));
      expect(drops).toHaveLength(1);
      expect(drops[0][1]).toMatchObject({ level: "warning" });
      // Checkout vouched for the stamp, so it is recorded as stamped.
      expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
    });
  });

  it("appliedPromoDiscount: records EXACTLY the stamped cents and the code (so the 023 trigger counts the use)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
    expect(stampAlerts()).toEqual([]);
  });

  // A charge that disagrees with the stamp is refused before capture whenever
  // checkout's figures are there (stamp_inconsistent). Only a payment already
  // captured, with no figures, reaches the backstop's mismatch check.
  const capturedNoFigures = (amount: number) =>
    fixedPi({ status: "succeeded", amount, latest_charge: { amount_refunded: 0 }, metadata: NO_FIGURES });

  it("appliedPromoDiscount: a charge that implies a different discount (> 1¢) records the stamp and reports a mismatch once, naming recorded vs Stripe", async () => {
    // Charged 69.50: the charge implies 4.50 off, the stamp says 5.00.
    db.seed("pending_bookings", [resumeRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(capturedNoFigures(6950));

    expect((await createBooking({ source: "webhook", stripePaymentIntentId: PI })).kind).toBe("created");

    expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 5, promo_code: "JFK5" });
    const alerts = stampAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0][0].message).toMatch(
      /mismatch .*recorded discount_amount 5\.00 \(discountCents 500\), but Stripe charged 6950 of a pre-discount 7400, i\.e\. 450 off/
    );
    expect(alerts[0][1]).toMatchObject({ stripePaymentIntentId: PI, fingerprint: ["promo-discount-stamp", "mismatch"] });
  });

  it("appliedPromoDiscount: a 1¢ difference is tolerated (no report)", async () => {
    db.seed("pending_bookings", [resumeRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(capturedNoFigures(6901));

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(db.tables.bookings[0].discount_amount).toBe(5);
    expect(stampAlerts()).toEqual([]);
  });

  it("the backstop, a captured payment without figures: a reservation priced below the stamp → refused, recorded from the charge, one Sentry issue PER PaymentIntent", async () => {
    // The adopted reservation has only 4.00 online. Nothing can refuse the
    // money any more. (With figures it is a price drop: see above.)
    const r = reslabReservation("RTL777");
    Object.assign(r.history[0], { due_at_location_total: 84 });
    reslabMock.getReservation.mockResolvedValue(r);
    db.seed("pending_bookings", [resumeRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(capturedNoFigures(6900));

    expect((await createBooking({ source: "webhook", stripePaymentIntentId: PI })).kind).toBe("created");

    const refused = stampAlerts().filter(([e]) => / refused /.test(e.message));
    expect(refused).toHaveLength(1);
    expect(refused[0][0].message).toMatch(/exceeds the online parking 400; recorded discount_amount 0\.00 derived from Stripe's charge/);
    expect(refused[0][1]).toMatchObject({ fingerprint: ["promo-discount-stamp", "refused", PI] });
  });

  it("a stamped discount recorded with NO promoCode is reported (the use would never be counted)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi({ metadata: { promoCode: undefined } }));

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    expect(db.tables.bookings[0].discount_amount).toBe(5);
    expect(db.tables.bookings[0].promo_code ?? null).toBeNull();
    const noCode = stampAlerts().filter(([e]) => /no_code/.test(e.message));
    expect(noCode).toHaveLength(1);
    expect(noCode[0][1]).toMatchObject({ fingerprint: ["promo-discount-stamp", "no_code"] });
  });

  it("the stamp's warnings are reported BEFORE the booking is persisted (a death inside persistBooking cannot lose them)", async () => {
    db.seed("pending_bookings", [resumeRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(capturedNoFigures(6950));

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    const warnIndex = vi.mocked(capturePaymentError).mock.calls.findIndex(([e]) => e.message.startsWith("Promo discountCents mismatch"));
    expect(warnIndex).toBeGreaterThanOrEqual(0);
    const warnOrder = vi.mocked(capturePaymentError).mock.invocationCallOrder[warnIndex];
    // persistBooking's fallback location fetch runs inside the persistence step.
    expect(reslabMock.getLocation).toHaveBeenCalled();
    expect(warnOrder).toBeLessThan(vi.mocked(reslabMock.getLocation).mock.invocationCallOrder[0]);
  });

  it("receipts: 'Promo discount (JFK5) −$5.00', checked against the stamp — no fallback, nothing reported", async () => {
    const { sendAdminBookingNotification } = await import("@/lib/resend/send-admin-booking-notification");
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(fixedPi());

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    const customer = vi.mocked(sendBookingConfirmation).mock.calls[0][0];
    expect(customer.breakdown).toMatchObject({ ok: true, paidOnlineCents: 6900, dueAtLocationCents: 2000 });
    if (!customer.breakdown?.ok) return;
    expect(customer.breakdown.lines.find((l) => l.key === "promo")).toEqual({ key: "promo", label: "Promo discount (JFK5)", cents: 500, credit: true });
    expect(customer.anchoredFallback).toBeUndefined();
    const html = renderEmail();
    expect(html).toContain("Promo discount (JFK5)");
    expect(html).toContain("−$5.00");
    expect(vi.mocked(sendAdminBookingNotification).mock.calls[0][0].breakdown).toEqual(customer.breakdown);
    expect(captureBookingError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("cost breakdown fell back") }),
      expect.anything()
    );
  });

  it("percent-only PaymentIntents (in flight before the writer) are unchanged: 10 % → 8.00, recorded and on the receipt", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ amount: 6600, metadata: { customerEmail: "a@b.com", discountPercent: "10", promoCode: "save10" } })
    );

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");

    expect(db.tables.bookings[0]).toMatchObject({ discount_amount: 8, promo_code: "SAVE10" });
    const b = vi.mocked(sendBookingConfirmation).mock.calls[0][0].breakdown;
    expect(b?.ok && b.lines.find((l) => l.key === "promo")?.cents).toBe(800);
    expect(stampAlerts()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2026-12-04 plan (Tom: "we never, ever, ever accept payment until a
// reservation is made"), parts C, D and F.
// ---------------------------------------------------------------------------

const NOT_CHARGED =
  "This booking couldn't be completed. You have not been charged — please start your booking again.";
const REFUNDED =
  "This booking couldn't be completed. We've refunded your payment in full — refunds take 5–10 business days to appear on your statement. Please start your booking again.";
const SOLD_OUT_REFUNDED =
  "This parking option sold out while you were checking out. We've refunded your payment in full — refunds take 5–10 business days to appear on your statement. Please start a new search.";

/** Every Sentry payment-error message this test produced. */
const paymentErrorMessages = () =>
  vi.mocked(capturePaymentError).mock.calls.map((c) => (c[0] as Error).message);

describe("part C — a payment another caller already settled is described truthfully", () => {
  // Stripe refunds a hold's uncaptured amount when it is cancelled, so a
  // released hold's charge reads amount_refunded == amount (Stripe API
  // reference, "Cancel a PaymentIntent"; checked by the PR 1 comment review).
  const releasedHold = () =>
    paymentIntent({ status: "canceled", latest_charge: { amount: 9400, amount_refunded: 9400 } });
  const refundedPayment = () =>
    paymentIntent({ status: "succeeded", latest_charge: { amount: 9400, amount_refunded: 9400 } });
  const freshClaim = () => new Date().toISOString();
  const staleClaim = () => new Date(Date.now() - 5 * 60_000).toISOString();

  it("Step 1: a released hold (released_failed) is 'not charged' — never 'This payment was refunded'", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "released_failed" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(releasedHold());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "failed", reason: "payment already released: released_failed", userMessage: NOT_CHARGED });
    // The row, the money and ResLab are untouched.
    expect(db.tables.pending_bookings[0].status).toBe("released_failed");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
  });

  it.each([
    ["refunded_failed", refundedPayment, { kind: "failed", userMessage: REFUNDED }],
    ["released_sold_out", releasedHold, { kind: "sold_out" }],
    ["refunded_sold_out", refundedPayment, { kind: "failed", userMessage: SOLD_OUT_REFUNDED }],
    ["suspected_duplicate", releasedHold, { kind: "suspected_duplicate" }],
    ["suspected_duplicate", refundedPayment, { kind: "suspected_duplicate" }],
    ["needs_reconciliation", releasedHold, { kind: "needs_reconciliation", retryable: false }],
    ["capture_ambiguous", refundedPayment, { kind: "needs_reconciliation", retryable: false }],
  ] as const)("Step 1: a %s row → its own answer", async (status, pi, expected) => {
    db.seed("pending_bookings", [pendingRow({ status })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(pi());

    const out = await createBooking({ source: "complete", stripePaymentIntentId: PI });

    expect(out).toMatchObject(expected);
    expect(db.tables.pending_bookings[0].status).toBe(status);
    expect(createRefund).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  // The race three reviewers found: the claim holder has cancelled the hold
  // but not yet written released_*. Answering now would be final and wrong,
  // and writing refunded_after_capture over its row would lose its status.
  it("Step 1, release in flight: canceled PaymentIntent + a FRESH processing claim → in_progress, row untouched", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "processing", claimed_at: freshClaim() })]);
    db.seed("cart_claims", [
      { id: "cc1", cart_key: "k", stripe_payment_intent_id: PI, claimed_at: new Date().toISOString(), released_at: null, livemode: false },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(releasedHold());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "in_progress" });
    expect(db.tables.pending_bookings[0].status).toBe("processing");
    // The claim holder owns the cart claim until it finishes.
    expect(db.tables.cart_claims[0].released_at).toBeNull();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });

  it("Step 1, refund in flight: refunded succeeded PaymentIntent + a FRESH processing claim → in_progress, never overwritten", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "processing", claimed_at: freshClaim() })]);
    db.seed("cart_claims", [
      { id: "cc1", cart_key: "k", stripe_payment_intent_id: PI, claimed_at: new Date().toISOString(), released_at: null, livemode: false },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(refundedPayment());

    expect(await createBooking({ source: "webhook", stripePaymentIntentId: PI })).toEqual({ kind: "in_progress" });
    expect(db.tables.pending_bookings[0].status).toBe("processing");
    expect(db.tables.cart_claims[0].released_at).toBeNull();
  });

  it("Step 1: canceled PaymentIntent + a STALE processing claim → 'not charged'; the row is left for the webhook / sweep, never recorded as a refund", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "processing", claimed_at: staleClaim() })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(releasedHold());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: NOT_CHARGED });
    expect(db.tables.pending_bookings[0].status).toBe("processing");
  });

  it.each(["pending", "failed", "expired", "refunded_after_capture"])(
    "Step 1: canceled PaymentIntent + a %s row → 'not charged' (a cancelled hold was never captured), never already_refunded",
    async (status) => {
      db.seed("pending_bookings", [pendingRow({ status })]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(releasedHold());

      const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

      expect(out).toMatchObject({ kind: "failed", userMessage: NOT_CHARGED });
      expect(db.tables.pending_bookings[0].status).toBe(status);
    }
  );

  it("Step 1: a canceled PaymentIntent whose charge shows no refund (or no charge) still gets the row's answer, never PaymentNotConfirmedError", async () => {
    for (const latest_charge of [null, { amount: 9400, amount_refunded: 0 }]) {
      db.seed("pending_bookings", [pendingRow({ status: "released_failed" })]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "canceled", latest_charge }));
      expect(await createBooking({ source: "client", stripePaymentIntentId: PI })).toMatchObject({ kind: "failed", userMessage: NOT_CHARGED });
    }
  });

  it.each(["pending", "refunded_after_capture"])(
    "Step 1: a refunded (captured) PaymentIntent + a %s row keeps today's answer (already_refunded)",
    async (status) => {
      db.seed("pending_bookings", [pendingRow({ status })]);
      stripeMock.paymentIntents.retrieve.mockResolvedValue(refundedPayment());

      const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

      expect(out.kind).toBe("already_refunded");
      expect(db.tables.pending_bookings[0].status).toBe("refunded_after_capture");
      expect(reslabMock.createReservation).not.toHaveBeenCalled();
    }
  );

  it("Step 1 (G1 unchanged): a refunded PaymentIntent + a STALE processing claim → refunded_after_capture, already_refunded", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "processing", claimed_at: staleClaim() })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(refundedPayment());

    expect((await createBooking({ source: "sweep", stripePaymentIntentId: PI })).kind).toBe("already_refunded");
    expect(db.tables.pending_bookings[0].status).toBe("refunded_after_capture");
  });

  it("Step 1: when the row cannot be read, a canceled PaymentIntent is still 'not charged', and the fault is reported", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "released_failed" })]);
    db.failOnce("pending_bookings", "select", "connection reset");
    stripeMock.paymentIntents.retrieve.mockResolvedValue(releasedHold());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: NOT_CHARGED });
    expect(capturePaymentError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("connection reset") }),
      expect.objectContaining({ stripePaymentIntentId: PI, fingerprint: ["settled-answer-read-failed"], ownDataOnly: true })
    );
  });

  it("Step 1: when the row cannot be read, a refunded captured PaymentIntent keeps today's answer", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "refunded_failed" })]);
    db.failOnce("pending_bookings", "select", "connection reset");
    stripeMock.paymentIntents.retrieve.mockResolvedValue(refundedPayment());

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("already_refunded");
  });

  it("Step 1: a canceled PaymentIntent releases its cart claim (the customer is told to start again)", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "released_failed" })]);
    db.seed("cart_claims", [
      { id: "cc1", cart_key: "k", stripe_payment_intent_id: PI, claimed_at: new Date().toISOString(), released_at: null, livemode: false },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(releasedHold());

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(db.tables.cart_claims[0].released_at).toBeTruthy();
  });

  it("Step 5 race: the PaymentIntent was read as held, but another caller has since released it", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "released_failed" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent()); // requires_capture, no charge yet

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: NOT_CHARGED });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("Step 5: a refunded_sold_out row is told about the refund, never 'not charged'", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "refunded_sold_out" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "succeeded", latest_charge: { amount: 9400, amount_refunded: 0 } }));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: SOLD_OUT_REFUNDED });
  });

  it("first caller: a held payment refused as sold out is still `sold_out` (its answer says 'not charged', which is true)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(new ReslabError(409, 'API request failed: {"message":"Sold out"}'));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("sold_out");
    expect(cancelPaymentIntent).toHaveBeenCalledWith(PI);
    expect(db.tables.pending_bookings[0].status).toBe("released_sold_out");
  });

  // The break-glass (DISABLE_MANUAL_CAPTURE) sends every booking down this
  // path: a Step 8 sold-out on an already-captured payment is a refund.
  it("Step 8: the fresh price says sold out on an already-captured PaymentIntent → refunded, and told so", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "succeeded", latest_charge: { amount: 9400, amount_refunded: 0 } }));
    reslabMock.getCost.mockResolvedValue({
      costs_token: "tok_2",
      reservation: { sold_out: true, sub_total: 80, fees_total: 3, tax_total: 5, grand_total: 88, due_at_location: 20 },
    });

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: SOLD_OUT_REFUNDED });
    expect(createRefund).toHaveBeenCalledWith(PI, undefined, `refund:${PI}`);
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("refunded_sold_out");
  });
});

describe("part D — no customer details in Sentry or in a stored error", () => {
  it("an ambiguous ResLab failure: no email in the Sentry message; ResLab's body is redacted in last_error", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(
      new ReslabError(502, 'API request failed: {"message":"upstream failed for Ada.Lovelace@Example.com, plate ABC123"}')
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("needs_reconciliation");
    const messages = paymentErrorMessages();
    expect(messages.some((m) => m.startsWith(`AMBIGUOUS ResLab failure for ${PI}`))).toBe(true);
    for (const m of messages) expect(m.toLowerCase()).not.toContain("ada.lovelace@example.com");
    // The lot and dates stay: they are what a person needs to look it up.
    expect(messages.find((m) => m.startsWith("AMBIGUOUS"))).toContain(`Lot 42, ${FROM} to ${TO}`);
    const lastError = String(db.tables.pending_bookings[0].last_error);
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(lastError).toContain("ResLab ambiguous failure");
    expect(lastError.toLowerCase()).not.toContain("ada.lovelace@example.com");
    expect(lastError).not.toContain("ABC123");
  });

  it("an ambiguous failure with a LONG body: an email straddling the stored limit is never kept half-redacted", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    // A long address starting at character 1,969 of ResLab's message: a cut at
    // 2,000 BEFORE redacting leaves "jane.doe.traveler.longname@gmail", which
    // no pattern matches, and its start lands inside the 2,000 that are kept.
    const filler = `${"x ".repeat(974)} `; // 1,949 characters
    reslabMock.createReservation.mockRejectedValue(
      new ReslabError(502, `API request failed: ${filler}jane.doe.traveler.longname@gmail.com and more ${"y ".repeat(3000)}`)
    );

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    const lastError = String(db.tables.pending_bookings[0].last_error);
    expect(lastError.length).toBeLessThanOrEqual(2000);
    expect(lastError).not.toMatch(/jane|doe@|gmail/i);
  });

  it("a duplicate cart: no email in the Sentry message", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    db.seed("cart_claims", [
      {
        id: "cc1",
        cart_key: ["test", "ada.lovelace@example.com", 42, FROM, TO, 7].join("|"),
        stripe_payment_intent_id: "pi_concurrent_other",
        claimed_at: new Date().toISOString(),
        released_at: null,
        livemode: false,
      },
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("suspected_duplicate");
    const messages = paymentErrorMessages();
    expect(messages.some((m) => m.startsWith(`Duplicate cart detected — ${PI}`))).toBe(true);
    for (const m of messages) expect(m.toLowerCase()).not.toContain("ada.lovelace@example.com");
  });
});

describe("part F — a capture that does not come back `succeeded` is reported, and the booking goes ahead", () => {
  it("capture returns `processing` → one Sentry error for this PaymentIntent; the booking is still created", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    capturePaymentIntent.mockResolvedValue({ id: PI, status: "processing", amount: 9400 });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("created");
    expect(db.tables.bookings).toHaveLength(1);
    const reports = vi
      .mocked(capturePaymentError)
      .mock.calls.filter((c) => JSON.stringify(c[1]?.fingerprint) === JSON.stringify(["capture-not-succeeded", PI]));
    expect(reports).toHaveLength(1);
    expect((reports[0][0] as Error).message).toContain('returned status "processing"');
    expect((reports[0][0] as Error).message).toContain("RTL999");
    expect(reports[0][1]).toMatchObject({ stripePaymentIntentId: PI, amount: 94, inventorySource: "reslab" });
  });

  it("capture returns `succeeded` → no such report", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
    expect(paymentErrorMessages().some((m) => m.startsWith("Capture of "))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// PR 2 of the 2026-12-04 plan: ResLab's FAST HTTP 500 "This property's system
// seems down" with `errors: []` is a definite no — release, tell the customer,
// one Sentry issue per lot, one Discord line, one customer email. Anything
// short of all four conditions stays "maybe booked".
// ---------------------------------------------------------------------------

describe("PR 2 — a fast 'system seems down' 500 is a definite no", () => {
  const DOWN_MESSAGE =
    "This property's system seems down at the moment, please try again later or choose a different property.";
  const downBody = (over: Record<string, unknown> = {}) =>
    `API request failed: ${JSON.stringify({ errors: [], message: DOWN_MESSAGE, status: 500, ...over })}`;
  const NOT_CHARGED =
    "The parking facility couldn't accept this booking right now. You have not been charged. Please choose a different lot or different times.";

  // performance.now() times the create: each test sets how long ResLab "took".
  let clock = 0;
  const failAfter = (ms: number, err: unknown) =>
    reslabMock.createReservation.mockImplementation(async () => {
      clock += ms;
      throw err;
    });

  beforeEach(() => {
    clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const alerts = async () => {
    const { schedulePropertyDownAlert } = await import("@/lib/booking/property-down-alert");
    return vi.mocked(schedulePropertyDownAlert);
  };
  it("a held payment: hold cancelled (no refund), released_failed, 'not charged', one per-lot Sentry issue, one alert", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ currency: "usd" }));
    failAfter(712, new ReslabError(500, downBody()));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "failed", reason: "ResLab property system down", userMessage: NOT_CHARGED });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(cancelPaymentIntent).toHaveBeenCalledWith(PI);
    expect(createRefund).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("released_failed");
    expect(stored.last_error).toBe(
      'ResLab lot system down: payment released — HTTP 500 "This property\'s system seems down", errors [], answered in 712 ms'
    );
    // The cart claim is let go, so the customer can book again at once.
    expect(db.tables.cart_claims.length).toBeGreaterThan(0);
    expect(db.tables.cart_claims.filter((c) => c.released_at == null)).toHaveLength(0);
    // Both writes after the release are bounded, so the route answers and the
    // after() alert goes even on a stalled database.
    expect(db.signalled.some((q) => q.table === "pending_bookings" && q.payload?.status === "released_failed")).toBe(true);
    expect(db.signalled.some((q) => q.table === "cart_claims" && q.op === "update")).toBe(true);

    // ONE Sentry event, grouped per lot, no request data, no customer details;
    // the generic "rejected" and the AMBIGUOUS events are NOT raised.
    const calls = paymentErrorCalls();
    expect(calls).toHaveLength(1);
    const [err, ctx] = calls[0];
    expect((err as Error).message).toBe(
      "ResLab lot 42 refused a booking: property system down (payment released; ResLab answered in 712 ms)"
    );
    expect(ctx).toMatchObject({ fingerprint: ["reslab-property-down", "42"], ownDataOnly: true, stripePaymentIntentId: PI });

    const alert = await alerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({
      stripePaymentIntentId: PI,
      lotId: 42,
      money: "released",
      amountCents: 9400,
      currency: "usd",
      usdLabel: false,
      elapsedMs: 712,
      livemode: false,
      fallbackEmail: "Ada.Lovelace@Example.com",
      row: expect.objectContaining({ location_name: "Lot A", airport_code: "JFK", from_date: FROM, to_date: TO }),
    });
    // Not a "needs a human" case any more.
    expect(await reconciliationAlerts()).not.toHaveBeenCalled();
  });

  it("an already-captured payment (pre-PR-1 Link): refunded, refunded_failed, refund wording, never 'not charged'", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", latest_charge: { amount_refunded: 0 } })
    );
    failAfter(500, new ReslabError(500, downBody()));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed" });
    if (out.kind !== "failed") return;
    expect(out.userMessage).toBe(
      "The parking facility couldn't accept this booking right now. We've refunded your payment in full — refunds take 5–10 business days to appear on your statement. Please choose a different lot or different times."
    );
    expect(out.userMessage).not.toMatch(/not been charged/);
    expect(createRefund).toHaveBeenCalledWith(PI, undefined, `refund:${PI}`);
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("refunded_failed");
    const lastError = String(db.tables.pending_bookings[0].last_error);
    expect(lastError).toMatch(/^ResLab lot system down: payment refunded — HTTP 500/);
    expect(lastError).not.toMatch(/not been charged/);
    expect((paymentErrorCalls()[0][0] as Error).message).toContain("(payment refunded;");
    expect((await alerts()).mock.calls[0][0]).toMatchObject({ money: "refunded" });
  });

  it.each([
    ["a curly apostrophe", { message: DOWN_MESSAGE.replace("'", "’") }],
    ["upper case", { message: DOWN_MESSAGE.toUpperCase() }],
    ["leading whitespace", { message: `  ${DOWN_MESSAGE}` }],
  ])("matches %s", async (_label, over) => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    failAfter(300, new ReslabError(500, downBody(over)));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: NOT_CHARGED });
    expect(db.tables.pending_bookings[0].status).toBe("released_failed");
  });

  it.each([
    ["a non-empty errors list", 500, downBody({ errors: ["vehicle_make is required"] }), 700],
    ["errors missing", 500, `API request failed: ${JSON.stringify({ message: DOWN_MESSAGE })}`, 700],
    ["errors not a list", 500, downBody({ errors: {} }), 700],
    ["another 500 message", 500, downBody({ message: "Server Error" }), 700],
    ["the message not at the start", 500, downBody({ message: `Note: ${DOWN_MESSAGE}` }), 700],
    ["the message on a 502", 502, downBody(), 700],
    ["the message on a 503", 503, downBody(), 700],
    ["a non-JSON 500", 500, "API request failed: <html>This property's system seems down</html>", 700],
    ["an answer at exactly 5 s", 500, downBody(), 5_000],
    ["a slow answer (6 s)", 500, downBody(), 6_000],
  ])("stays 'maybe booked' on %s: money left alone, needs_reconciliation, no property-down alert", async (_label, status, body, ms) => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    failAfter(ms, new ReslabError(status, body));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "needs_reconciliation", reason: "ResLab ambiguous failure", retryable: false });
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(await alerts()).not.toHaveBeenCalled();
    expect(paymentErrorCalls().some(([e]) => (e as Error).message.includes("property system down"))).toBe(false);
  });

  it("an aborted request (our own timeout) stays 'maybe booked' even with no time recorded", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    failAfter(100, Object.assign(new Error("aborted"), { name: "AbortError" }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out.kind).toBe("needs_reconciliation");
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("the row was already moved by another caller: the money is released once, but no alert is sent", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockImplementation(async () => {
      clock += 400;
      // Another caller finished this payment while ResLab was answering.
      db.tables.pending_bookings[0].status = "released_failed";
      throw new ReslabError(500, downBody());
    });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed", userMessage: NOT_CHARGED });
    expect(cancelPaymentIntent).toHaveBeenCalledTimes(1);
    expect(await alerts()).not.toHaveBeenCalled();
  });

  const STORED_RELEASED =
    'ResLab lot system down: payment released — HTTP 500 "This property\'s system seems down", errors [], answered in 712 ms';

  it("a later caller (the webhook won) gets the same 'choose a different lot' answer, and ResLab is not called again", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "released_failed", last_error: STORED_RELEASED })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "canceled" }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "failed", reason: "payment already released: lot system down", userMessage: NOT_CHARGED });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(await alerts()).not.toHaveBeenCalled();
  });

  it("a later caller after a property-down REFUND is told about the refund, not 'not charged'", async () => {
    db.seed("pending_bookings", [
      pendingRow({ status: "refunded_failed", last_error: STORED_RELEASED.replace("payment released", "payment refunded") }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      paymentIntent({ status: "succeeded", latest_charge: { amount_refunded: 9400 } })
    );

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed" });
    if (out.kind !== "failed") return;
    expect(out.userMessage).toMatch(/^The parking facility couldn't accept this booking right now\. We've refunded your payment in full/);
    expect(out.userMessage).not.toMatch(/not been charged/);
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });

  it("any other released row keeps the generic answer", async () => {
    db.seed("pending_bookings", [pendingRow({ status: "released_failed", last_error: "Validation error — HTTP 422: x" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "canceled" }));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "failed" });
    if (out.kind === "failed") expect(out.userMessage).toBe("This booking couldn't be completed. You have not been charged — please start your booking again.");
  });

  it("an earlier attempt with no recorded outcome: ResLab is not called again (the re-drive guard), so no refusal can release the money", async () => {
    // A row handed back after an earlier create began (a crash, or a failed
    // write of the reservation number): that create may have committed.
    db.seed("pending_bookings", [pendingRow({ reslab_attempt_started_at: "2026-12-13T10:00:00.000Z" })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    failAfter(400, new ReslabError(500, downBody()));

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "needs_reconciliation", reason: "an earlier ResLab attempt has no recorded outcome", retryable: false });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("needs_reconciliation");
    expect(String(stored.last_error)).toContain("An earlier ResLab attempt (started 2026-12-13T10:00:00.000Z) has no recorded outcome");
    expect(paymentErrorCalls().some(([e]) => (e as Error).message.startsWith("AMBIGUOUS"))).toBe(false);
    expect(await alerts()).not.toHaveBeenCalled();
    expect(await reconciliationAlerts()).toHaveBeenCalledTimes(1);
  });

  it("the row cannot be marked after the release: this caller still answers truly, and the customer and team are told (from the claimed row), once", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    failAfter(400, new ReslabError(500, downBody()));
    db.failWhen("pending_bookings", "update", (p) => !!p && p.status === "released_failed", "connection reset");

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    // The money is settled, so this caller gets the true answer, not "please
    // don't rebook"; the row stays under this claim for the sweep to close.
    expect(out).toEqual({ kind: "failed", reason: "ResLab property system down", userMessage: NOT_CHARGED });
    expect(cancelPaymentIntent).toHaveBeenCalledTimes(1);
    expect(db.tables.pending_bookings[0].status).toBe("processing");
    expect(db.tables.cart_claims.filter((c) => c.released_at == null)).toHaveLength(0);
    const messages = paymentErrorCalls().map(([e]) => (e as Error).message);
    const perLot = messages.findIndex((m) => m.startsWith("ResLab lot 42 refused a booking"));
    const rowWrite = messages.findIndex((m) => m.includes("could not be marked released_failed"));
    expect(perLot).toBeGreaterThanOrEqual(0);
    expect(rowWrite).toBeGreaterThan(perLot); // alert first, then write
    expect(paymentErrorCalls()[rowWrite][1]).toMatchObject({ fingerprint: ["reslab-property-down-row-write", PI], ownDataOnly: true });
    const alert = await alerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({
      money: "released",
      row: expect.objectContaining({ location_name: "Lot A", airport_code: "JFK", from_date: FROM, to_date: TO }),
    });

    // A later caller finds the hold cancelled and stops: no second create, no second alert.
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent({ status: "canceled" }));
    const again = await createBooking({ source: "client", stripePaymentIntentId: PI });
    expect(again.kind).toBe("in_progress"); // the claim is fresh; the page asks again
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("an ordinary 4xx refusal is unchanged: the generic 'rejected' event, ResLab's message, no property-down alert", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    failAfter(300, new ReslabError(422, `API request failed: ${JSON.stringify({ errors: ["vehicle_make is required"], message: "Validation error" })}`));

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "failed", reason: "ResLab rejected the reservation", userMessage: "Validation error" });
    expect(cancelPaymentIntent).toHaveBeenCalledTimes(1);
    expect(db.tables.pending_bookings[0].status).toBe("released_failed");
    const calls = paymentErrorCalls();
    expect(calls.some(([e]) => (e as Error).message.startsWith("ResLab rejected the reservation (auth released)"))).toBe(true);
    expect(calls.some(([, ctx]) => JSON.stringify(ctx ?? {}).includes("reslab-property-down"))).toBe(false);
    expect(await alerts()).not.toHaveBeenCalled();
  });
});

describe("Dec 10 review — the two Mediums folded into PR 2", () => {
  it("an ambiguous ResLab failure is one Sentry issue PER LOT, and records ResLab's time", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(new ReslabError(502, "bad gateway"));

    await createBooking({ source: "client", stripePaymentIntentId: PI });

    const ambiguous = vi.mocked(capturePaymentError).mock.calls.find(([e]) => (e as Error).message.startsWith("AMBIGUOUS"));
    expect(ambiguous?.[1]).toMatchObject({ fingerprint: ["reslab-ambiguous", "42"], ownDataOnly: true });
    expect((ambiguous?.[0] as Error).message).toMatch(/; ResLab answered in \d+ ms$/);
    expect(String(db.tables.pending_bookings[0].last_error)).toMatch(/^ResLab ambiguous failure after \d+ ms: /);
  });

  it("the 'ResLab attempt began' marker cannot be written: ResLab is NOT called, the claim is handed back for a retry", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failWhen(
      "pending_bookings",
      "update",
      (payload) => !!payload && "reslab_attempt_started_at" in payload,
      "connection reset"
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("pending");
    expect(stored.claimed_at).toBeNull();
    expect(stored.reslab_attempt_started_at ?? null).toBeNull();
    const marker = vi.mocked(capturePaymentError).mock.calls.find(([e]) => (e as Error).message.startsWith("Could not record that a ResLab attempt began"));
    expect((marker?.[0] as Error).message).toContain("ResLab was NOT called");
    expect(marker?.[1]).toMatchObject({ fingerprint: ["reslab-attempt-marker-failed"], ownDataOnly: true });
  });

  it("the marker is written before ResLab is called (the normal path)", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    let markerAtCall: unknown = "unset";
    reslabMock.createReservation.mockImplementation(async () => {
      markerAtCall = db.tables.pending_bookings[0].reslab_attempt_started_at;
      return reslabReservation();
    });

    expect((await createBooking({ source: "client", stripePaymentIntentId: PI })).kind).toBe("created");
    expect(typeof markerAtCall).toBe("string");
  });
});

describe("the re-drive guard: never call ResLab twice for one payment (Dec 14, 2026)", () => {
  const MARK = "2026-12-14T10:00:00.000Z";
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const messages = () => paymentErrorCalls().map(([e]) => (e as Error).message);
  /** The plain write of a new number (the parking write also sets a status). */
  const numberWrite = (p: Record<string, unknown> | null) =>
    !!p && "reslab_reservation_number" in p && !("status" in p);
  const ourCartClaim = () => ({
    id: "cc_ours",
    cart_key: ["test", "ada.lovelace@example.com", 42, FROM, TO, 7].join("|"),
    stripe_payment_intent_id: PI,
    claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    released_at: null,
    livemode: false,
  });

  it("the sweep finds a row whose create was cut off (stale claim, mark, no number): held for a person, nothing called, nothing released", async () => {
    db.seed("pending_bookings", [
      pendingRow({
        status: "processing",
        claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        reslab_attempt_started_at: MARK,
      }),
    ]);
    db.seed("cart_claims", [ourCartClaim()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "sweep", stripePaymentIntentId: PI });

    expect(out).toEqual({ kind: "needs_reconciliation", reason: "an earlier ResLab attempt has no recorded outcome", retryable: false });
    expect(shouldStripeRedeliver(out)).toBe(false);
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(reslabMock.getCost).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
    // The cart stays claimed until its window ends: a reservation may exist.
    expect(db.tables.cart_claims.filter((c) => c.released_at == null)).toHaveLength(1);
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("needs_reconciliation");
    expect(stored.last_error).toBe(`An earlier ResLab attempt (started ${MARK}) has no recorded outcome; ResLab was not called again`);
    const alert = await reconciliationAlerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({ status: "needs_reconciliation", stripePaymentIntentId: PI });
    const report = paymentErrorCalls().find(([e]) => (e as Error).message.startsWith("Unrecorded ResLab attempt"));
    expect((report?.[0] as Error).message).toBe(`Unrecorded ResLab attempt for ${PI}: not re-booking (lot 42)`);
    expect(report?.[1]).toMatchObject({ fingerprint: ["reslab-unrecorded-attempt", PI], ownDataOnly: true });
    // Bounded, so a slow database reaches the catch and the route answers.
    expect(db.signalled.some((q) => q.table === "pending_bookings" && q.payload?.status === "needs_reconciliation")).toBe(true);
  });

  it("the guard's write saves but its reply is lost: the team is told from the claimed row, and the row stays held", async () => {
    db.seed("pending_bookings", [pendingRow({ reslab_attempt_started_at: MARK })]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failAfterCommitWhen("pending_bookings", "update", (p) => !!p && p.status === "needs_reconciliation", "TimeoutError: signal timed out");

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("needs_reconciliation");
    expect(String(stored.last_error)).toMatch(/^An earlier ResLab attempt \(started 2026-12-14T10:00:00\.000Z\) has no recorded outcome/);
    const alert = await reconciliationAlerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({ status: "needs_reconciliation", row: expect.objectContaining({ location_name: "Lot A" }) });
    expect(messages().some((m) => m.startsWith(`Could not hold ${PI} for a person`))).toBe(true);
    expect(reslabMock.createReservation).not.toHaveBeenCalled();

    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(again.kind).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
  });

  it("a row handed back with the mark (pending): held, the earlier error kept in the reason, and a redelivery changes nothing", async () => {
    db.seed("pending_bookings", [
      pendingRow({ reslab_attempt_started_at: MARK, last_error: "pending_bookings recordReslabNumber failed: connection reset" }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(String(db.tables.pending_bookings[0].last_error)).toBe(
      `An earlier ResLab attempt (started ${MARK}) has no recorded outcome; ResLab was not called again. Before: pending_bookings recordReslabNumber failed: connection reset`
    );

    const again = await createBooking({ source: "client", stripePaymentIntentId: PI });
    expect(again.kind).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(await reconciliationAlerts()).toHaveBeenCalledTimes(1);
  });

  it("a resume (the number IS recorded) is not held: it adopts the reservation as before", async () => {
    db.seed("pending_bookings", [
      pendingRow({
        status: "processing",
        claimed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        reslab_attempt_started_at: MARK,
        reslab_reservation_number: "RTL777",
      }),
    ]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "created", reservationNumber: "RTL777" });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(paymentErrorCalls().some(([e]) => (e as Error).message.startsWith("Unrecorded ResLab attempt"))).toBe(false);
  });

  it("the number's write fails twice (the first saved, its reply lost): the third try books normally; Sentry has the number from the first failure", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failAfterCommitWhen("pending_bookings", "update", numberWrite, "TimeoutError: signal timed out");
    db.failWhen("pending_bookings", "update", numberWrite, "connection reset");

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "created", reservationNumber: "RTL999" });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).toHaveBeenCalledTimes(1);
    expect(db.tables.pending_bookings[0]).toMatchObject({ status: "completed", reslab_reservation_number: "RTL999" });
    expect(messages().some((m) => /could not be recorded/.test(m))).toBe(false);
    const once = paymentErrorCalls().filter(([e]) => /failed once/.test((e as Error).message));
    expect(once).toHaveLength(1);
    expect((once[0][0] as Error).message).toBe(
      `Recording ResLab reservation RTL999 for ${PI} failed once (pending_bookings recordReslabNumber failed: TimeoutError: signal timed out); trying again`
    );
    expect(once[0][1]).toMatchObject({ fingerprint: ["reslab-number-write-retry"], ownDataOnly: true });
  });

  it("the number's write fails every time: the number goes to Sentry (flushed) and onto the row with needs_reconciliation; nothing captured or released", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    for (let i = 0; i < 3; i++) db.failWhen("pending_bookings", "update", numberWrite, "connection reset");
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    // Logged before any write, so a function killed mid-retry still leaves it.
    expect(logged).toHaveBeenCalledWith(`[booking] ResLab reservation RTL999 created for ${PI}`);

    expect(out).toEqual({
      kind: "needs_reconciliation",
      reason: "ResLab reservation created but its number could not be recorded",
      retryable: false,
    });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(db.tables.bookings).toHaveLength(0);
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("needs_reconciliation");
    expect(stored.reslab_reservation_number).toBe("RTL999");
    expect(String(stored.last_error)).toMatch(/^ResLab reservation RTL999 was CREATED for pi_test_123 but could not be recorded/);
    const idx = paymentErrorCalls().findIndex(([e]) => /RTL999 was CREATED/.test((e as Error).message));
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(paymentErrorCalls()[idx][1]).toMatchObject({ fingerprint: ["reslab-number-not-recorded", PI], ownDataOnly: true });
    const { flush } = await import("@sentry/nextjs");
    expect(vi.mocked(flush)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(capturePaymentError).mock.invocationCallOrder[idx]).toBeLessThan(vi.mocked(flush).mock.invocationCallOrder[0]);
    // The team alert fires from that write, so it shows the number; the flush came first.
    const alert = await reconciliationAlerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0].row).toMatchObject({ reslab_reservation_number: "RTL999" });
    expect(vi.mocked(flush).mock.invocationCallOrder[0]).toBeLessThan(alert.mock.invocationCallOrder[0]);
    // Every write around the create carries a timeout (the fake never hangs, so this is the proof).
    const bounded = db.signalled.filter((q) => q.table === "pending_bookings" && q.op === "update");
    expect(bounded.filter((q) => numberWrite(q.payload))).toHaveLength(3);
    expect(bounded.some((q) => q.payload?.status === "needs_reconciliation" && q.payload?.reslab_reservation_number === "RTL999")).toBe(true);
    expect(bounded.some((q) => typeof q.payload?.reslab_attempt_started_at === "string")).toBe(true);

    // A redelivery adopts nothing and books nothing: the row is terminal.
    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(again.kind).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("…and the parking write fails too: handed back with the number in last_error; the redelivery's guard keeps it and ResLab is called once in all", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    for (let i = 0; i < 3; i++) db.failWhen("pending_bookings", "update", numberWrite, "connection reset");
    db.failWhen(
      "pending_bookings",
      "update",
      (p) => !!p && p.status === "needs_reconciliation" && "reslab_reservation_number" in p,
      "connection reset"
    );

    const first = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(first).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    const handedBack = db.tables.pending_bookings[0];
    expect(handedBack.status).toBe("pending");
    expect(typeof handedBack.reslab_attempt_started_at).toBe("string");
    expect(handedBack.reslab_reservation_number).toBeNull();
    expect(String(handedBack.last_error)).toContain("RTL999 was CREATED");
    // A copy: the fake updates its row objects in place.
    const firstLastError = String(handedBack.last_error);

    // The team is told now, from the claimed row, with the number.
    const alert = await reconciliationAlerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({ status: "needs_reconciliation", row: expect.objectContaining({ reslab_reservation_number: "RTL999" }) });

    // The redelivery's guard cannot write either: handed back with last_error UNCHANGED.
    db.failWhen("pending_bookings", "update", (p) => !!p && p.status === "needs_reconciliation", "connection reset");
    const second = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(second).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(db.tables.pending_bookings[0].status).toBe("pending");
    expect(db.tables.pending_bookings[0].last_error).toBe(firstLastError);
    expect(typeof db.tables.pending_bookings[0].reslab_attempt_started_at).toBe("string");
    expect(messages().some((m) => m.startsWith(`Could not hold ${PI} for a person`))).toBe(true);
    // Its own alert. The real one emails once per payment; Discord can post
    // twice if two alerts for one payment race.
    expect(alert).toHaveBeenCalledTimes(2);

    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(again).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(reslabMock.getCost).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).not.toHaveBeenCalled();
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("needs_reconciliation");
    expect(String(stored.last_error)).toMatch(/has no recorded outcome; ResLab was not called again\. Before: .*RTL999 was CREATED/);
  });

  it("the ambiguous answer cannot be written: handed back, and the redelivery is held by the guard, not re-booked", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(new ReslabError(502, "bad gateway"));
    db.failWhen("pending_bookings", "update", (p) => !!p && p.status === "needs_reconciliation", "connection reset");

    const first = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(first).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(db.tables.pending_bookings[0].status).toBe("pending");
    // Told at once, from the claimed row (the write may have saved).
    const alert = await reconciliationAlerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0].reason).toMatch(/^ResLab ambiguous failure after \d+ ms: /);
    // ResLab's answer is kept on the handed-back row, then in the guard's reason.
    expect(String(db.tables.pending_bookings[0].last_error)).toMatch(
      /^pending_bookings needs_reconciliation after an ambiguous ResLab answer failed: ResLab ambiguous failure after \d+ ms: .*bad gateway.* Then: /
    );

    reslabMock.createReservation.mockResolvedValue(reslabReservation("RTL_SECOND"));
    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(again).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(db.tables.pending_bookings[0].reslab_reservation_number).toBeNull();
    expect(String(db.tables.pending_bookings[0].last_error)).toMatch(/Before: .*ResLab ambiguous failure after \d+ ms: .*bad gateway/);
  });

  it("the ambiguous answer's write saves but its reply is lost: the team is still told; a redelivery books nothing", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    reslabMock.createReservation.mockRejectedValue(new ReslabError(502, "bad gateway"));
    db.failAfterCommitWhen("pending_bookings", "update", (p) => !!p && p.status === "needs_reconciliation", "TimeoutError: signal timed out");

    await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(db.signalled.some((q) => q.payload?.status === "needs_reconciliation")).toBe(true);
    const alert = await reconciliationAlerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({ status: "needs_reconciliation", row: expect.objectContaining({ location_name: "Lot A" }) });

    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(again.kind).toBe("needs_reconciliation");
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
  });

  it("the mark's write commits but its reply is lost: ResLab was not called, so the mark is cleared and the next call books normally", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failAfterCommitWhen(
      "pending_bookings",
      "update",
      (p) => !!p && typeof p.reslab_attempt_started_at === "string",
      "connection reset"
    );

    const first = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(first).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("pending");
    expect(db.tables.pending_bookings[0].reslab_attempt_started_at).toBeNull();
    expect(db.signalled.some((q) => q.payload?.status === "pending" && q.payload?.reslab_attempt_started_at === null)).toBe(true);

    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(again).toMatchObject({ kind: "created", reservationNumber: "RTL999" });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(paymentErrorCalls().some(([e]) => (e as Error).message.startsWith("Unrecorded ResLab attempt"))).toBe(false);
  });

  it("the parking write saves but its reply is lost: the team is still told (from the claimed row, with the number); a redelivery books nothing", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    for (let i = 0; i < 3; i++) db.failWhen("pending_bookings", "update", numberWrite, "connection reset");
    db.failAfterCommitWhen(
      "pending_bookings",
      "update",
      (p) => !!p && p.status === "needs_reconciliation" && "reslab_reservation_number" in p,
      "TimeoutError: signal timed out"
    );

    const first = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(first).toMatchObject({ kind: "needs_reconciliation" });
    expect(db.tables.pending_bookings[0]).toMatchObject({ status: "needs_reconciliation", reslab_reservation_number: "RTL999" });
    const alert = await reconciliationAlerts();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toMatchObject({
      stripePaymentIntentId: PI,
      status: "needs_reconciliation",
      row: expect.objectContaining({ reslab_reservation_number: "RTL999", location_name: "Lot A" }),
    });

    const again = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
    expect(again).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(capturePaymentIntent).not.toHaveBeenCalled();
  });

  it("a webhook that arrives DURING a live create is told 'in progress', never held: the guard runs only after the claim", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    let inner: unknown;
    reslabMock.createReservation.mockImplementation(async () => {
      // The row is now processing, freshly claimed, with the mark and no number.
      inner = await createBooking({ source: "webhook", stripePaymentIntentId: PI });
      return reslabReservation();
    });

    const out = await createBooking({ source: "client", stripePaymentIntentId: PI });

    expect(inner).toMatchObject({ kind: "in_progress" });
    expect(out).toMatchObject({ kind: "created", reservationNumber: "RTL999" });
    expect(reslabMock.createReservation).toHaveBeenCalledTimes(1);
    expect(await reconciliationAlerts()).not.toHaveBeenCalled();
    expect(messages().some((m) => m.startsWith("Unrecorded ResLab attempt"))).toBe(false);
  });

  it("the guard comes before the cart claim: another payment holding the same cart does not get this one released as a duplicate", async () => {
    db.seed("pending_bookings", [pendingRow({ reslab_attempt_started_at: MARK })]);
    db.seed("cart_claims", [{ ...ourCartClaim(), id: "cc_other", stripe_payment_intent_id: "pi_other", claimed_at: new Date().toISOString() }]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: false });
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
  });

  it("the mark's write is pinned to this caller's claim: a caller whose claim was taken writes no mark and never calls ResLab", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failWhen(
      "pending_bookings",
      "update",
      (p) => {
        // Just before the mark's write, another caller takes the claim.
        if (p && typeof p.reslab_attempt_started_at === "string") db.tables.pending_bookings[0].claimed_at = "2026-12-14T09:00:00.000Z";
        return false;
      },
      "never"
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("processing");
    expect(stored.claimed_at).toBe("2026-12-14T09:00:00.000Z");
    expect(stored.reslab_attempt_started_at ?? null).toBeNull(); // the seeded row has no mark
    expect(messages().some((m) => m.includes("no row matched (not this caller's claim)"))).toBe(true);
  });

  it("the mark's write needs the row still processing: a row another path has moved on is not marked, and ResLab is not called", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    db.failWhen(
      "pending_bookings",
      "update",
      (p) => {
        // Just before the mark's write, the row is moved on (same claim).
        if (p && typeof p.reslab_attempt_started_at === "string") db.tables.pending_bookings[0].status = "needs_reconciliation";
        return false;
      },
      "never"
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    expect(db.tables.pending_bookings[0].status).toBe("needs_reconciliation");
    expect(db.tables.pending_bookings[0].reslab_attempt_started_at ?? null).toBeNull();
  });

  it("clearing the mark is pinned to this caller's claim: a late hand-back never erases the mark of a create another caller began", async () => {
    db.seed("pending_bookings", [pendingRow()]);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(paymentIntent());
    // The mark saves; its reply is lost.
    db.failAfterCommitWhen("pending_bookings", "update", (p) => !!p && typeof p.reslab_attempt_started_at === "string", "connection reset");
    db.failWhen(
      "pending_bookings",
      "update",
      (p) => {
        // Before the hand-back lands, another caller has taken the claim (and begun its create).
        if (p && p.status === "pending" && p.reslab_attempt_started_at === null) db.tables.pending_bookings[0].claimed_at = "2026-12-14T09:00:00.000Z";
        return false;
      },
      "never"
    );

    const out = await createBooking({ source: "webhook", stripePaymentIntentId: PI });

    expect(out).toMatchObject({ kind: "needs_reconciliation", retryable: true });
    expect(reslabMock.createReservation).not.toHaveBeenCalled();
    const stored = db.tables.pending_bookings[0];
    expect(stored.status).toBe("processing");
    expect(stored.claimed_at).toBe("2026-12-14T09:00:00.000Z");
    expect(typeof stored.reslab_attempt_started_at).toBe("string");
  });
});
