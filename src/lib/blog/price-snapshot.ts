import { unstable_cache } from "next/cache";
import { after } from "next/server";
import { getAirportByCode, getSellableAirportCode } from "@/config/airports";
import { fetchAirportPageData, isSelfReportingAirportPageError, type AirportPageData } from "@/lib/airport-page/data";
import { priceBarArm } from "@/lib/blog/price-bar-arm";
import { lotRunsShuttle } from "@/lib/airport-page/shuttle";
import { anyUsdLabelled, isUsdLabelled } from "@/lib/fx/usd-label";
import { captureAPIError } from "@/lib/sentry";
import type { UnifiedLot } from "@/types/lot";

/**
 * Live "from $X/day" prices for a blog article's airport: the same figures the
 * airport landing page shows (fetchAirportPageData: check-in tomorrow, 7
 * nights, cheapest first). Pricing-only: these numbers are a "from" price at a
 * default window and never reach a booking. The reader picks real dates on
 * /search or the lot page, which re-prices from scratch.
 *
 * Cached per airport, not per post: roughly one search per airport per hour
 * from the blog, plus one per airport after each deploy (the deploy is in the
 * key), and more only when several server instances miss the same window at
 * once. A search is the airport page's own sweep (up to ~15 ResLab price calls
 * at a big airport), so across ~85 airports the blog adds at most about 400
 * ResLab calls an hour, roughly doubling what the airport pages make alone.
 * The post page renders on every request (production answers
 * `private, no-store`; see the note above `revalidate` in blog/[slug]/page.tsx),
 * so a shown "from" price is at most about an hour old, or up to 2 hours when
 * a timed-out load falls back to this instance's last good snapshot.
 *
 * Accepts what the airport page accepts: a result where one lot of many
 * failed to price (`degraded`) is shown, a thin location list or a ResLab
 * outage is not (fetchAirportPageData throws for those). See data.ts.
 */

export interface BlogPriceLot {
  name: string;
  slug: string;
  /** Daily rate as the airport page's lot cards show it: ResLab fees in, taxes and the service fee out. */
  price: number;
  usdLabel: boolean;
  shuttle: boolean;
  distance: number | null;
}

export interface BlogPriceSnapshot {
  airportCode: string;
  airportSlug: string;
  /** The cheapest lot's daily rate (lots[0].price). */
  fromPrice: number;
  /**
   * US$ label for fromPrice and the bar: set when the airport lists ANY converted
   * (Canadian) lot, the rule for a page-level "from" figure (anyUsdLabelled,
   * usd-label.ts), so the blog says what the airport page's hero says.
   */
  fromUsdLabel: boolean;
  totalLots: number;
  /** 1 to 3 cheapest priced lots, cheapest first. Never empty (no snapshot then). */
  lots: [BlogPriceLot, ...BlogPriceLot[]];
  /** When ResLab was asked (epoch ms), not when the cache was read: the age the fallback is bounded by. */
  fetchedAt: number;
}

const CACHE_S = 3600;
/**
 * How long a reader waits for prices. A cache hit is one read of the shared
 * cache (tens of ms); a miss runs the airport sweep, which on the preview took
 * longer than 3 s cold. So a longer wait mostly delays the page without
 * showing prices: the post page renders on every request (it was never ISR,
 * despite `revalidate`), this wait sits in front of the first price-arm reader
 * per airport per hour per instance, and crawlers see it as server response
 * time. Past this the post renders without prices, or with this instance's
 * last good ones. A timeout bakes nothing: the load keeps running (after())
 * and fills the cache for the next reader. A reader's timeout is the designed
 * miss path, so it is NOT reported; a load that itself takes longer than
 * SLOW_LOAD_REPORT_MS is (see reportSlowLoad).
 */
export const SNAPSHOT_TIMEOUT_MS = 1_000;

/**
 * Cache key part: the hour window, offset per airport so ~85 entries don't all
 * expire at :00 together. With the window in the key an entry is only read
 * inside the hour it was written in; without it, unstable_cache serves a stale
 * entry and refreshes in the background, where a failure only keeps the stale
 * entry (prices could then stay old for days). Same idea as netCacheWindow in
 * api/admin/blog-bookings.
 */
export function priceCacheWindow(now: number, airportCode: string): string {
  let offset = 0;
  for (const ch of airportCode) offset = (offset * 31 + ch.charCodeAt(0)) % CACHE_S;
  return String(Math.floor((now / 1000 + offset) / CACHE_S));
}

function pricedLot(l: UnifiedLot): { lot: UnifiedLot; price: number } | null {
  const p = l.pricing?.minPrice;
  return typeof p === "number" && Number.isFinite(p) && p > 0 ? { lot: l, price: p } : null;
}

/** Pure: turn the airport page's data into what the blog shows. Exported for tests. */
export function buildSnapshot(
  airportCode: string,
  airportSlug: string,
  data: AirportPageData,
  fetchedAt: number
): BlogPriceSnapshot | null {
  const priced = data.lots
    .map(pricedLot)
    .filter((x): x is { lot: UnifiedLot; price: number } => x !== null)
    .sort((a, b) => a.price - b.price)
    .slice(0, 3)
    .map(({ lot, price }) => ({
      name: lot.name,
      slug: lot.slug,
      price,
      usdLabel: isUsdLabelled(lot),
      // Same rule as the airport page's lot grid (#213): only a summary that reads as a running
      // shuttle. "Shuttle retired", "no shuttle Sundays" or an unclear summary makes no claim.
      shuttle: lotRunsShuttle(lot),
      distance: typeof lot.distanceFromAirport === "number" ? lot.distanceFromAirport : null,
    }));
  const [first, ...rest] = priced;
  if (!first) return null;

  return {
    airportCode,
    airportSlug,
    fromPrice: first.price,
    fromUsdLabel: anyUsdLabelled(data.lots),
    totalLots: data.totalLots,
    lots: [first, ...rest],
    fetchedAt,
  };
}

/**
 * One in-flight load per cache key on this instance. unstable_cache does not
 * merge simultaneous misses, so without this every request for a post at a
 * busy airport in the first seconds of a new window would run its own search.
 */
const inFlight = new Map<string, Promise<BlogPriceSnapshot | null>>();

/**
 * Keys whose in-flight load has already kept a reader waiting the full
 * SNAPSHOT_TIMEOUT_MS: later readers of the same load take the fallback at
 * once instead of waiting again. Bounded: cleared when the load settles.
 */
const slowLoads = new Set<string>();

/**
 * This instance's latest answer per airport: a snapshot, or null for "nothing
 * priced". Read FIRST: an answer from the current window is returned with no
 * cache read and no search. That also covers a late result whose shared-cache
 * write did not land (it normally does, see finishAfterResponse), so a slow
 * airport is searched once per window per instance, not once per reader. On a
 * timeout a snapshot here is the fallback, at most 2 hours old: one cache hour
 * plus one window of slow loads. Newer wins both ways (remember), so a late
 * load from an earlier window can never bring back a price that a newer
 * "nothing priced" answer withdrew.
 */
interface LatestAnswer {
  /** When ResLab was asked. For "nothing priced" (which carries no time): when this instance started asking. */
  fetchedAt: number;
  snapshot: BlogPriceSnapshot | null;
}
const latest = new Map<string, LatestAnswer>();
const LAST_GOOD_MAX_MS = 2 * CACHE_S * 1000;

function remember(code: string, fetchedAt: number, snapshot: BlogPriceSnapshot | null): void {
  const prev = latest.get(code);
  if (prev && prev.fetchedAt >= fetchedAt) return;
  latest.set(code, { fetchedAt, snapshot });
}

function fallback(code: string): BlogPriceSnapshot | null {
  const prev = latest.get(code);
  return prev?.snapshot && Date.now() - prev.fetchedAt <= LAST_GOOD_MAX_MS ? prev.snapshot : null;
}

/**
 * A load (the shared-cache read, or the airport sweep on a miss) slower than
 * this is reported: a cold sweep takes a few seconds on a healthy day, the
 * location sweep's own budget is 40 s, so past 20 s ResLab is struggling.
 * A failed load is reported by the loader itself (see the catch below).
 */
export const SLOW_LOAD_REPORT_MS = 20_000;
/**
 * Slow-load warnings: at most one Sentry event per instance per 10 minutes
 * (the same throttle as data.ts), carrying how many slow loads, and at which
 * airports, were held back since the last one.
 */
const SLOW_REPORT_INTERVAL_MS = 10 * 60 * 1000;
let lastSlowReportAt: number | null = null;
let slowSinceReport = 0;
const slowAirportsSinceReport = new Set<string>();

function reportSlowLoad(code: string, ms: number): void {
  const now = Date.now();
  if (lastSlowReportAt !== null && now - lastSlowReportAt < SLOW_REPORT_INTERVAL_MS) {
    slowSinceReport++;
    slowAirportsSinceReport.add(code);
    return;
  }
  captureAPIError(new Error(`Blog price load took ${Math.round(ms / 1000)}s (over ${SLOW_LOAD_REPORT_MS / 1000}s)`), {
    endpoint: "/blog/[slug]",
    method: "GET",
    stage: "blog-price-snapshot-slow",
    level: "warning",
    fingerprint: ["blog-price-snapshot-slow"],
    extra: { airport: code, ms, slowSinceLast: slowSinceReport, slowAirportsSinceLast: [...slowAirportsSinceReport].slice(0, 20) },
  });
  lastSlowReportAt = now;
  slowSinceReport = 0;
  slowAirportsSinceReport.clear();
}

export function __resetBlogPriceInFlightForTests(): void {
  inFlight.clear();
  slowLoads.clear();
  latest.clear();
  lastSlowReportAt = null;
  slowSinceReport = 0;
  slowAirportsSinceReport.clear();
}

/**
 * Part of the cache key. unstable_cache entries outlive a deploy on Vercel, so
 * without it a deploy that hides a lot or fixes a rule would reach blog cards
 * only when each airport's hour window turns. Costs one cold search per
 * airport per deploy.
 */
function deployKey(): string {
  return process.env.VERCEL_DEPLOYMENT_ID ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "local";
}

/**
 * Keeps a slow load running past the response (Vercel may otherwise freeze
 * it). Its shared-cache write normally lands too: Next runs after() callbacks
 * inside withExecuteRevalidates, which waits for cache writes started in the
 * meantime. `latest` is the insurance for when it does not.
 */
function finishAfterResponse(load: Promise<unknown>): void {
  try {
    after(() => load);
  } catch {
    // Outside a request (tests, scripts): nothing to extend; the promise runs on its own.
  }
}

/**
 * The snapshot for a post's airport, or null when we don't sell that airport,
 * nothing is priced, the search failed, or it took longer than
 * SNAPSHOT_TIMEOUT_MS. A failure is not cached (it throws inside
 * unstable_cache). On a timeout it falls back to this instance's last good
 * snapshot for the airport (at most 2 hours old), else null, and keeps the
 * slow load alive with after(). Without prices the article renders exactly as
 * before this feature.
 */
export async function getBlogPriceSnapshot(code?: string | null): Promise<BlogPriceSnapshot | null> {
  const sellable = getSellableAirportCode(code);
  if (!sellable) return null;
  const airport = getAirportByCode(sellable);
  if (!airport) return null;
  // `next build` has no live inventory; never bake an empty or partial price.
  if (process.env.NEXT_PHASE === "phase-production-build") return null;

  const now = Date.now();
  const window = priceCacheWindow(now, airport.code);
  const known = latest.get(airport.code);
  if (known && priceCacheWindow(known.fetchedAt, airport.code) === window) return known.snapshot;

  const key = `${airport.code}:${window}`;
  let load = inFlight.get(key);
  if (!load) {
    const startedAt = Date.now();
    load = unstable_cache(
      async () => {
        const fetchedAt = Date.now();
        return buildSnapshot(airport.code, airport.slug, await fetchAirportPageData(airport), fetchedAt);
      },
      ["blog-price-snapshot", deployKey(), airport.code, window],
      { revalidate: 2 * CACHE_S }
    )()
      .then((snapshot) => {
        remember(airport.code, snapshot ? snapshot.fetchedAt : now, snapshot);
        const ms = Date.now() - startedAt;
        if (ms > SLOW_LOAD_REPORT_MS) reportSlowLoad(airport.code, ms);
        return snapshot;
      })
      .catch((err: unknown) => {
        // Prices are optional on a blog post: render without them. Who reports:
        // fetchAirportPageData reports its own failures once, under the airport
        // page's endpoint (/[slug]/airport-parking), so a ResLab failure the
        // blog triggered shows up there, not under this stage (Sentry drops
        // this second capture of the same error object). Its throttled
        // circuit-breaker errors are skipped here too, or the blog would undo
        // the throttle. This capture only reaches Sentry for an error from
        // outside the loader (unstable_cache itself, buildSnapshot).
        if (isSelfReportingAirportPageError(err)) return null;
        captureAPIError(err instanceof Error ? err : new Error(String(err)), {
          endpoint: "/blog/[slug]",
          method: "GET",
          stage: "blog-price-snapshot",
          extra: { airport: airport.code },
        });
        return null;
      })
      .finally(() => {
        inFlight.delete(key);
        slowLoads.delete(key);
      });
    inFlight.set(key, load);
  } else if (slowLoads.has(key)) {
    // This load already kept a reader waiting the full timeout: don't make another wait.
    return fallback(airport.code);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), SNAPSHOT_TIMEOUT_MS);
  });
  const result = await Promise.race([load, timedOut]).finally(() => clearTimeout(timer));
  // null = nothing priced (remember() just set a fresh marker, so the fallback
  // is null too) or a failed load (no marker: this instance's last good
  // prices, at most 2 h old, as on a timeout).
  if (result !== "timeout") return result ?? fallback(airport.code);

  finishAfterResponse(load);
  slowLoads.add(key);
  return fallback(airport.code);
}

/**
 * The page's entry point: prices only for a post on the price arm of the 50/50
 * test (price-bar-arm.ts). The control arm returns null without any lookup.
 */
export async function loadBlogPrices(post: { id: unknown; airportCode?: string | null }): Promise<BlogPriceSnapshot | null> {
  return priceBarArm(post.id) === "price" ? getBlogPriceSnapshot(post.airportCode) : null;
}
