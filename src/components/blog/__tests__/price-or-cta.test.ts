import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PriceOrCta } from "../PriceOrCta";
import type { BlogPriceSnapshot } from "@/lib/blog/price-snapshot";

const snap: BlogPriceSnapshot = {
  airportCode: "JFK",
  airportSlug: "new-york-jfk",
  fromPrice: 12.5,
  fromUsdLabel: false,
  totalLots: 9,
  fetchedAt: 1,
  lots: [{ name: "Lot A", slug: "lot-a", price: 12.5, usdLabel: false, shuttle: false, distance: null }],
};

const render = (prices: BlogPriceSnapshot | null, placement: "mid-article" | "end-of-article") =>
  renderToStaticMarkup(createElement(PriceOrCta, { prices, airportCode: "JFK", placement }));

describe("PriceOrCta (the post's CTA slots)", () => {
  it.each(["mid-article", "end-of-article"] as const)("%s: live prices show the price card, not the old block", (placement) => {
    const html = render(snap, placement);
    expect(html).toContain("JFK parking from $12.50/day");
    expect(html).not.toContain("Ready to Book");
  });

  it.each(["mid-article", "end-of-article"] as const)("%s: no prices keeps today's block", (placement) => {
    const html = render(null, placement);
    expect(html).toContain("Ready to Book");
    expect(html).not.toContain("parking from $");
  });
});
