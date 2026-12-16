import { describe, expect, it } from "vitest";
import redirects from "../blog-redirects.json";

// Flattened old-slug -> new-slug map read by the blog post page (308s), the sitemap and the blog engine's duplicate
// guard (plan v3.2 W1.1, W2): no chains, no loops, slug -> slug only.
const map = redirects as Record<string, string>;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

describe("blog-redirects.json", () => {
  it("is a flat object of slug -> slug", () => {
    expect(Array.isArray(map)).toBe(false);
    for (const [from, to] of Object.entries(map)) {
      expect(from, `key ${from}`).toMatch(SLUG);
      expect(to, `value for ${from}`).toMatch(SLUG);
    }
  });
  it("has no chains: no key is also a destination", () => {
    const destinations = new Set(Object.values(map));
    for (const from of Object.keys(map)) expect(destinations.has(from), `${from} is both a source and a destination`).toBe(false);
  });
  it("has no loops", () => {
    for (const [from, to] of Object.entries(map)) expect(to, `${from} -> ${to}`).not.toBe(from);
  });
  it("keeps every redirect that was live before the Dec 2026 merge", () => {
    // Each of these already answers a 308 in production (Nov 2026 rescues, unsellable-lot posts).
    // Dropping one would bring a retired page back (e.g. Park & Zoom, MasterPark: lots we cannot sell).
    for (const from of LIVE_BEFORE_DEC_2026) expect(Object.hasOwn(map, from), from).toBe(true);
  });
});

/** The 91 keys of blog-redirects.json on main before PR #237. */
const LIVE_BEFORE_DEC_2026 = [
  "atl-west-deck-parking",
  "aus-airport-hotel-parking",
  "aus-airport-parking-deals",
  "aus-airport-parking-rates",
  "aus-airport-valet-parking",
  "aus-blue-garage-parking",
  "aus-economy-parking",
  "aus-red-garage-parking",
  "austin-airport-park-n-zoom",
  "austin-airport-parking-zoom",
  "austin-airport-the-parking-spot-east",
  "bna-economy-lot-parking",
  "bna-parking-deals",
  "bna-parking-rates",
  "bna-parking-reservations",
  "bna-terminal-garage-parking",
  "bna-valet-parking",
  "cheap-airport-parking-orlando",
  "cheap-mco-airport-parking",
  "cheap-parking-fll",
  "cheapest-parking-at-mco",
  "closest-parking-to-phl-terminals",
  "clt-airport-parking-long-term",
  "clt-airport-parking-reservations",
  "clt-valet-parking",
  "dca-off-site-parking",
  "dca-parking-shuttle-guide",
  "den-airport-parking-deals",
  "den-airport-parking-garages",
  "den-airport-parking-off-site",
  "den-airport-parking-rates",
  "den-airport-parking-reservations",
  "den-long-term-parking",
  "den-off-site-parking",
  "dfw-airport-express-parking",
  "dulles-airport-arrivals-parking",
  "fll-airport-parking-cypress-garage",
  "fll-airport-parking-deals",
  "fll-long-term-airport-parking",
  "fll-valet-parking",
  "fort-lauderdale-airport-fees-per-day",
  "fort-lauderdale-airport-long-term-parking",
  "how-to-book-atl-parking",
  "how-to-book-aus-airport-parking",
  "how-to-book-phl-airport-parking",
  "iah-airport-parking-fine",
  "jfk-airport-parking-coupons",
  "las-airport-hotels-with-parking",
  "las-airport-parking-deals",
  "las-long-term-parking",
  "las-off-site-parking",
  "las-park-and-fly-hotels",
  "las-parking-reservations",
  "las-short-term-parking",
  "las-terminal-parking-guide",
  "las-vegas-airport-fee-per-day",
  "las-vegas-airport-rates-cost-guide",
  "las-vegas-airport-rates-terminal-3",
  "long-term-parking-lguardia-terminal-c",
  "long-term-parking-orlando-airport",
  "mco-airport-parking-off-site-lots",
  "mco-airport-valet-parking",
  "mco-economy-parking",
  "mco-long-term-parking",
  "mco-long-term-parking-tips",
  "mco-off-site-airport-parking",
  "mco-off-site-parking-lots-near-orlando-airport",
  "mco-terminal-b-airlines",
  "mia-cheap-airport-parking",
  "mia-parking-shuttles",
  "minneapolis-st-paul-airport-terminal-1",
  "off-site-parking-aus",
  "off-site-parking-bna",
  "off-site-parking-near-phl",
  "ord-main-garage-parking",
  "ord-park-sleep-fly",
  "ord-parking-deals-promo-codes",
  "orlando-airport-long-term-parking",
  "orlando-airport-parking-coupons",
  "phl-airport-parking-rates",
  "sea-airport-long-term-parking",
  "seatac-airport-parking-masterpark",
  "seattle-airport-park-n-jet",
  "seattle-airport-parking-doug-fox",
  "seattle-airport-parking-park-n-jet",
  "sfo-airport-long-term-parking",
  "tampa-airport-disabled-veteran",
  "tampa-airport-offsite-parking",
  "tampa-airport-parking-a1",
  "tpa-hotel-parking",
  "tpa-parking-reservations",
];
