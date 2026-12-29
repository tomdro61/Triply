import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const dataMock = vi.hoisted(() => ({
  fetchAirportPageData: vi.fn(),
  isSelfReportingAirportPageError: vi.fn((_err: unknown) => false),
}));
vi.mock("@/lib/airport-page/data", () => dataMock);

const afterMock = vi.hoisted(() => ({ after: vi.fn() }));
vi.mock("next/server", () => afterMock);

const sentryMock = vi.hoisted(() => ({ captureAPIError: vi.fn() }));
vi.mock("@/lib/sentry", () => sentryMock);

// unstable_cache, simplified: a resolved value is kept under its key; a throw is
// not stored, so the next call runs the function again. (A value that resolves
// after the response normally lands in Next 16 too; price-snapshot-late-write
// tests the case where it does not.)
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("next/cache", () => ({
  unstable_cache:
    (fn: () => Promise<unknown>, key: string[]) =>
    async () => {
      const k = key.join("|");
      if (store.has(k)) return store.get(k);
      const v = await fn();
      store.set(k, v);
      return v;
    },
}));

import type { AirportPageData } from "@/lib/airport-page/data";
import type { UnifiedLot } from "@/types/lot";
import {
  buildSnapshot,
  getBlogPriceSnapshot,
  loadBlogPrices,
  priceCacheWindow,
  SLOW_LOAD_REPORT_MS,
  SNAPSHOT_TIMEOUT_MS,
  __resetBlogPriceInFlightForTests,
} from "../price-snapshot";

/** The first minute of a new hour window for an airport at or after `from` (windows are offset per airport). */
function windowStart(code: string, from: number): number {
  let t = from;
  while (priceCacheWindow(t - 60_000, code) === priceCacheWindow(t, code)) t += 60_000;
  return t;
}

function lot(slug: string, price: number | undefined, extra: Partial<UnifiedLot> = {}): UnifiedLot {
  return {
    id: `reslab-${slug}`,
    source: "reslab",
    sourceId: "1",
    name: slug.toUpperCase(),
    slug,
    address: "",
    city: "",
    state: "",
    latitude: 0,
    longitude: 0,
    amenities: [],
    photos: [],
    pricing: price === undefined ? undefined : { minPrice: price, currency: "USD", parkingTypes: [] },
    availability: "available",
    ...extra,
  };
}

function pageData(lots: UnifiedLot[]): AirportPageData {
  return {
    lots,
    topLots: lots.slice(0, 6),
    cheapestLot: null,
    // Deliberately wrong: buildSnapshot must take the "from" price from its own lots, not this field.
    cheapestPrice: 999,
    closestLot: null,
    totalLots: lots.length,
    priceRange: null,
    commonAmenities: [],
    distanceRange: null,
    locationsConsidered: lots.length,
  };
}

const shuttle = { shuttleInfo: { summary: "Free shuttle runs 24/7, every 10 minutes." } } as Partial<UnifiedLot>;

describe("buildSnapshot", () => {
  it("keeps the 3 cheapest priced lots, cheapest first, and skips unpriced, zero and NaN prices", () => {
    const s = buildSnapshot("JFK", "new-york-jfk", pageData([
        lot("d", 30),
        lot("u", undefined),
        lot("a", 12.5, { ...shuttle, distanceFromAirport: 1.2 }),
        lot("zero", 0),
        lot("nan", Number.NaN),
        lot("c", 20),
        lot("b", 15, { distanceFromAirport: 0 }),
      ]), 1);
    expect(s).not.toBeNull();
    expect(s!.fromPrice).toBe(12.5);
    expect(s!.lots.map((l) => l.slug)).toEqual(["a", "b", "c"]);
    expect(s!.lots[0]).toMatchObject({ shuttle: true, distance: 1.2, usdLabel: false });
    expect(s!.lots[1]).toMatchObject({ shuttle: false, distance: 0 });
    expect(s!.lots[2].distance).toBeNull();
    expect(s!.totalLots).toBe(7);
  });

  it("only says Shuttle when the summary reads as a running shuttle (same rule as the lot grid, #213)", () => {
    const s = buildSnapshot("JFK", "new-york-jfk", pageData([lot("e", 9, { shuttleInfo: { summary: "" } } as Partial<UnifiedLot>)]), 1);
    expect(s!.lots[0].shuttle).toBe(false);
    for (const summary of ["Shuttle retired", "No shuttle", "Shuttle suspended until further notice"]) {
      const t = buildSnapshot("JFK", "new-york-jfk", pageData([lot("f", 9, { shuttleInfo: { summary } } as Partial<UnifiedLot>)]), 1);
      expect(t!.lots[0].shuttle, summary).toBe(false);
    }
  });

  it("labels each lot from the lot itself, and the 'from' figure when ANY lot is converted (the airport page's rule)", () => {
    const s = buildSnapshot("YYZ", "toronto-yyz", pageData([lot("cad", 18, { fxRateId: "fx1" }), lot("usd", 40)]), 1);
    expect(s!.fromUsdLabel).toBe(true);
    expect(s!.lots.map((l) => l.usdLabel)).toEqual([true, false]);
    // The cheapest lot is a US-dollar one, but the airport lists a converted lot: the page-level figure still says US$.
    const t = buildSnapshot("YYZ", "toronto-yyz", pageData([lot("usd", 12), lot("cad", 18, { fxRateId: "fx1" })]), 1);
    expect(t!.lots[0].usdLabel).toBe(false);
    expect(t!.fromUsdLabel).toBe(true);
    // A converted lot that failed to price still makes the airport's prices US dollars.
    const u = buildSnapshot("YYZ", "toronto-yyz", pageData([lot("usd", 12), lot("cad", undefined, { fxRateId: "fx1" })]), 1);
    expect(u!.fromUsdLabel).toBe(true);
    expect(buildSnapshot("JFK", "new-york-jfk", pageData([lot("a", 12), lot("b", 15)]), 1)!.fromUsdLabel).toBe(false);
  });

  it("shows a lone priced lot when the rest failed to price", () => {
    const s = buildSnapshot("JFK", "new-york-jfk", pageData([lot("x", undefined), lot("y", undefined), lot("only", 11)]), 1);
    expect(s!.lots.map((l) => l.slug)).toEqual(["only"]);
    expect(s!.fromPrice).toBe(11);
  });

  it("returns null when nothing is priced", () => {
    expect(buildSnapshot("JFK", "new-york-jfk", pageData([lot("u", undefined)]), 1)).toBeNull();
    expect(buildSnapshot("JFK", "new-york-jfk", pageData([]), 1)).toBeNull();
  });
});

describe("getBlogPriceSnapshot", () => {
  const phase = process.env.NEXT_PHASE;
  beforeEach(() => {
    dataMock.fetchAirportPageData.mockReset();
    dataMock.isSelfReportingAirportPageError.mockReset().mockReturnValue(false);
    sentryMock.captureAPIError.mockReset();
    afterMock.after.mockReset();
    store.clear();
    __resetBlogPriceInFlightForTests();
    delete process.env.NEXT_PHASE;
  });
  afterEach(() => {
    vi.useRealTimers();
    if (phase === undefined) delete process.env.NEXT_PHASE;
    else process.env.NEXT_PHASE = phase;
  });

  it("loads nothing for a post without an airport we sell", async () => {
    expect(await getBlogPriceSnapshot(null)).toBeNull();
    expect(await getBlogPriceSnapshot("ZZZ")).toBeNull();
    expect(dataMock.fetchAirportPageData).not.toHaveBeenCalled();
  });

  it("shares one load per airport: two JFK posts search once, an LGA post searches again", async () => {
    dataMock.fetchAirportPageData.mockResolvedValue(pageData([lot("a", 10)]));
    expect((await getBlogPriceSnapshot("jfk"))?.airportCode).toBe("JFK");
    expect((await getBlogPriceSnapshot("JFK"))?.airportCode).toBe("JFK");
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(1);
    await getBlogPriceSnapshot("LGA");
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(2);
  });

  it("merges simultaneous misses into one search", async () => {
    let release!: (v: AirportPageData) => void;
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>((r) => (release = r)));
    const a = getBlogPriceSnapshot("JFK");
    const b = getBlogPriceSnapshot("JFK");
    release(pageData([lot("a", 10)]));
    expect((await a)?.fromPrice).toBe(10);
    expect((await b)?.fromPrice).toBe(10);
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failure: the next request searches again", async () => {
    dataMock.fetchAirportPageData.mockRejectedValueOnce(new Error("reslab down"));
    expect(await getBlogPriceSnapshot("JFK")).toBeNull();
    expect(sentryMock.captureAPIError).toHaveBeenCalledTimes(1);
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10);
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(2);
  });

  it("leaves the airport page's throttled circuit-breaker errors to it (no Sentry event per blog request)", async () => {
    dataMock.isSelfReportingAirportPageError.mockReturnValue(true);
    dataMock.fetchAirportPageData.mockRejectedValueOnce(new Error("location backoff"));
    expect(await getBlogPriceSnapshot("JFK")).toBeNull();
    expect(sentryMock.captureAPIError).not.toHaveBeenCalled();
  });

  it("renders without prices when the search is slow (not reported: the designed miss path); the next reader gets the finished load's prices", async () => {
    vi.useFakeTimers();
    let release!: (v: AirportPageData) => void;
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>((r) => (release = r)));
    const first = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await first).toBeNull();
    expect(afterMock.after).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureAPIError).not.toHaveBeenCalled();
    release(pageData([lot("a", 10)]));
    await vi.advanceTimersByTimeAsync(0);
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10);
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(1);
  });

  it("on a timeout, serves this instance's last good prices for the airport, without a Sentry event", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 15));
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10);
    vi.setSystemTime(Date.UTC(2026, 10, 18, 16, 30)); // next window: a miss
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const a = getBlogPriceSnapshot("JFK");
    const b = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect((await a)?.fromPrice).toBe(10);
    expect((await b)?.fromPrice).toBe(10);
    expect(sentryMock.captureAPIError).not.toHaveBeenCalled();
    // The captured after() callback waits on the slow load itself.
    const cb = afterMock.after.mock.calls[0][0] as () => unknown;
    expect(cb()).toBeInstanceOf(Promise);
  });

  it("never falls back to an old price after a load found nothing priced, even while that price is under 2 h old", async () => {
    vi.useFakeTimers();
    const edge = windowStart("JFK", Date.UTC(2026, 10, 18, 12));
    vi.setSystemTime(edge - 60_000); // window W: priced
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10);
    vi.setSystemTime(edge + 60_000); // window W+1: nothing priced
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("u", undefined)]));
    expect(await getBlogPriceSnapshot("JFK")).toBeNull();
    vi.setSystemTime(edge + 61 * 60_000); // window W+2, 62 min after the price: the load hangs
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const p = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await p).toBeNull();
  });

  it("a late load from an earlier window never brings back a price a newer 'nothing priced' withdrew", async () => {
    vi.useFakeTimers();
    const edge = windowStart("JFK", Date.UTC(2026, 10, 18, 12));
    vi.setSystemTime(edge - 5 * 60_000); // window W: the load is slow
    let releaseOld!: (v: AirportPageData) => void;
    dataMock.fetchAirportPageData.mockReturnValueOnce(new Promise<AirportPageData>((r) => (releaseOld = r)));
    const old = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await old).toBeNull();
    vi.setSystemTime(edge + 60_000); // window W+1: nothing priced
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("u", undefined)]));
    expect(await getBlogPriceSnapshot("JFK")).toBeNull();
    releaseOld(pageData([lot("a", 10)])); // W's load lands after the newer answer
    await vi.advanceTimersByTimeAsync(0);
    expect(await getBlogPriceSnapshot("JFK")).toBeNull(); // still W+1: its answer stands
    vi.setSystemTime(edge + 61 * 60_000); // W+2 times out: no price to fall back to
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const p = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await p).toBeNull();
  });

  it("ages the fallback from when ResLab was asked, not from when this instance read the shared cache", async () => {
    vi.useFakeTimers();
    const t0 = windowStart("JFK", Date.UTC(2026, 10, 18, 12));
    vi.setSystemTime(t0);
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    await getBlogPriceSnapshot("JFK"); // "instance A" asks ResLab at t0 and fills the shared cache
    __resetBlogPriceInFlightForTests(); // "instance B": nothing in memory, same shared cache
    vi.setSystemTime(t0 + 59 * 60_000);
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10); // B reads A's entry 59 min later
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(1);
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    vi.setSystemTime(t0 + 2 * 3600_000 + 1 - SNAPSHOT_TIMEOUT_MS); // two windows on, the load hangs
    const p = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS);
    expect(await p).toBeNull(); // 2 h + 1 ms after ResLab was asked: too old
  });

  it("serves last good prices up to exactly 2 hours old, never older", async () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 10, 18, 12);
    vi.setSystemTime(t0);
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    await getBlogPriceSnapshot("JFK");
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    // Clock set so that the check runs exactly at 2h, then at 2h + 1ms.
    vi.setSystemTime(t0 + 2 * 3600_000 - SNAPSHOT_TIMEOUT_MS);
    const atLimit = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS);
    expect((await atLimit)?.fromPrice).toBe(10);
    // The same window's load is already slow: the next reader answers at once, now 2h + 1ms after ResLab was asked.
    vi.setSystemTime(t0 + 2 * 3600_000 + 1);
    expect(await getBlogPriceSnapshot("JFK")).toBeNull();
  });

  it("a late load from an earlier window never replaces newer last good prices", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 15));
    let releaseOld!: (v: AirportPageData) => void;
    dataMock.fetchAirportPageData.mockReturnValueOnce(new Promise<AirportPageData>((r) => (releaseOld = r)));
    const old = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await old).toBeNull();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 16, 30)); // next window
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("b", 20)]));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(20);
    releaseOld(pageData([lot("a", 10)])); // the first window's load lands late
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.UTC(2026, 10, 18, 17, 40)); // a third window that times out
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const p = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect((await p)?.fromPrice).toBe(20);
  });

  it("a reader who finds the load already slow does not wait again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 15));
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    await getBlogPriceSnapshot("JFK");
    vi.setSystemTime(Date.UTC(2026, 10, 18, 16, 30)); // next window: the load hangs
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const first = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect((await first)?.fromPrice).toBe(10);
    // No timer advance: the answer comes at once, from this instance's last good prices.
    let settled: number | null | undefined;
    void getBlogPriceSnapshot("JFK").then((s) => (settled = s?.fromPrice ?? null));
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(10);
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(2);
  });

  it("answers from this instance's own answer for the current window, with no cache read and no search", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 15));
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    await getBlogPriceSnapshot("JFK");
    store.clear(); // the shared cache lost the entry (or never got it)
    vi.setSystemTime(Date.UTC(2026, 10, 18, 15, 0, 30));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10);
    expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });

  it("a load slower than SLOW_LOAD_REPORT_MS is reported once it finishes; a 5 s cold load is not", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 15));
    dataMock.fetchAirportPageData.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(pageData([lot("a", 10)])), 5_000)));
    const quick = getBlogPriceSnapshot("LGA");
    await vi.advanceTimersByTimeAsync(5_001);
    await quick;
    expect(sentryMock.captureAPIError).not.toHaveBeenCalled();
    dataMock.fetchAirportPageData.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(pageData([lot("a", 10)])), 25_000)));
    const slow = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(25_001);
    await slow;
    expect(sentryMock.captureAPIError).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureAPIError.mock.calls[0][1]).toMatchObject({
      stage: "blog-price-snapshot-slow",
      level: "warning",
      fingerprint: ["blog-price-snapshot-slow"],
      extra: { airport: "JFK", slowSinceLast: 0 },
    });
    expect(SLOW_LOAD_REPORT_MS).toBe(20_000);
  });

  it("sends at most one slow-load warning per 10 minutes (held back at +9 min), naming the airports held back", async () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 10, 18, 15);
    const slowLoad = async (code: string, at: number) => {
      vi.setSystemTime(at);
      dataMock.fetchAirportPageData.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(pageData([lot("a", 10)])), 21_000)));
      const p = getBlogPriceSnapshot(code);
      await vi.advanceTimersByTimeAsync(21_001);
      await p;
    };
    await slowLoad("JFK", t0);
    expect(sentryMock.captureAPIError).toHaveBeenCalledTimes(1);
    await slowLoad("LGA", t0 + 2 * 60_000);
    await slowLoad("EWR", t0 + 9 * 60_000);
    expect(sentryMock.captureAPIError).toHaveBeenCalledTimes(1);
    await slowLoad("BOS", t0 + 10 * 60_000 + 30_000);
    expect(sentryMock.captureAPIError).toHaveBeenCalledTimes(2);
    expect(sentryMock.captureAPIError.mock.calls[1][1]).toMatchObject({
      fingerprint: ["blog-price-snapshot-slow"],
      extra: { airport: "BOS", slowSinceLast: 2, slowAirportsSinceLast: ["LGA", "EWR"] },
    });
  });

  it("a failed load falls back to this instance's recent good prices (as a timeout does)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 18, 15));
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("a", 10)]));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10);
    vi.setSystemTime(Date.UTC(2026, 10, 18, 16, 30)); // next window
    dataMock.fetchAirportPageData.mockRejectedValueOnce(new Error("ResLab 503"));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(10);
  });

  // "Nothing priced" (lesson 15) against late loads, with the shared cache
  // entry gone so only this instance's own answers can decide.
  async function slowPricedThenNothing() {
    vi.useFakeTimers();
    const edge = windowStart("JFK", Date.UTC(2026, 10, 18, 12));
    vi.setSystemTime(edge - 5 * 60_000); // W: a slow load that will find a price
    let releaseOld!: (v: AirportPageData) => void;
    dataMock.fetchAirportPageData.mockReturnValueOnce(new Promise<AirportPageData>((r) => (releaseOld = r)));
    const old = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await old).toBeNull();
    vi.setSystemTime(edge + 60_000); // W+1: nothing priced
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("u", undefined)]));
    expect(await getBlogPriceSnapshot("JFK")).toBeNull();
    releaseOld(pageData([lot("a", 10)])); // W's price lands late
    await vi.advanceTimersByTimeAsync(0);
    return edge;
  }

  it("a late older price never overrides a newer 'nothing priced' (same window, shared entry gone)", async () => {
    await slowPricedThenNothing();
    store.clear();
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const p = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await p).toBeNull();
  });

  it("a late older price never comes back as the next window's fallback", async () => {
    const edge = await slowPricedThenNothing();
    vi.setSystemTime(edge + 61 * 60_000);
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const p = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await p).toBeNull();
  });

  it("a late 'nothing priced' from an earlier window never withdraws a newer price", async () => {
    vi.useFakeTimers();
    const edge = windowStart("JFK", Date.UTC(2026, 10, 18, 12));
    vi.setSystemTime(edge - 60_000); // W: a slow load that will find nothing priced
    let releaseOld!: (v: AirportPageData) => void;
    dataMock.fetchAirportPageData.mockReturnValueOnce(new Promise<AirportPageData>((r) => (releaseOld = r)));
    const old = getBlogPriceSnapshot("JFK");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    await old;
    vi.setSystemTime(edge + 60_000); // W+1: priced
    dataMock.fetchAirportPageData.mockResolvedValueOnce(pageData([lot("b", 20)]));
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(20);
    vi.setSystemTime(edge + 2 * 60_000);
    releaseOld(pageData([lot("u", undefined)])); // W's "nothing priced" lands late
    await vi.advanceTimersByTimeAsync(0);
    store.clear();
    expect((await getBlogPriceSnapshot("JFK"))?.fromPrice).toBe(20);
  });

  it("keys the shared cache by deploy, so a new deploy never reads the last deploy's prices", async () => {
    const saved = { id: process.env.VERCEL_DEPLOYMENT_ID, sha: process.env.VERCEL_GIT_COMMIT_SHA };
    try {
      delete process.env.VERCEL_GIT_COMMIT_SHA;
      process.env.VERCEL_DEPLOYMENT_ID = "dpl_old";
      dataMock.fetchAirportPageData.mockResolvedValue(pageData([lot("a", 10)]));
      await getBlogPriceSnapshot("JFK");
      __resetBlogPriceInFlightForTests(); // another instance of the same deploy: a cache hit
      await getBlogPriceSnapshot("JFK");
      expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(1);
      __resetBlogPriceInFlightForTests(); // the new deploy's first instance
      process.env.VERCEL_DEPLOYMENT_ID = "dpl_new";
      await getBlogPriceSnapshot("JFK");
      expect(dataMock.fetchAirportPageData).toHaveBeenCalledTimes(2);
      expect([...store.keys()].some((k) => k.includes("dpl_new"))).toBe(true);
    } finally {
      if (saved.id === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
      else process.env.VERCEL_DEPLOYMENT_ID = saved.id;
      if (saved.sha === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
      else process.env.VERCEL_GIT_COMMIT_SHA = saved.sha;
    }
  });

  it("still answers when after() is unavailable (outside a request)", async () => {
    vi.useFakeTimers();
    afterMock.after.mockImplementation(() => {
      throw new Error("after() outside a request scope");
    });
    dataMock.fetchAirportPageData.mockReturnValue(new Promise<AirportPageData>(() => {}));
    const p = getBlogPriceSnapshot("LGA");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
    expect(await p).toBeNull();
  });

  it("never prices during next build", async () => {
    process.env.NEXT_PHASE = "phase-production-build";
    expect(await getBlogPriceSnapshot("JFK")).toBeNull();
    expect(dataMock.fetchAirportPageData).not.toHaveBeenCalled();
  });
});

describe("loadBlogPrices (the page's 50/50 gate)", () => {
  beforeEach(() => {
    dataMock.fetchAirportPageData.mockReset();
    store.clear();
    __resetBlogPriceInFlightForTests();
  });

  it("control arm (odd id) never looks up prices", async () => {
    expect(await loadBlogPrices({ id: 7, airportCode: "JFK" })).toBeNull();
    expect(dataMock.fetchAirportPageData).not.toHaveBeenCalled();
  });

  it("price arm (even id) loads the post's airport", async () => {
    dataMock.fetchAirportPageData.mockResolvedValue(pageData([lot("a", 10)]));
    expect((await loadBlogPrices({ id: 8, airportCode: "JFK" }))?.fromPrice).toBe(10);
  });
});

describe("SNAPSHOT_TIMEOUT_MS", () => {
  it("keeps the reader-facing wait at 1 s or less (a hit is a cache read; a cold sweep takes longer than 3 s anyway)", () => {
    expect(SNAPSHOT_TIMEOUT_MS).toBeLessThanOrEqual(1_000);
  });
});

describe("priceCacheWindow", () => {
  it("lasts an hour per airport", () => {
    const t = Date.UTC(2026, 10, 18, 15);
    const w = priceCacheWindow(t, "JFK");
    // Exactly one flip in any 60 minutes (a 30-minute window would flip twice).
    let changes = 0;
    let prev = w;
    for (let m = 1; m <= 60; m++) {
      const cur = priceCacheWindow(t + m * 60_000, "JFK");
      if (cur !== prev) changes++;
      prev = cur;
    }
    expect(changes).toBe(1);
    expect(priceCacheWindow(t + 60 * 60_000, "JFK")).not.toBe(w);
    expect(priceCacheWindow(t + 2 * 60 * 60_000, "JFK")).not.toBe(priceCacheWindow(t + 60 * 60_000, "JFK"));
  });

  it("staggers airports so they don't all expire on the hour", () => {
    const codes = ["JFK", "LGA", "EWR", "ATL", "LAX", "ORD", "DFW", "MCO"];
    const t = Date.UTC(2026, 10, 18, 15);
    const flips = codes.map((c) => {
      const w = priceCacheWindow(t, c);
      let m = 1;
      while (priceCacheWindow(t + m * 60_000, c) === w) m++;
      return m;
    });
    expect(new Set(flips).size).toBeGreaterThan(1);
  });
});
