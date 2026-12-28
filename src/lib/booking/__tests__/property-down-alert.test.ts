/**
 * ResLab's fast "system seems down" is a definite no since PR 2 of the
 * 2026-12-04 plan: the team hears once (Discord) and the customer is told once
 * (email), with words that match what happened to their money.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const postToDiscord = vi.hoisted(() => vi.fn());
const send = vi.hoisted(() => vi.fn());
const capturePaymentError = vi.hoisted(() => vi.fn());
const after = vi.hoisted(() => vi.fn());

vi.mock("next/server", () => ({ after }));
vi.mock("@/lib/digest/discord", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/digest/discord")>()),
  postToDiscord,
}));
vi.mock("@/lib/resend/client", () => ({ resend: { emails: { send } }, FROM_EMAIL: "Triply <bookings@triplypro.com>" }));
vi.mock("@/lib/sentry", () => ({ capturePaymentError }));
vi.mock("@/config/admin", () => ({ PAYMENT_ALERT_EMAILS: ["team@example.com"] }));

import {
  alertPropertyDown,
  buildPropertyDownEmail,
  propertyDownEmbed,
  schedulePropertyDownAlert,
  type PropertyDownAlertInput,
} from "../property-down-alert";
import type { ReconciliationAlertRow } from "../reconciliation-alert";

const WEBHOOK = "https://discord.com/api/webhooks/123456789/AbCdEf_gh-ij";
const PI = "pi_down_1";

const row = (over: Partial<ReconciliationAlertRow> = {}): ReconciliationAlertRow => ({
  livemode: true,
  customer: { firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" },
  location_name: "ARB Parking Philadelphia",
  airport_code: "PHL",
  from_date: "2026-12-12 10:00:00",
  to_date: "2026-12-15 16:00:00",
  reslab_reservation_number: null,
  inventory_source: "reslab",
  ...over,
});

const input = (over: Partial<PropertyDownAlertInput> = {}): PropertyDownAlertInput => ({
  stripePaymentIntentId: PI,
  lotId: 274,
  money: "released",
  amountCents: 9400,
  currency: "usd",
  usdLabel: false,
  elapsedMs: 712,
  livemode: true,
  fallbackEmail: "meta@example.com",
  row: row(),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DISCORD_BOOKING_ALERTS_WEBHOOK_URL = WEBHOOK;
  postToDiscord.mockResolvedValue({ kind: "posted", status: 200, retried: false });
  send.mockResolvedValue({ data: { id: "em_1" }, error: null });
});
afterEach(() => {
  delete process.env.DISCORD_BOOKING_ALERTS_WEBHOOK_URL;
});

describe("buildPropertyDownEmail — the wording Tom approved (Dec 13, 2026)", () => {
  it("a released hold: 'you have not been charged', the hold figure, literal dates, the airport link, the reference", () => {
    const email = buildPropertyDownEmail(input());
    expect(email).not.toBeNull();
    if (!email) return;
    expect(email.to).toBe("ada@example.com");
    expect(email.subject).toBe("We couldn't book ARB Parking Philadelphia — you have not been charged");
    expect(email.text).toContain("Hi Ada,");
    expect(email.text).toContain(
      "We're sorry: we couldn't book ARB Parking Philadelphia for Dec 12, 2026 at 10:00 AM – Dec 15, 2026 at 4:00 PM. The lot's reservation system was down when we tried."
    );
    expect(email.text).toContain(
      "You have not been charged. We've released the $94.00 hold on your card. If your bank still shows it as pending, it will drop off on its own. How quickly depends on your bank, usually a few days."
    );
    expect(email.text).toContain(
      "Your parking is not booked, so please book a different lot for this trip: https://www.triplypro.com/search?airport=PHL&checkin=2026-12-12&checkout=2026-12-15"
    );
    expect(email.text).toContain(`Your reference: ${PI}. Quote it if you contact us at support@triplypro.com.`);
    expect(email.html).toContain("<strong>You have not been charged.</strong>");
    expect(email.html).toContain("Find parking at PHL");
    expect(email.text).not.toMatch(/refund/i);
  });

  it("a refunded payment: the refund paragraph, and never 'not been charged'", () => {
    const email = buildPropertyDownEmail(input({ money: "refunded" }));
    if (!email) throw new Error("expected an email");
    expect(email.subject).toBe("We couldn't book ARB Parking Philadelphia — your payment has been refunded");
    expect(email.text).toContain("We've refunded your $94.00 payment in full. Refunds take 5–10 business days to appear on your statement.");
    expect(`${email.subject} ${email.text} ${email.html}`).not.toMatch(/not been charged|hold/i);
  });

  it("nothing was held: 'not charged' with no hold figure", () => {
    const email = buildPropertyDownEmail(input({ money: "nothing" }));
    if (!email) throw new Error("expected an email");
    expect(email.text).toContain("You have not been charged.\n");
    expect(email.text).not.toMatch(/hold|\$94/);
  });

  it("a Canadian lot charged in US dollars reads US$", () => {
    expect(buildPropertyDownEmail(input({ usdLabel: true }))?.text).toContain("released the US$94.00 hold");
  });

  it("no currency on the payment: the amount is left out rather than guessed", () => {
    const email = buildPropertyDownEmail(input({ currency: "" }));
    expect(email?.text).toContain("You have not been charged.\n");
  });

  it("falls back to the PaymentIntent's address; no address at all → no email", () => {
    expect(buildPropertyDownEmail(input({ row: row({ customer: null }) }))?.to).toBe("meta@example.com");
    expect(buildPropertyDownEmail(input({ row: row({ customer: null }), fallbackEmail: null }))).toBeNull();
  });

  it("no usable airport code: the link goes to the homepage", () => {
    for (const airport_code of ["RESLAB", "", null]) {
      const email = buildPropertyDownEmail(input({ row: row({ airport_code }) }));
      expect(email?.text).toContain("this trip: https://www.triplypro.com/\n");
      expect(email?.html).toContain(">Find parking</a>");
    }
  });

  it("the search link carries the trip's dates only when both read as dates", () => {
    const odd = buildPropertyDownEmail(input({ row: row({ from_date: "soon", to_date: "2026-12-15 16:00:00" }) }));
    expect(odd?.text).toContain("this trip: https://www.triplypro.com/search?airport=PHL\n");
  });

  it("no lot name: says 'your parking'", () => {
    const email = buildPropertyDownEmail(input({ row: row({ location_name: null }) }));
    expect(email?.subject).toBe("We couldn't book your parking — you have not been charged");
  });

  it("escapes what came from the customer or the lot", () => {
    const email = buildPropertyDownEmail(
      input({ row: row({ customer: { firstName: "<b>Ada</b>", email: "ada@example.com" }, location_name: "Lot <script>" }) })
    );
    expect(email?.html).not.toContain("<b>Ada</b>");
    expect(email?.html).not.toContain("<script>");
    expect(email?.html).toContain("&lt;b&gt;Ada&lt;/b&gt;");
  });

  it("dates are the row's literal strings (no timezone shift)", () => {
    const email = buildPropertyDownEmail(input({ row: row({ from_date: "2026-12-31 23:30:00", to_date: "2027-01-01 00:15:00" }) }));
    expect(email?.text).toContain("Dec 31, 2026 at 11:30 PM – Jan 1, 2027 at 12:15 AM");
  });
});

describe("propertyDownEmbed — the Discord line", () => {
  it("live: lot, dates, money, emailed, ResLab's time, the hide-the-lot hint, the Stripe link", () => {
    const embed = propertyDownEmbed(input(), "sent");
    expect(embed.title).toBe("Lot 274 refused a booking: system down");
    expect(embed.description).toContain("ARB Parking Philadelphia (PHL) · Dec 12, 2026 at 10:00 AM → Dec 15, 2026 at 4:00 PM");
    expect(embed.description).toContain("Customer not charged ($94.00 hold released) and emailed. ResLab answered in 0.7 s.");
    expect(embed.description).toContain("If it repeats, hide the lot (one-line PR, like #224).");
    expect(embed.description).toContain(`https://dashboard.stripe.com/payments/${PI}`);
    expect(JSON.stringify(embed)).not.toContain("ada@example.com");
  });

  it("test mode: [TEST] and the test dashboard; refunded and not-emailed are said", () => {
    const embed = propertyDownEmbed(input({ row: row({ livemode: false }), money: "refunded" }), "no_email");
    expect(embed.title).toBe("[TEST] Lot 274 refused a booking: system down");
    expect(embed.description).toContain("Customer refunded ($94.00) — NOT emailed (no address on file): contact them from Stripe.");
    expect(embed.description).toContain(`https://dashboard.stripe.com/test/payments/${PI}`);
  });

  it("says how the email went: never 'emailed' unless it was", () => {
    expect(propertyDownEmbed(input(), "failed").description).toContain(
      "Customer not charged ($94.00 hold released) — the customer email FAILED: contact them from Stripe."
    );
    expect(propertyDownEmbed(input(), "unconfirmed").description).toContain(
      "— the customer email did not confirm in time (it may still arrive): check Resend, then contact them from Stripe."
    );
    for (const outcome of ["failed", "unconfirmed", "no_email"] as const) {
      expect(propertyDownEmbed(input(), outcome).description).not.toContain("and emailed");
    }
  });
});

describe("alertPropertyDown", () => {
  it("live: Discord with @here and one customer email keyed on the PaymentIntent", async () => {
    const result = await alertPropertyDown(input());
    expect(result).toEqual({ team: true, customer: "sent" });
    expect(postToDiscord).toHaveBeenCalledTimes(1);
    const [url, , opts] = postToDiscord.mock.calls[0];
    expect(url).toBe(WEBHOOK);
    expect(opts).toMatchObject({ content: "@here", allowedMentions: { parse: ["everyone"] } });
    expect(send).toHaveBeenCalledTimes(1);
    const [mail, sendOpts] = send.mock.calls[0];
    expect(mail.to).toBe("ada@example.com");
    expect(mail.subject).toContain("you have not been charged");
    expect(mail.replyTo).toBe("support@triplypro.com"); // a reply reaches a person, not bookings@
    expect(sendOpts).toEqual({ idempotencyKey: `property-down/customer/${PI}` });
    expect(capturePaymentError).not.toHaveBeenCalled();
  });

  it("the email goes first; the Discord line is posted after it with the outcome", async () => {
    await alertPropertyDown(input());
    expect(send.mock.invocationCallOrder[0]).toBeLessThan(postToDiscord.mock.invocationCallOrder[0]);
    expect(postToDiscord.mock.calls[0][1].description).toContain("and emailed.");
  });

  it("test mode: no @here", async () => {
    await alertPropertyDown(input({ row: row({ livemode: false }) }));
    const [, , opts] = postToDiscord.mock.calls[0];
    expect(opts.content).toBeUndefined();
  });

  it("the row's livemode wins; the PaymentIntent's is the fallback", async () => {
    await alertPropertyDown(input({ row: row({ livemode: null }), livemode: false }));
    expect(postToDiscord.mock.calls[0][1].title).toMatch(/^\[TEST\]/);
  });

  it("Discord fails: reported once, the customer is still emailed", async () => {
    postToDiscord.mockResolvedValue({ kind: "failed", status: 500, body: `boom ${WEBHOOK}` });
    const result = await alertPropertyDown(input());
    expect(result).toEqual({ team: false, customer: "sent" });
    const messages = capturePaymentError.mock.calls.map((c) => (c[0] as Error).message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/^property-down alert: discord failed/);
    expect(messages[0]).not.toContain("AbCdEf_gh-ij"); // the webhook token never reaches Sentry
  });

  it("no webhook configured: reported, the customer is still emailed", async () => {
    delete process.env.DISCORD_BOOKING_ALERTS_WEBHOOK_URL;
    const result = await alertPropertyDown(input());
    expect(result).toEqual({ team: false, customer: "sent" });
    expect(postToDiscord).not.toHaveBeenCalled();
    expect((capturePaymentError.mock.calls[0][0] as Error).message).toContain("discord (no webhook)");
  });

  it("a repeated idempotency key means the other caller sent it: 'sent', no report", async () => {
    send.mockResolvedValue({ data: null, error: { name: "invalid_idempotent_request", message: "same key" } });
    const result = await alertPropertyDown(input());
    expect(result.customer).toBe("sent");
    expect(capturePaymentError).not.toHaveBeenCalled();
  });

  it("the email fails: 'failed', one report PER PAYMENT, and Discord says FAILED; never throws", async () => {
    send.mockRejectedValue(new Error("resend down"));
    const result = await alertPropertyDown(input());
    expect(result).toEqual({ team: true, customer: "failed" });
    expect((capturePaymentError.mock.calls[0][0] as Error).message).toMatch(/customer email failed for pi_down_1 — resend down/);
    expect(capturePaymentError.mock.calls[0][1].fingerprint).toEqual(["property-down-alert", "customer email", PI]);
    const description: string = postToDiscord.mock.calls[0][1].description;
    expect(description).toContain("the customer email FAILED");
    expect(description).not.toContain("and emailed");
  });

  it("Resend answers with an error object: 'failed', and Discord says so", async () => {
    send.mockResolvedValue({ data: null, error: { name: "validation_error", message: "Invalid to address" } });
    const result = await alertPropertyDown(input());
    expect(result.customer).toBe("failed");
    expect(postToDiscord.mock.calls[0][1].description).toContain("the customer email FAILED");
  });

  it("Resend does not answer in time: 'unconfirmed', and Discord says it may still arrive", async () => {
    vi.useFakeTimers();
    try {
      send.mockReturnValue(new Promise(() => {}));
      const pending = alertPropertyDown(input());
      await vi.advanceTimersByTimeAsync(4_000);
      const result = await pending;
      expect(result).toEqual({ team: true, customer: "unconfirmed" });
      expect(postToDiscord.mock.calls[0][1].description).toContain("did not confirm in time");
    } finally {
      vi.useRealTimers();
    }
  });

  it("no address anywhere: no email, and the Discord line says so", async () => {
    const result = await alertPropertyDown(input({ row: row({ customer: null }), fallbackEmail: null }));
    expect(result).toEqual({ team: true, customer: "no_email" });
    expect(send).not.toHaveBeenCalled();
    expect(postToDiscord.mock.calls[0][1].description).toContain("NOT emailed");
  });

  it("every Sentry report carries no request data (ownDataOnly)", async () => {
    send.mockRejectedValue(new Error("x"));
    postToDiscord.mockRejectedValue(new Error("y"));
    await alertPropertyDown(input());
    expect(capturePaymentError).toHaveBeenCalledTimes(2);
    for (const call of capturePaymentError.mock.calls) expect(call[1]).toMatchObject({ ownDataOnly: true, stripePaymentIntentId: PI });
  });
});

describe("schedulePropertyDownAlert", () => {
  it("inside a request: handed to after(), nothing sent yet; the callback sends both", async () => {
    await schedulePropertyDownAlert(input());
    expect(after).toHaveBeenCalledTimes(1);
    expect(postToDiscord).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    // What Vercel runs after the response: the real alert, not a stub.
    const callback = after.mock.calls[0][0] as () => Promise<unknown>;
    await expect(callback()).resolves.toEqual({ team: true, customer: "sent" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({ idempotencyKey: `property-down/customer/${PI}` });
    expect(postToDiscord).toHaveBeenCalledTimes(1);
  });

  it("outside a request (after throws): runs inline", async () => {
    after.mockImplementationOnce(() => {
      throw new Error("`after` was called outside a request scope");
    });
    await schedulePropertyDownAlert(input());
    expect(postToDiscord).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
