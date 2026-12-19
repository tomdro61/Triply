import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BlogPriceCard } from "../BlogPriceCard";
import { BlogPriceBar, BlogPriceBarBody, barVisible } from "../BlogPriceBar";
import type { BlogPriceSnapshot } from "@/lib/blog/price-snapshot";

const snap: BlogPriceSnapshot = {
  airportCode: "JFK",
  airportSlug: "new-york-jfk",
  fromPrice: 12.5,
  fromUsdLabel: false,
  totalLots: 9,
  fetchedAt: 1,
  lots: [
    { name: "Lot A", slug: "lot-a", price: 12.5, usdLabel: false, shuttle: true, distance: 1.24 },
    { name: "Lot B", slug: "lot-b", price: 15, usdLabel: false, shuttle: false, distance: null },
  ],
};

const card = (snapshot: BlogPriceSnapshot) => renderToStaticMarkup(createElement(BlogPriceCard, { snapshot, slot: "mid-article" }));

describe("BlogPriceCard", () => {
  const html = card(snap);

  it("links each lot to its lot page and the rest to the airport search", () => {
    expect(html).toContain('href="/new-york-jfk/airport-parking/lot-a"');
    expect(html).toContain('href="/new-york-jfk/airport-parking/lot-b"');
    expect(html).toContain('href="/search?airport=JFK"');
    expect(html).toContain("Compare all 9 JFK lots");
  });

  it("shows the from price and each lot's daily rate", () => {
    expect(html).toContain("JFK parking from $12.50/day");
    expect(html).toContain("$15.00");
    expect(html).toContain("1.2 mi");
  });

  it("describes the prices the way the airport page does (no \"starting tomorrow\")", () => {
    expect(html).toContain("a sample 7-day trip");
    expect(html).not.toMatch(/tomorrow/i);
  });

  it("never claims a lot has no shuttle, and never claims fees are included", () => {
    expect(html.match(/Shuttle/g)?.length).toBe(1);
    expect(html).not.toMatch(/no shuttle/i);
    expect(html).not.toMatch(/fees included/i);
  });

  it("drops 'all N' when every lot is already listed", () => {
    expect(card({ ...snap, totalLots: 2 })).toContain("Compare JFK lots for your dates");
  });

  it("never says 'Compare all 1' or 'lots' for an airport with one lot", () => {
    const out = card({ ...snap, totalLots: 1, lots: [snap.lots[0]] });
    expect(out).toContain("Check JFK parking for your dates");
    expect(out).not.toMatch(/Compare/);
  });

  it("labels US$ on every converted (Canadian) amount: the heading and each lot row", () => {
    const out = card({
      ...snap,
      airportCode: "YYZ",
      airportSlug: "toronto-yyz",
      fromPrice: 18,
      fromUsdLabel: true,
      lots: [
        { name: "C", slug: "c", price: 18, usdLabel: true, shuttle: false, distance: null },
        { name: "D", slug: "d", price: 25, usdLabel: true, shuttle: false, distance: null },
      ],
    });
    expect(out).toContain("from US$18.00/day");
    expect(out).toContain("US$25.00");
    // No bare "$12.34" anywhere: every amount carries the label.
    expect(out.replace(/US\$\d/g, "")).not.toMatch(/\$\d/);
  });
});

describe("BlogPriceBar", () => {
  it("renders nothing on the server (it only appears after the reader scrolls past the top search box)", () => {
    // Show / hide / close need a browser (IntersectionObserver); this repo's vitest runs in node.
    expect(renderToStaticMarkup(createElement(BlogPriceBar, { airportCode: "JFK", fromPrice: 12.5, fromUsdLabel: false }))).toBe("");
  });

  it("shows only past the prompt, not closed, and with the cookie banner gone", () => {
    const base = { pastPrompt: true, closedNow: false, dismissed: false, bannerOpen: false };
    expect(barVisible(base)).toBe(true);
    expect(barVisible({ ...base, pastPrompt: false })).toBe(false);
    expect(barVisible({ ...base, closedNow: true })).toBe(false);
    expect(barVisible({ ...base, dismissed: true })).toBe(false);
    expect(barVisible({ ...base, bannerOpen: true })).toBe(false);
  });

  const body = (fromUsdLabel: boolean, chatBubble: boolean) =>
    renderToStaticMarkup(
      createElement(BlogPriceBarBody, { airportCode: fromUsdLabel ? "YYZ" : "JFK", fromPrice: 18, fromUsdLabel, chatBubble, onClose: () => {} })
    );

  it("shows the from price with its US$ label, and links to the airport search", () => {
    expect(body(true, false)).toContain("US$18.00");
    expect(body(true, false)).toContain('href="/search?airport=YYZ"');
    expect(body(false, false)).toContain("from <span class=\"font-bold text-coral\">$18.00</span>/day");
    expect(body(true, false).replace(/US\$\d/g, "")).not.toMatch(/\$\d/);
  });

  it("leaves room for the chat bubble only while the chat is on", () => {
    expect(body(false, true)).toContain("pr-20");
    expect(body(false, false)).not.toContain("pr-20");
  });
});
