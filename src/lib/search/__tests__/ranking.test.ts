import { describe, it, expect, afterEach, vi } from "vitest";
import type { UnifiedLot } from "@/types/lot";
import { unmetMinimumStay } from "@/lib/lots/min-stay";
import {
  bookableFirst,
  compareByTotal,
  compareByTotalDesc,
  lotTotal,
  lowestTotalLot,
  pickMostBookedLot,
  rankRecommended,
  sortOnScreen,
} from "../ranking";
import { sortLots } from "@/lib/reslab/search";
import { flagSwitch } from "@/lib/direct/__tests__/flag-switch";

// Booking closed unless a test opens it (go-live behaviour is pinned explicitly).
afterEach(() => {
  flagSwitch.open = false;
});


vi.mock("@/lib/direct/flag", async (importOriginal) =>
  (await import("@/lib/direct/__tests__/flag-switch")).mockFlag(importOriginal)
);

// Prices mirror the live JFK search for a 7-day stay (2026-10-08).
function lot(id: number, grandTotal: number | undefined, distance: number, extra: Partial<UnifiedLot> = {}): UnifiedLot {
  return {
    id: `reslab-${id}`,
    source: "reslab",
    sourceId: String(id),
    reslabLocationId: id,
    name: `Lot ${id}`,
    slug: `lot-${id}`,
    address: "",
    city: "",
    state: "",
    latitude: 0,
    longitude: 0,
    amenities: [],
    photos: [],
    distanceFromAirport: distance,
    availability: "available",
    pricing:
      grandTotal === undefined
        ? undefined
        : { minPrice: grandTotal / 7, currency: "$", parkingTypes: [], grandTotal, subtotal: grandTotal * 0.87, feesTotal: 0 },
    ...extra,
  };
}

const a1 = lot(561, 161.12, 1.7);
const safePark = lot(428, 245.19, 1.8);
const purchase = lot(199, 153.46, 1.9);
const arb = lot(237, 119.69, 2.5);
const parkAc = lot(275, 88.43, 2.5);
const JFK = [a1, safePark, purchase, arb, parkAc];

describe("lotTotal / compareByTotal", () => {
  it("compares the card's total (grand total + service fee), cheapest first, unpriced last", () => {
    const unpriced = lot(1, undefined, 0.1);
    const sorted = [unpriced, a1, parkAc, arb].sort(compareByTotal).map((l) => l.reslabLocationId);
    expect(sorted).toEqual([275, 237, 561, 1]);
    expect(lotTotal(parkAc)).toBeGreaterThan(88.43); // includes the service fee
    expect(lotTotal(unpriced)).toBe(Number.POSITIVE_INFINITY);
  });

  it("ties break on distance, then id — deterministic", () => {
    const x = lot(10, 100, 2);
    const y = lot(11, 100, 1);
    const z = lot(12, 100, 1);
    expect([x, z, y].sort(compareByTotal).map((l) => l.id)).toEqual(["reslab-11", "reslab-12", "reslab-10"]);
  });

  it("descending keeps unpriced lots last", () => {
    const unpriced = lot(1, undefined, 0.1);
    expect([unpriced, parkAc, a1].sort(compareByTotalDesc).map((l) => l.reslabLocationId)).toEqual([561, 275, 1]);
  });
});

describe("pickMostBookedLot", () => {
  const ids = JFK.map((l) => l.reslabLocationId!);

  it("pins the clear leader", () => {
    expect(pickMostBookedLot(JFK, ids, new Map([[275, 11], [561, 3]]))?.id).toBe("reslab-275");
  });

  it("no pin below the threshold", () => {
    expect(pickMostBookedLot(JFK, ids, new Map([[275, 2]]))).toBeNull();
  });

  it("no pin on a tie at the top", () => {
    expect(pickMostBookedLot(JFK, ids, new Map([[275, 5], [561, 5], [199, 1]]))).toBeNull();
  });

  it("no pin when the leader is not among the returned lots (sold out) — the runner-up does not inherit it", () => {
    const returned = JFK.filter((l) => l !== parkAc);
    const considered = [...ids]; // still includes 275
    expect(pickMostBookedLot(returned, considered, new Map([[275, 11], [561, 4]]))).toBeNull();
  });

  it("no pin when the leader's total is more than 1.25x the median shown", () => {
    // Safe Park $245 vs a median of ~$153.
    expect(pickMostBookedLot(JFK, ids, new Map([[428, 9]]))).toBeNull();
  });

  it("counts for lots outside this airport are ignored", () => {
    expect(pickMostBookedLot(JFK, ids, new Map([[388, 50], [275, 4]]))?.id).toBe("reslab-275");
  });

  it("never pins a direct lot", () => {
    const direct = { ...lot(900, 90, 1), id: "direct-1", source: "direct" as const };
    expect(pickMostBookedLot([...JFK, direct], [...ids, 900], new Map([[900, 20]]))).toBeNull();
  });
});

describe("rankRecommended / sortLots('popularity')", () => {
  it("JFK today: PARK AC first, then cheapest-first", () => {
    const pinned = pickMostBookedLot(JFK, JFK.map((l) => l.reslabLocationId!), new Map([[275, 11]]));
    expect(sortLots(JFK, "popularity", { recommended: true, pinnedId: pinned?.id ?? null }).map((l) => l.reslabLocationId)).toEqual([
      275, 237, 199, 561, 428,
    ]);
  });

  it("EWR shape: a pinned mid-priced leader stays first, the rest cheapest-first", () => {
    const hilton = lot(320, 117.66, 1);
    const redCarpet = lot(184, 38.32, 3.8);
    const motel6 = lot(62, 91.49, 1.3);
    const ewr = [hilton, motel6, redCarpet];
    expect(rankRecommended(ewr, hilton.id).map((l) => l.reslabLocationId)).toEqual([320, 184, 62]);
  });

  it("no pin → pure cheapest-first", () => {
    expect(rankRecommended(JFK, null)[0].reslabLocationId).toBe(275);
  });

  it("a pinnedId that is not among the lots pins nothing and adds nothing", () => {
    const out = rankRecommended(JFK, "reslab-999");
    expect(out).toHaveLength(JFK.length);
    expect(out[0].reslabLocationId).toBe(275);
  });

  it("ranking switched off → the old distance order", () => {
    expect(sortLots(JFK, "popularity", { recommended: false }).map((l) => l.reslabLocationId)).toEqual([
      561, 428, 199, 237, 275,
    ]);
  });

  it("price_asc uses the same key as the badge", () => {
    expect(sortLots(JFK, "price_asc", { recommended: false })[0].id).toBe(
      lowestTotalLot(JFK, { resultComplete: true })?.id
    );
  });

  it("price sorts put unpriced lots last both ways", () => {
    const unpriced = lot(1, undefined, 0.1);
    const asc = sortLots([unpriced, ...JFK], "price_asc", { recommended: false });
    const desc = sortLots([unpriced, ...JFK], "price_desc", { recommended: false });
    expect(asc.map((l) => l.reslabLocationId)).toEqual([275, 237, 199, 561, 428, 1]);
    expect(desc.map((l) => l.reslabLocationId)).toEqual([428, 561, 199, 237, 275, 1]);
  });
});

describe("lowestTotalLot", () => {
  it("picks the lowest total", () => {
    expect(lowestTotalLot(JFK, { resultComplete: true })?.reslabLocationId).toBe(275);
  });

  it("null when the result is not complete", () => {
    expect(lowestTotalLot(JFK, { resultComplete: false })).toBeNull();
  });

  it("null when nothing is priced", () => {
    expect(lowestTotalLot([lot(1, undefined, 1)], { resultComplete: true })).toBeNull();
  });

  it("never a direct lot that can't be booked yet", () => {
    const direct = { ...lot(900, 10, 1), id: "direct-1", source: "direct" as const };
    expect(lowestTotalLot([...JFK, direct], { resultComplete: true })?.reslabLocationId).toBe(275);
  });

  it("go-live: a bookable direct lot can be the lowest total", () => {
    flagSwitch.open = true;
    const direct = { ...lot(900, 10, 1), id: "direct-1", source: "direct" as const };
    expect(lowestTotalLot([...JFK, direct], { resultComplete: true })?.id).toBe("direct-1");
  });
});

// Audit 2026-11-06 item 1: live JFK Nov 20–24 listed Bolt Parking (minimum 6
// days) on a 5-day search, priced, with a dead Reserve button.
describe("minimum stay", () => {
  function withStay(base: UnifiedLot, days: number, min?: number): UnifiedLot {
    return { ...base, minimumBookingDays: min, pricing: base.pricing && { ...base.pricing, numberOfDays: days } };
  }
  const bolt = withStay(lot(900, 50, 2.3), 5, 6); // cheapest, but needs 6 days
  const okA = withStay(lot(901, 80, 1.0), 5, 2);
  const okB = withStay(lot(902, 120, 0.5), 5);

  it("unmetMinimumStay: flags only a stay shorter than the minimum", () => {
    expect(unmetMinimumStay(bolt)).toBe(6);
    expect(unmetMinimumStay(okA)).toBeNull();
    expect(unmetMinimumStay(okB)).toBeNull();
    expect(unmetMinimumStay(withStay(lot(903, 50, 1), 6, 6))).toBeNull(); // exactly the minimum
    expect(unmetMinimumStay({ minimumBookingDays: 6, pricing: undefined })).toBeNull(); // unpriced: never guessed
  });

  it("bookableFirst keeps each group's order", () => {
    expect(bookableFirst([bolt, okB, okA]).map((l) => l.id)).toEqual(["reslab-902", "reslab-901", "reslab-900"]);
  });

  it("every sort puts the unbookable lot last, even when it would naturally come first", () => {
    // Cheapest (wins price_asc) and best rated (wins rating):
    const cheap = { ...bolt, rating: 5 };
    for (const sort of ["price_asc", "rating"] as const) {
      const out = sortLots([cheap, okA, okB], sort, { recommended: false });
      expect(out[out.length - 1].id).toBe("reslab-900");
    }
    // Closest and dearest (wins distance, price_desc, and the distance fallback
    // of "popularity" with ranking off):
    const near = withStay(lot(904, 500, 0.1), 5, 6);
    for (const sort of ["price_desc", "distance", "popularity"] as const) {
      const out = sortLots([near, okA, okB], sort, { recommended: false });
      expect(out[out.length - 1].id).toBe("reslab-904");
    }
    expect(rankRecommended([bolt, okA, okB], null).map((l) => l.id)).toEqual(["reslab-901", "reslab-902", "reslab-900"]);
  });

  it("the search page's own re-sort does the same, and keeps the server's order for Recommended", () => {
    const cheap = { ...bolt, rating: 5 };
    const near = withStay(lot(904, 500, 0.1), 5, 6);
    for (const [short, sort] of [
      [cheap, "price_asc"],
      [cheap, "rating"],
      [near, "price_desc"],
      [near, "distance"],
      [near, "popularity"],
    ] as const) {
      const out = sortOnScreen([short, okB, okA], sort);
      expect(out[out.length - 1].id).toBe(short.id);
    }
    // The whole order, so dropping any one sort fails.
    const x = { ...withStay(lot(911, 90, 3), 1, 6), rating: 3 };
    const y = { ...withStay(lot(912, 50, 2), 1, 6), rating: 5 };
    const z = { ...withStay(lot(913, 70, 1), 1, 6), rating: 4 };
    const order = (sort: Parameters<typeof sortOnScreen>[1]) => sortOnScreen([x, y, z], sort).map((l) => l.id);
    expect(order("price_asc")).toEqual([y.id, z.id, x.id]);
    expect(order("price_desc")).toEqual([x.id, z.id, y.id]);
    expect(order("rating")).toEqual([y.id, z.id, x.id]);
    expect(order("distance")).toEqual([z.id, y.id, x.id]);
    expect(sortOnScreen([okB, okA], "popularity").map((l) => l.id)).toEqual([okB.id, okA.id]);
    expect(sortOnScreen([okB, okA], "price_asc").map((l) => l.id)).toEqual([okA.id, okB.id]);
  });

  it("never gets 'Lowest total'", () => {
    expect(lowestTotalLot([bolt, okA, okB], { resultComplete: true })?.id).toBe("reslab-901");
    expect(lowestTotalLot([bolt], { resultComplete: true })).toBeNull();
  });

  it("is never pinned as 'Most booked'", () => {
    const counts = new Map([[900, 20], [901, 2]]);
    expect(pickMostBookedLot([bolt, okA, okB], [900, 901, 902], counts)).toBeNull();
  });
});
