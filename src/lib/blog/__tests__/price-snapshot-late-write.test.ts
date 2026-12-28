import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The worst case for the blog's price cache: a load that finishes after the
 * reader's response is NOT written to the shared cache. (In Next 16 it
 * normally is: after() callbacks run inside withExecuteRevalidates. This pins
 * that the code does not depend on it.) A slow airport must still be searched
 * once per window per instance, not once per reader, and warned about once.
 */

const dataMock = vi.hoisted(() => ({
  fetchAirportPageData: vi.fn(),
  isSelfReportingAirportPageError: vi.fn(() => false),
}));
vi.mock("@/lib/airport-page/data", () => dataMock);
vi.mock("next/server", () => ({ after: vi.fn() }));
const sentryMock = vi.hoisted(() => ({ captureAPIError: vi.fn() }));
vi.mock("@/lib/sentry", () => sentryMock);

const cache = vi.hoisted(() => ({ store: new Map<string, unknown>(), renderOpen: true }));
vi.mock("next/cache", () => ({
  unstable_cache:
    (fn: () => Promise<unknown>, key: string[]) =>
    async () => {
      const k = key.join("|");
      if (cache.store.has(k)) return cache.store.get(k);
      const v = await fn();
      if (cache.renderOpen) cache.store.set(k, v); // a value that lands after the response is dropped
      return v;
    },
}));

import type { AirportPageData } from "@/lib/airport-page/data";
import type { UnifiedLot } from "@/types/lot";
import { getBlogPriceSnapshot, SNAPSHOT_TIMEOUT_MS, __resetBlogPriceInFlightForTests } from "../price-snapshot";

const lot = {
  id: "reslab-a", source: "reslab", sourceId: "1", name: "A", slug: "a", address: "", city: "", state: "",
  latitude: 0, longitude: 0, amenities: [], photos: [],
  pricing: { minPrice: 10, currency: "USD", parkingTypes: [] }, availability: "available",
} as UnifiedLot;
const data = {
  lots: [lot], topLots: [lot], cheapestLot: null, cheapestPrice: 10, closestLot: null, totalLots: 1,
  priceRange: null, commonAmenities: [], distanceRange: null, locationsConsidered: 1,
} as AirportPageData;

describe("a slow airport whose late cache write never lands", () => {
  beforeEach(() => {
    dataMock.fetchAirportPageData.mockReset();
    sentryMock.captureAPIError.mockReset();
    cache.store.clear();
    __resetBlogPriceInFlightForTests();
    delete process.env.NEXT_PHASE;
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 18, 15, 5));
  });
  afterEach(() => vi.useRealTimers());

  it("is searched once in its window, however many readers come (a 5 s load is a normal cold one: not reported)", async () => {
    // Every search takes 5 s, longer than any reader waits.
    dataMock.fetchAirportPageData.mockImplementation(() => new Promise((r) => setTimeout(() => r(data), 5000)));
    const answers: (number | null)[] = [];
    for (let i = 0; i < 6; i++) {
      cache.renderOpen = true;
      const p = getBlogPriceSnapshot("JFK");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
      cache.renderOpen = false; // the response has gone
      answers.push((await p)?.fromPrice ?? null);
      await vi.advanceTimersByTimeAsync(10_000); // the load finishes; the next reader comes 10 s later
    }
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureAPIError).not.toHaveBeenCalled();
    expect(cache.store.size).toBe(0); // nothing reached the shared cache
    expect(answers).toEqual([null, 10, 10, 10, 10, 10]); // from the second reader on, this instance's answer
  });
});
