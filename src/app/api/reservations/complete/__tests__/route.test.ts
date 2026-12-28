/**
 * POST /api/reservations/complete — the finishing page's answer when the
 * booking is in reconciliation (launch-QA finding #8, Oct 28 2026): the page
 * must be able to say what is on the card, from Stripe's own figures, and give
 * the customer a reference. It must never say "not charged".
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const retrieve = vi.hoisted(() => vi.fn());
const createBooking = vi.hoisted(() => vi.fn());
const answerFromPendingRow = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stripe/client", () => ({ stripe: { paymentIntents: { retrieve } } }));
vi.mock("@/lib/booking/create-booking", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/booking/create-booking")>()),
  createBooking,
  answerFromPendingRow,
}));
// The pending_bookings row's confirmation_params (null = no row).
const stored = vi.hoisted(() => ({ params: null as Record<string, string> | null }));
vi.mock("@/lib/supabase/server", () => ({
  createAdminClient: async () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: stored.params ? { confirmation_params: stored.params } : null }),
        }),
      }),
    }),
  }),
}));
vi.mock("@/lib/sentry", () => ({ capturePaymentError: vi.fn(), captureBookingError: vi.fn() }));

import { POST } from "../route";
import { bookingKey } from "@/lib/confirmation/booking-key";
import { outcomeForSettledStatus } from "@/lib/booking/create-booking";

const SECRET = "pi_abc_secret_xyz";
const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/reservations/complete", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    })
  );

const pi = (status: string, over: Record<string, unknown> = {}) => ({
  id: "pi_abc",
  client_secret: SECRET,
  status,
  amount: 2537,
  amount_capturable: status === "requires_capture" ? 2537 : 0,
  amount_received: status === "succeeded" ? 2537 : 0,
  currency: "usd",
  metadata: { customerEmail: "ada@example.com" },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  stored.params = null;
  retrieve.mockResolvedValue(pi("requires_capture"));
  answerFromPendingRow.mockResolvedValue(null);
});

// 2026-12-04 plan, part C: a `canceled` PaymentIntent may be a hold WE released
// after the lot refused, or one a person is resolving. "Try a different payment
// method" is then the wrong advice. The engine's answerFromPendingRow (tested
// with real rows in create-booking.test.ts) decides; this pins the mapping.
describe("POST /api/reservations/complete — a canceled payment our row already explains", () => {
  const canceledAnswer = async (answer: unknown) => {
    retrieve.mockResolvedValue(pi("canceled"));
    answerFromPendingRow.mockResolvedValue(answer);
    return (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
  };

  it("released_failed → 'failed', 'You have not been charged', never 'payment wasn't completed'", async () => {
    const body = await canceledAnswer(outcomeForSettledStatus("released_failed"));
    expect(body).toEqual({
      state: "failed",
      message: "This booking couldn't be completed. You have not been charged — please start your booking again.",
    });
    expect(answerFromPendingRow).toHaveBeenCalledWith("pi_abc");
    expect(createBooking).not.toHaveBeenCalled();
  });

  it("released_sold_out → the sold-out answer", async () => {
    expect(await canceledAnswer(outcomeForSettledStatus("released_sold_out"))).toEqual({
      state: "failed",
      message: "This parking option sold out while you were confirming payment. You have not been charged.",
    });
  });

  it("the release is still being written (a fresh claim: in_progress) → keep polling, never a final answer", async () => {
    expect(await canceledAnswer({ kind: "in_progress" })).toEqual({ state: "pending" });
    expect(createBooking).not.toHaveBeenCalled();
  });

  it("a duplicate of a booking already made → 'check your email for the original confirmation'", async () => {
    const body = await canceledAnswer(outcomeForSettledStatus("suspected_duplicate"));
    expect(body.state).toBe("failed");
    expect(body.message).toMatch(/already submitted.*check your email for the original confirmation/);
  });

  it("a payment a person is resolving → needs_support with the reference, never 'we haven't booked anything'", async () => {
    const body = await canceledAnswer(outcomeForSettledStatus("needs_reconciliation"));
    expect(body).toMatchObject({ state: "needs_support", reference: "pi_abc" });
    expect(body.message).not.toMatch(/haven't booked|not been charged/i);
  });

  it("no answer from our row (no row, the read failed, or a status that does not settle it) → today's 'payment_failed'", async () => {
    const body = await canceledAnswer(null);
    expect(body.state).toBe("payment_failed");
    expect(createBooking).not.toHaveBeenCalled();
  });

  it("requires_payment_method never looks at our row (a declined card is the customer's to retry)", async () => {
    retrieve.mockResolvedValue(pi("requires_payment_method"));
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body.state).toBe("payment_failed");
    expect(answerFromPendingRow).not.toHaveBeenCalled();
  });

  it("a wrong client secret is refused before our row is read", async () => {
    retrieve.mockResolvedValue(pi("canceled"));
    const res = await post({ paymentIntentId: "pi_abc", clientSecret: "pi_abc_secret_WRONG" });
    expect(res.status).toBe(404);
    expect(answerFromPendingRow).not.toHaveBeenCalled();
  });
});

describe("POST /api/reservations/complete — needs_support answer", () => {
  it("carries the reference and Stripe's amount for a hold, and never says 'not charged'", async () => {
    createBooking.mockResolvedValue({ kind: "needs_reconciliation", reason: "ResLab ambiguous failure", retryable: false });
    const res = await post({ paymentIntentId: "pi_abc", clientSecret: SECRET });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      state: "needs_support",
      reference: "pi_abc",
      amountCents: 2537,
      currency: "usd",
      charge: "hold",
    });
    expect(body.message).not.toMatch(/not (been )?charged/i);
    expect(body.message).not.toMatch(/charged twice/i);
    expect(body.message).not.toMatch(/business day/i); // no deadline the code can't enforce
    // A US-dollar payment's answer has no currency-label key.
    expect(body).not.toHaveProperty("usdLabel");
  });

  it("a Canadian-dollar lot's payment (stamped CAD) adds usdLabel: true, so the page writes US$", async () => {
    retrieve.mockResolvedValue(pi("requires_capture", { metadata: { customerEmail: "ada@example.com", reslabCurrency: "CAD" } }));
    createBooking.mockResolvedValue({ kind: "needs_reconciliation", reason: "ResLab ambiguous failure", retryable: false });
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toMatchObject({ state: "needs_support", amountCents: 2537, currency: "usd", charge: "hold", usdLabel: true });
  });

  it("reads the card AFTER the engine ran: a hold before, captured after → says 'captured' (review High, Oct 28)", async () => {
    retrieve.mockResolvedValueOnce(pi("requires_capture")).mockResolvedValueOnce(pi("succeeded"));
    createBooking.mockResolvedValue({ kind: "needs_reconciliation", reason: "booking insert rejected after capture", retryable: false });
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toMatchObject({ state: "needs_support", charge: "captured", amountCents: 2537, currency: "usd" });
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  it("says nothing about the amount while the payment is still 'processing' or the second read fails", async () => {
    retrieve.mockResolvedValueOnce(pi("requires_capture")).mockResolvedValueOnce(pi("processing"));
    createBooking.mockResolvedValue({ kind: "needs_reconciliation", reason: "x", retryable: false });
    let body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toMatchObject({ state: "needs_support", reference: "pi_abc" });
    expect(body).not.toHaveProperty("charge");
    expect(body).not.toHaveProperty("amountCents");

    retrieve.mockResolvedValueOnce(pi("requires_capture")).mockRejectedValueOnce(new Error("stripe down"));
    body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toMatchObject({ state: "needs_support", reference: "pi_abc" });
    expect(body).not.toHaveProperty("charge");
  });

  it("a RETRYABLE needs_reconciliation (we could not read our own state) keeps the page polling", async () => {
    createBooking.mockResolvedValue({ kind: "needs_reconciliation", reason: "db blip", retryable: true });
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toEqual({ state: "pending" });
    expect(retrieve).toHaveBeenCalledTimes(1); // no money read for a transient fault
  });

  it("bounds the post-fulfilment Stripe read (a function timeout would skip the catch)", async () => {
    createBooking.mockResolvedValue({ kind: "needs_reconciliation", reason: "x", retryable: false });
    await post({ paymentIntentId: "pi_abc", clientSecret: SECRET });
    expect(retrieve).toHaveBeenNthCalledWith(2, "pi_abc", { expand: ["latest_charge"] }, { timeout: 4_000, maxNetworkRetries: 0 });
  });

  it("a payment refunded in full after the engine ran → no figure (the page's 'not final' sentence)", async () => {
    retrieve
      .mockResolvedValueOnce(pi("requires_capture"))
      .mockResolvedValueOnce(pi("succeeded", { latest_charge: { id: "ch_1", amount_refunded: 2537 } }));
    createBooking.mockResolvedValue({ kind: "needs_reconciliation", reason: "x", retryable: false });
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toMatchObject({ state: "needs_support", reference: "pi_abc" });
    expect(body).not.toHaveProperty("charge");
  });

  it("a wrong client secret is a 404 with nothing about the payment", async () => {
    const res = await post({ paymentIntentId: "pi_abc", clientSecret: "pi_abc_secret_WRONG" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
    expect(createBooking).not.toHaveBeenCalled();
  });

  it("the other answers are unchanged: booked carries the confirmation URL, failed carries the engine's message", async () => {
    createBooking.mockResolvedValue({ kind: "already_exists", reservationNumber: "RTL1" });
    let body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toMatchObject({ state: "booked", reservationNumber: "RTL1" });
    expect(body.confirmationUrl).toBe("/confirmation/RTL1");

    createBooking.mockResolvedValue({ kind: "sold_out" });
    body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body.state).toBe("failed");
    expect(body).not.toHaveProperty("amountCents");
  });

  it("booked: the URL never carries the email (analytics records URLs); guestEmail comes from the PaymentIntent", async () => {
    stored.params = { lot: "reslab-275", checkin: "2026-11-20", email: "typed@example.com" };
    createBooking.mockResolvedValue({ kind: "created", reservationNumber: "RTL2" });
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET, email: "attacker@example.com" })).json();
    expect(body.confirmationUrl).toBe("/confirmation/RTL2?lot=reslab-275&checkin=2026-11-20");
    expect(body.confirmationUrl).not.toContain("email");
    expect(body.guestEmail).toBe("ada@example.com");
  });

  it("booked: the signed booking key comes back too, and never in the URL", async () => {
    vi.stubEnv("BOOKING_LINK_SIGNING_SECRET", "test-secret-one");
    createBooking.mockResolvedValue({ kind: "created", reservationNumber: "RTL2" });
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body.bookingKey).toBe(bookingKey("RTL2"));
    expect(body.confirmationUrl).not.toContain("booking_key");
    vi.unstubAllEnvs();
  });

  it("a wrong client secret never gets a key (404 before any booking work)", async () => {
    vi.stubEnv("BOOKING_LINK_SIGNING_SECRET", "test-secret-one");
    const res = await post({ paymentIntentId: "pi_abc", clientSecret: "pi_abc_secret_WRONG" });
    expect(await res.json()).toEqual({ error: "Not found" });
    vi.unstubAllEnvs();
  });

  it("booked with the signing secret missing: no key (the page uses the email), and the booking answer stands", async () => {
    vi.stubEnv("BOOKING_LINK_SIGNING_SECRET", "");
    createBooking.mockResolvedValue({ kind: "already_exists", reservationNumber: "RTL3" });
    const body = await (await post({ paymentIntentId: "pi_abc", clientSecret: SECRET })).json();
    expect(body).toMatchObject({ state: "booked", reservationNumber: "RTL3", guestEmail: "ada@example.com" });
    expect(body.bookingKey).toBeUndefined();
    vi.unstubAllEnvs();
  });
});
