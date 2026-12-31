import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CheckoutTripStrip } from "../checkout-trip-strip";
import { CustomerDetailsStep } from "../customer-details-step";
import { totalRowLabel, tripStripPrice, type TripStripPrice } from "@/lib/checkout/total-label";

/**
 * What a shopper sees on the details step before typing. Tested here: the trip
 * strip's price (the order summary's total, label and split), and the details
 * step's order (trust chips before the inputs, email first, phone's reason
 * before its field). Not tested: that checkout-form renders the strip above
 * the step (a JSX position, checked by hand on the preview); its wiring
 * (isPricedLoad, the lot's label) is asserted in converted-price-markup.test.ts.
 */

// total, dueNow and dueAtLocation all differ, so a strip that showed the wrong one fails.
const split = { total: 101.35, dueNow: 81.35, dueAtLocation: 20 };
const plain = { total: 123.4, dueNow: 123.4, dueAtLocation: 0 };

describe("tripStripPrice", () => {
  it("shows the summary's total and label on a normal lot", () => {
    expect(tripStripPrice({ priced: true, priceBreakdown: plain, vehicleEstimate: null, usdLabel: false })).toEqual({
      totalLabel: "Total",
      totalText: "$123.40",
      atLotNote: null,
    });
  });

  it("shows no total without a priced load (no load, or the display-only fallback)", () => {
    const p = tripStripPrice({ priced: false, priceBreakdown: split, vehicleEstimate: null, usdLabel: false });
    expect(p.totalText).toBeNull();
    expect(p.atLotNote).toBeNull();
  });

  it("labels every amount of a converted lot in US$", () => {
    expect(tripStripPrice({ priced: true, priceBreakdown: split, vehicleEstimate: null, usdLabel: true })).toEqual({
      totalLabel: "Total (USD)",
      totalText: "US$101.35",
      atLotNote: "US$81.35 due now, US$20.00 at the lot",
    });
  });

  it("never calls the card charge 'Total' when a vehicle surcharge is due at the lot, and says how much", () => {
    expect(
      tripStripPrice({ priced: true, priceBreakdown: { total: 88, dueNow: 88, dueAtLocation: 0 }, vehicleEstimate: { atLotCents: 2150 }, usdLabel: false })
    ).toEqual({ totalLabel: "Charged today", totalText: "$88.00", atLotNote: "+ $21.50 due at the lot (est.)" });
  });

  it("a standard car on a direct lot (a $0 estimate) owes nothing at the lot", () => {
    expect(
      tripStripPrice({ priced: true, priceBreakdown: plain, vehicleEstimate: { atLotCents: 0 }, usdLabel: false })
    ).toEqual({ totalLabel: "Total", totalText: "$123.40", atLotNote: null });
  });

  it("shows the whole trip as the total and splits due now / at the lot when the lot collects part of the price", () => {
    expect(tripStripPrice({ priced: true, priceBreakdown: split, vehicleEstimate: null, usdLabel: false })).toEqual({
      totalLabel: "Total",
      totalText: "$101.35",
      atLotNote: "$81.35 due now, $20.00 at the lot",
    });
  });

  it("uses the one label rule the order summary uses", () => {
    expect(totalRowLabel({ atLotCents: 1 }, true)).toBe("Charged today");
    expect(totalRowLabel({ atLotCents: 0 }, true)).toBe("Total (USD)");
    expect(totalRowLabel(null, false)).toBe("Total");
  });
});

const strip = (price: TripStripPrice) =>
  renderToStaticMarkup(
    createElement(CheckoutTripStrip, {
      lotName: "Lot A",
      checkIn: "2026-11-26",
      checkOut: "2026-11-30",
      price,
      summaryId: "order-summary",
    })
  );

describe("CheckoutTripStrip", () => {
  it("shows the lot, the literal booking days and the total", () => {
    const html = strip({ totalLabel: "Total", totalText: "$123.40", atLotNote: null });
    expect(html).toContain("Lot A");
    expect(html).toContain("Thu, Nov 26");
    expect(html).toContain("Mon, Nov 30");
    expect(html).toContain("$123.40");
    expect(html).toContain('href="#order-summary"');
  });

  it("prints the label and the text it is given, not its own", () => {
    const html = strip(tripStripPrice({ priced: true, priceBreakdown: { total: 88, dueNow: 88, dueAtLocation: 0 }, vehicleEstimate: { atLotCents: 2150 }, usdLabel: false }));
    expect(html).toContain(">Charged today <span");
    expect(html).not.toMatch(/>Total\s/);
    expect(html).toContain("+ $21.50 due at the lot (est.)");
    const usd = strip(tripStripPrice({ priced: true, priceBreakdown: split, vehicleEstimate: null, usdLabel: true }));
    expect(usd).toContain("Total (USD)");
    expect(usd).toContain("US$101.35");
  });

  it("is hidden on desktop, where the summary sits beside the form", () => {
    expect(strip({ totalLabel: "Total", totalText: "$1.00", atLotNote: null })).toMatch(/class="[^"]*\blg:hidden\b/);
  });

  it("shows no price at all without a total", () => {
    const html = strip({ totalLabel: "Total", totalText: null, atLotNote: null });
    expect(html).not.toContain("$");
    expect(html).not.toContain("Total");
  });
});

describe("CustomerDetailsStep first screen", () => {
  const CLOSED = "Not cancellable online (check-in is under 24 hours away)";
  const render = (showFreeCancellation: boolean, shortNoticeCancelText = CLOSED, parkGuardOffered = true) =>
    renderToStaticMarkup(
      createElement(CustomerDetailsStep, {
        data: { firstName: "", lastName: "", email: "", phone: "" },
        onChange: () => {},
        onNext: () => {},
        errors: {},
        showFreeCancellation,
        shortNoticeCancelText,
        canCancelOnline: showFreeCancellation || shortNoticeCancelText !== CLOSED,
        parkGuardOffered,
      })
    );

  it("puts the trust chips before the first input, and the cancellation detail after the button", () => {
    const html = render(true);
    const firstInput = html.indexOf("<input");
    expect(html.indexOf("No account needed")).toBeGreaterThan(-1);
    expect(html.indexOf("No account needed")).toBeLessThan(firstInput);
    expect(html.indexOf("Free cancellation up to 24h before check-in")).toBeGreaterThan(-1);
    expect(html.indexOf("Free cancellation up to 24h before check-in")).toBeLessThan(firstInput);
    expect(html.indexOf("partly non-refundable")).toBeGreaterThan(html.indexOf("Continue to Vehicle Info"));
  });

  it("asks email first, then names, then phone", () => {
    const order = Array.from(render(false).matchAll(/data-funnel-field="([^"]+)"/g), (m) => m[1]);
    expect(order).toEqual(["email", "firstName", "lastName", "phone"]);
  });

  it("says why it asks for the phone before the field, and links it", () => {
    const html = render(false);
    const why = html.indexOf('id="phone-why"');
    expect(why).toBeGreaterThan(-1);
    expect(why).toBeLessThan(html.indexOf('type="tel"'));
    expect(html).toContain('aria-describedby="phone-why"');
  });

  it("drops every free-cancellation line when the booking can't use it", () => {
    expect(render(false)).not.toMatch(/Free cancellation/i);
  });

  it("says what applies instead, under the button, when the badge is hidden (#175)", () => {
    const closed = render(false);
    expect(closed.indexOf(CLOSED)).toBeGreaterThan(closed.indexOf("Continue to Vehicle Info"));
    const dated = "Free cancellation until Thu, Dec 31, 6:30 PM (lot time). Park Guard protection plans are partly non-refundable.";
    const open = render(false, dated);
    expect(open.indexOf(dated)).toBeGreaterThan(open.indexOf("Continue to Vehicle Info"));
    // Still cancellable: how to do it, and the policy. Closed: neither.
    expect(open).toContain("Cancel online from your Triply account");
    expect(open).toContain('href="/terms#cancellation"');
    expect(closed).not.toContain("Cancel online from");
  });

  it("the badge's Park Guard caveat shows only where Park Guard is sold", () => {
    expect(render(true)).toContain("Park Guard protection plans");
    expect(render(true, CLOSED, false)).not.toContain("Park Guard");
  });

  it("shows the short-notice line only when the badge is hidden", () => {
    expect(render(true)).not.toContain(CLOSED);
  });
});
