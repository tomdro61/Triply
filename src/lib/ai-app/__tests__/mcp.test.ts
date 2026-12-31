import { describe, it, expect, vi, beforeEach } from "vitest";

const SearchDateErrorStub = vi.hoisted(
  () =>
    class SearchDateError extends Error {
      constructor(public readonly code: "checkin_in_past" | "same_day_too_late") {
        super(`date error: ${code}`);
      }
    }
);
const isBackoffMock = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/lib/reslab/search", () => ({
  searchParking: vi.fn(),
  isLocationBackoffError: isBackoffMock,
  SearchDateError: SearchDateErrorStub,
}));
const captureAPIErrorMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/sentry", () => ({ captureAPIError: captureAPIErrorMock }));

import { handleMcpMessage, bookingUrl, TOOLS, MAX_LOTS, type AiAppDeps } from "../mcp";
import type { searchParking } from "@/lib/reslab/search";
import type { UnifiedLot } from "@/types/lot";

type SearchFn = typeof searchParking;

function lot(over: Partial<UnifiedLot> = {}): UnifiedLot {
  return {
    name: "Lot A",
    slug: "lot-a",
    source: "reslab",
    distanceFromAirport: 1.26,
    amenities: [{ displayName: "Shuttle" }, { displayName: "24/7" }],
    shuttleInfo: { summary: "Free shuttle every 10 min", details: "" },
    pricing: { grandTotal: 60, subtotal: 50, feesTotal: 0, taxTotal: 10, numberOfDays: 7, minPrice: 7 },
    ...over,
  } as unknown as UnifiedLot;
}

function deps(search: SearchFn, searchAllowed = () => true): AiAppDeps {
  return { search, siteUrl: "https://www.triplypro.com", searchAllowed };
}

function okSearch(results: UnifiedLot[], extra: Record<string, unknown> = {}): SearchFn {
  return vi.fn(async () => ({ checkin: "2027-01-06", checkout: "2027-01-13", checkinTime: "10:00 AM", checkoutTime: "2:00 PM", results, total: results.length, ...extra })) as unknown as SearchFn;
}

const call = (args: Record<string, unknown>, id: number | string = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "search_parking", arguments: args },
});

const GOOD = { airport: "ewr", checkin: "2027-01-06", checkout: "2027-01-13" };

type ToolResult = { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
/** The `result` of a JSON-RPC success, failing the test on an error or null. */
function rpcResult<T>(res: unknown): T {
  expect(res).toHaveProperty("result");
  return (res as { result: T }).result;
}
function result(res: unknown): ToolResult {
  expect(res).toHaveProperty("result");
  return (res as { result: ToolResult }).result;
}

beforeEach(() => {
  captureAPIErrorMock.mockClear();
  isBackoffMock.mockReset().mockReturnValue(false);
});

describe("protocol", () => {
  const noSearch = deps(vi.fn() as unknown as SearchFn);

  it("initialize echoes a supported protocol version and declares tools", async () => {
    const res = await handleMcpMessage(
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      "chatgpt",
      noSearch
    );
    const r = rpcResult<Record<string, unknown>>(res);
    expect(r.protocolVersion).toBe("2025-03-26");
    expect(r.capabilities).toEqual({ tools: { listChanged: false } });
  });

  it("initialize answers an unknown version with our newest", async () => {
    const res = await handleMcpMessage(
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      "claude",
      noSearch
    );
    expect(rpcResult<{ protocolVersion: string }>(res).protocolVersion).toBe("2025-06-18");
  });

  it("notifications and client replies get no response", async () => {
    expect(await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, "chatgpt", noSearch)).toBeNull();
    expect(await handleMcpMessage({ jsonrpc: "2.0", id: 5, result: {} }, "chatgpt", noSearch)).toBeNull();
  });

  it("rejects malformed messages and unknown methods/tools with JSON-RPC errors", async () => {
    expect(await handleMcpMessage({ id: 3, method: "ping" }, "chatgpt", noSearch)).toMatchObject({ id: 3, error: { code: -32600 } });
    expect(await handleMcpMessage("nope", "chatgpt", noSearch)).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await handleMcpMessage({ jsonrpc: "2.0", id: 4, method: "resources/list" }, "chatgpt", noSearch)).toMatchObject({
      error: { code: -32601 },
    });
    expect(
      await handleMcpMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "delete_everything" } }, "chatgpt", noSearch)
    ).toMatchObject({ error: { code: -32602 } });
  });

  it("ping answers empty", async () => {
    expect(await handleMcpMessage({ jsonrpc: "2.0", id: "p", method: "ping" }, "chatgpt", noSearch)).toEqual({
      jsonrpc: "2.0",
      id: "p",
      result: {},
    });
  });

  it("lists both tools, each marked read-only (ChatGPT app review requires the hints)", async () => {
    const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "chatgpt", noSearch);
    const tools = rpcResult<{ tools: typeof TOOLS }>(res).tools;
    expect(tools.map((t) => t.name)).toEqual(["list_airports", "search_parking"]);
    for (const t of tools) {
      expect(t.annotations).toMatchObject({ title: t.title, readOnlyHint: true, destructiveHint: false, openWorldHint: false });
      expect(t.outputSchema.type).toBe("object");
    }
  });

  it("list_airports returns codes from the airport config", async () => {
    const r = result(
      await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_airports" } }, "chatgpt", noSearch)
    );
    const airports = (r.structuredContent as { airports: { code: string }[] }).airports;
    expect(airports.length).toBeGreaterThan(20);
    expect(airports.map((a) => a.code)).toContain("EWR");
  });
});

describe("search_parking", () => {
  it("passes the dates through to the shared search, tagged as the AI surface", async () => {
    const search = okSearch([lot()]);
    await handleMcpMessage(call({ ...GOOD, checkinTime: "9:30 AM" }), "chatgpt", deps(search));
    expect(search).toHaveBeenCalledWith({
      airport: "EWR",
      checkin: "2027-01-06",
      checkout: "2027-01-13",
      checkinTime: "9:30 AM",
      checkoutTime: undefined,
      source: "chat",
    });
  });

  it("returns the all-in total (grand total + our service fee), per day, distance and a tagged booking link", async () => {
    const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot()]))));
    const lots = (r.structuredContent as { lots: Record<string, unknown>[] }).lots;
    // 60 grand total + max($5.95, 6% of 50) = 65.95; 65.95 / 7 days = 9.42
    expect(lots[0]).toMatchObject({
      name: "Lot A",
      totalPrice: "$65.95",
      perDay: "$9.42",
      days: 7,
      distanceMiles: 1.3,
      shuttle: "Free shuttle every 10 min",
      bookable: true,
      payAtLot: false,
    });
    const url = new URL(lots[0].bookingUrl as string);
    expect(url.origin + url.pathname).toBe("https://www.triplypro.com/new-york-ewr/airport-parking/lot-a");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      checkin: "2027-01-06",
      checkout: "2027-01-13",
      utm_source: "chatgpt",
      utm_medium: "ai-app",
      utm_campaign: "triply-ai-app",
    });
    expect(r.content[0].text).toContain("$65.95 total");
    // The priced times are stated, since other times can change the total.
    expect(r.content[0].text).toContain("drop-off 10:00 AM and pick-up 2:00 PM");
    expect(r.content[0].text).toContain("extra at the lot for an oversized vehicle");
    expect(r.structuredContent).toMatchObject({ checkinTime: "10:00 AM", checkoutTime: "2:00 PM" });
    expect(r.content[0].text).toContain(lots[0].bookingUrl as string);
    expect(r.isError).toBeUndefined();
  });

  it("labels a converted (Canadian) lot's prices US$", async () => {
    const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot({ fxRateId: "fx1" })]))));
    expect((r.structuredContent as { lots: Record<string, unknown>[] }).lots[0]).toMatchObject({
      totalPrice: "US$65.95",
      perDay: "US$9.42",
    });
  });

  it("says when part of the total is paid at the lot, and part online", async () => {
    const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot({ dueAtLocation: true })]))));
    expect((r.structuredContent as { lots: Record<string, unknown>[] }).lots[0].payAtLot).toBe(true);
    expect(r.content[0].text).toContain("part paid online when booking, the rest at the lot");
  });

  it("credits Claude when called through the Claude URL", async () => {
    const r = result(await handleMcpMessage(call(GOOD), "claude", deps(okSearch([lot()]))));
    const url = (r.structuredContent as { lots: { bookingUrl: string }[] }).lots[0].bookingUrl;
    expect(new URL(url).searchParams.get("utm_source")).toBe("claude");
  });

  it("never gives a booking link for a direct lot whose checkout is not open", async () => {
    const r = result(
      await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot({ source: "direct", checkoutOpen: false })])))
    );
    const l = (r.structuredContent as { lots: Record<string, unknown>[] }).lots[0];
    expect(l.bookable).toBe(false);
    expect(l).not.toHaveProperty("bookingUrl");
    expect(r.content[0].text).not.toContain("airport-parking");
  });

  it("never gives a booking link for a stay under the lot's minimum", async () => {
    const short = async (minimumBookingDays: number) => {
      const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot({ source: "direct", checkoutOpen: true, minimumBookingDays })]))));
      return (r.structuredContent as { lots: Record<string, unknown>[] }).lots[0];
    };
    const l = await short(8); // the search is 7 days
    expect(l.bookable).toBe(false);
    expect(l).not.toHaveProperty("bookingUrl");
    expect(l.note).toContain("8 days or more");
    expect((await short(7)).bookable).toBe(true);
  });

  it("drops lots with no price and caps the list", async () => {
    const many = Array.from({ length: MAX_LOTS + 4 }, (_, i) => lot({ name: `L${i}`, slug: `l${i}` }));
    const r = result(
      await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot({ name: "NoPrice", pricing: undefined }), ...many])))
    );
    const lots = (r.structuredContent as { lots: { name: string }[] }).lots;
    expect(lots).toHaveLength(MAX_LOTS);
    expect(lots.map((l) => l.name)).not.toContain("NoPrice");
  });

  it("says so when nothing is bookable, and passes on closed-for-today", async () => {
    const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([], { closedForToday: true }))));
    expect(r.content[0].text).toMatch(/rest of today/);
    const r2 = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([]))));
    expect(r2.content[0].text).toMatch(/No lots near EWR/);
    // Both notes reach the text when nothing came back, not just the first.
    const r3 = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([], { closedForToday: true, degraded: true }))));
    expect(r3.content[0].text).toMatch(/rest of today/);
    expect(r3.content[0].text).toMatch(/Partial results/);
  });

  it("flags a partial list (degraded or ResLab down) instead of presenting it as complete", async () => {
    for (const flag of [{ degraded: true }, { reslabUnavailable: true }, { directUnavailable: true }]) {
      const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot()], flag))));
      expect(r.content[0].text).toMatch(/Partial results/);
      expect((r.structuredContent as { notes: string[] }).notes).toHaveLength(1);
    }
    const full = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(okSearch([lot()]))));
    expect(full.content[0].text).not.toMatch(/Partial results/);
  });

  it("rejects bad input without searching", async () => {
    for (const bad of [
      { airport: "EWR", checkin: "Jan 6", checkout: "2027-01-13" },
      { airport: "NEWARK", checkin: "2027-01-06", checkout: "2027-01-13" },
      { ...GOOD, checkinTime: "25:00" },
      { ...GOOD, checkinTime: "10:15 AM" }, // the lot page only offers :00 and :30
      { ...GOOD, checkin: "2027-02-30" }, // not a real date
      { ...GOOD, checkout: "2027-13-01" },
      { ...GOOD, extra: "x" },
      {},
    ]) {
      const search = okSearch([lot()]);
      const r = result(await handleMcpMessage(call(bad), "chatgpt", deps(search)));
      expect(r.isError).toBe(true);
      expect(search).not.toHaveBeenCalled();
    }
  });

  it("refuses an airport we don't sell", async () => {
    const search = okSearch([lot()]);
    const r = result(await handleMcpMessage(call({ ...GOOD, airport: "ZZZ" }), "chatgpt", deps(search)));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/list_airports/);
    expect(search).not.toHaveBeenCalled();
  });

  it("date mistakes come back as tool errors and never page ops", async () => {
    const reversed = vi.fn(async () => {
      throw new Error("Invalid date range: check-out 2027-01-01 is before check-in 2027-01-06");
    }) as unknown as SearchFn;
    const past = vi.fn(async () => {
      throw new SearchDateErrorStub("checkin_in_past");
    }) as unknown as SearchFn;
    expect(result(await handleMcpMessage(call(GOOD), "chatgpt", deps(reversed))).content[0].text).toMatch(/before the drop-off/);
    expect(result(await handleMcpMessage(call(GOOD), "chatgpt", deps(past))).content[0].text).toMatch(/already passed/);
    const tooLate = vi.fn(async () => {
      throw new SearchDateErrorStub("same_day_too_late");
    }) as unknown as SearchFn;
    expect(result(await handleMcpMessage(call(GOOD), "chatgpt", deps(tooLate))).content[0].text).toMatch(/too late today/);
    expect(captureAPIErrorMock).not.toHaveBeenCalled();
  });

  it("an outage is reported to Sentry and the customer is pointed to the site", async () => {
    const boom = vi.fn(async () => {
      throw new Error("ResLab 502");
    }) as unknown as SearchFn;
    const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(boom)));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("https://www.triplypro.com/search");
    expect(captureAPIErrorMock).toHaveBeenCalledTimes(1);
  });

  it("the location circuit breaker is not re-reported (it reports itself)", async () => {
    isBackoffMock.mockReturnValue(true);
    const breaker = vi.fn(async () => {
      throw new Error("backoff");
    }) as unknown as SearchFn;
    await handleMcpMessage(call(GOOD), "chatgpt", deps(breaker));
    expect(captureAPIErrorMock).not.toHaveBeenCalled();
  });
});

describe("search budget", () => {
  it("refuses a search over budget without calling ResLab, and says so in the logs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const search = okSearch([lot()]);
    const r = result(await handleMcpMessage(call(GOOD), "chatgpt", deps(search, () => false)));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/busy/);
    expect(search).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("search budget hit"));
    warn.mockRestore();
  });

  it("an airport we don't sell never spends the budget", async () => {
    const allowed = vi.fn(() => true);
    const search = okSearch([]);
    const r = result(await handleMcpMessage(call({ ...GOOD, airport: "XXX" }), "chatgpt", deps(search, allowed)));
    expect(r.content[0].text).toContain("doesn't sell parking at XXX");
    expect(allowed).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("a bad request never spends the budget", async () => {
    const allowed = vi.fn(() => true);
    await handleMcpMessage(call({ airport: "EWR" }), "chatgpt", deps(okSearch([lot()]), allowed));
    expect(allowed).not.toHaveBeenCalled();
  });
});

describe("bookingUrl", () => {
  it("carries times when given and escapes the lot slug", () => {
    const u = new URL(
      bookingUrl("https://x.test", "newark-ewr", "a b", { checkin: "2027-01-06", checkout: "2027-01-07", checkinTime: "10:00 AM", checkoutTime: "2:00 PM" }, "claude")
    );
    expect(u.pathname).toBe("/newark-ewr/airport-parking/a%20b");
    expect(u.searchParams.get("checkinTime")).toBe("10:00 AM");
    expect(u.searchParams.get("checkoutTime")).toBe("2:00 PM");
  });
});
