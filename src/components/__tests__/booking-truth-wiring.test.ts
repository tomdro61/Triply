import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The rules behind these lines are tested where they live; the High in #175's review was in
 * the wiring (checkout passed a zone it never had). These components need Stripe, a router and
 * a clock to render, so this checks what they pass, in the source.
 */
const source = (path: string) => readFileSync(join(process.cwd(), "src", path), "utf8").replace(/\s+/g, " ");

describe("each page passes the lot's own facts to the rule it shows", () => {
  it.each([
    ["checkout: the lot's zone", "components/checkout/checkout-form.tsx", "checkoutCancelTerms({ checkIn, checkInTime, timeZone: lot.timeZone, parkGuardOffered: !protectionHidden,"],
    ["checkout, details step", "components/checkout/checkout-form.tsx", "canCancelOnline={canCancelOnline} parkGuardOffered={!protectionHidden}"],
    ["checkout, summary: the line shown without the badge", "components/checkout/order-summary.tsx", "{!showFreeCancellation && ( <div className=\"px-4 pb-4\"> <p className=\"text-xs text-gray-600\">{shortNoticeCancelText}</p>"],
    ["lot page: the lot's zone, no clock on the server", "components/lot/booking-widget.tsx", "freeCancelWindow( checkIn, selectedCheckInTime, lot.timeZone, clock === null ? null : new Date(clock) )"],
    ["slider: the lot's zone, no clock on the server", "components/search/product-detail-slider.tsx", "lot.timeZone, clock === null ? null : new Date(clock) )"],
    ["lot page: the shuttle warning", "components/lot/booking-widget.tsx", "{shuttleWarning}"],
    ["slider: the shuttle warning", "components/search/product-detail-slider.tsx", "{shuttleWarning}"],
    ["slider: the airport the lot was found for", "components/search/product-detail-slider.tsx", "getAirportByCode(lot.airportCode ?? airportCode)"],
    ["slider: the cancellation line", "components/search/product-detail-slider.tsx", "{freeCancelText(cancelWindow)}"],
    ["slider: no 'Free Shuttle' beside 'No shuttle'", "components/search/product-detail-slider.tsx", "{amenities.map((amenity) => ("],
    ["lot page: no 'Free Shuttle' beside 'No shuttle'", "app/(main)/[slug]/airport-parking/[lot]/page.tsx", "amenitiesUnlessNoShuttle(lot.amenities, lot.shuttleInfo?.summary)"],
    ["search page: which empty message", "app/(main)/search/page.tsx", "emptyStateKind({ incomplete: incompleteResults, airport: pricedAirport })"],
    ["search page: the nearby links keep the dates", "app/(main)/search/page.tsx", "checkin={pricedStay?.checkIn ?? \"\"} checkout={pricedStay?.checkOut ?? \"\"}"],
    ["slider: why Reserve is off", "components/search/product-detail-slider.tsx", "{!timesMissing && reserveDisabledReason && ("],
    ["search page: unread inventory", "app/(main)/search/page.tsx", "setIncompleteResults(isIncompleteAnswer(data))"],
    ["search page: 'closed for today' only from a full answer", "app/(main)/search/page.tsx", "data.closedForToday === true && !isIncompleteAnswer(data)"],
    ["search page: the shared sort", "app/(main)/search/page.tsx", "sortOnScreen(lots, sortBy)"],
    ["search page: an empty answer is never hidden behind the phone map", "app/(main)/search/page.tsx", "className={phoneMap ? \"hidden lg:block\" : \"\"}"],
    ["search page: the phone map needs lots", "app/(main)/search/page.tsx", "const phoneMap = mobileView === \"map\" && sortedLots.length > 0;"],
  ])("%s", (_what, path, expected) => {
    expect(source(path)).toContain(expected);
  });
});
