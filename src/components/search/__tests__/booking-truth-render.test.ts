import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/image", () => ({ default: (p: { src: string; alt: string }) => createElement("img", { src: p.src, alt: p.alt }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), useSearchParams: () => new URLSearchParams(), usePathname: () => "/search" }));
vi.mock("@/lib/analytics/gtag", () => ({ trackSelectItem: () => {} }));

import { LotCard } from "../lot-card";
import { MobileMapCard } from "../mobile-map-card";
import { NoLotsHere } from "../no-lots-here";
import type { UnifiedLot } from "@/types/lot";

const lot = (summary: string): UnifiedLot => ({
  id: "reslab-7",
  source: "reslab",
  sourceId: "7",
  name: "Plain Lot",
  slug: "plain-lot",
  address: "1 Airport Rd",
  city: "Queens",
  state: "NY",
  latitude: 40.6,
  longitude: -73.7,
  shuttleInfo: { summary, details: "" },
  amenities: [{ id: 1, name: "free_shuttle", displayName: "Free Shuttle" }],
  photos: [],
  availability: "available",
});

describe("a card for a lot with no shuttle", () => {
  const list = (s: string) => renderToStaticMarkup(createElement(LotCard, { lot: lot(s), isHovered: false, onHover: () => {}, onSelect: () => {} }));
  const map = (s: string) => renderToStaticMarkup(createElement(MobileMapCard, { lot: lot(s), onSelect: () => {} }));

  it.each([["list card", list], ["map card", map]] as const)("%s: says 'No shuttle', never 'Free Shuttle'", (_name, render) => {
    const html = render("No shuttle, guests must arrange their own airport transportation");
    expect(html).toContain("No shuttle");
    expect(html).not.toContain("Free Shuttle");
    // Unreadable: no claim of ours, so the lot's own amenity stays.
    expect(render("Shuttle to the terminal (about 10 min)")).toContain("Free Shuttle");
  });
});

describe("NoLotsHere", () => {
  it("names the airport and carries the same dates to each nearby airport", () => {
    const html = renderToStaticMarkup(createElement(NoLotsHere, { airportCode: "JFK", checkin: "2027-01-10", checkout: "2027-01-14" }));
    expect(html).toContain("No lots at JFK can be booked online for these dates.");
    const links = [...html.matchAll(/href="(\/search\?[^"]+)"/g)].map((m) => new URLSearchParams(m[1].replace(/&amp;/g, "&").split("?")[1]));
    expect(links.length).toBeGreaterThan(0);
    for (const p of links) {
      expect(p.get("airport")).toMatch(/^[A-Z]{3}$/);
      expect(p.get("airport")).not.toBe("JFK");
      expect(p.get("checkin")).toBe("2027-01-10");
      expect(p.get("checkout")).toBe("2027-01-14");
    }
  });
});
