import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const searchParkingMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/reslab/search", () => ({
  searchParking: searchParkingMock,
  isLocationBackoffError: () => false,
  SearchDateError: class SearchDateError extends Error {},
}));
vi.mock("@/lib/sentry", () => ({ captureAPIError: vi.fn() }));

import { POST, GET } from "../route";
import { __resetAiAppRateLimitForTests } from "@/lib/attribution/limiter";

function req(body: unknown, ip = "1.2.3.4"): NextRequest {
  return new NextRequest("https://www.triplypro.com/api/mcp/chatgpt", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
const ctx = (client: string) => ({ params: Promise.resolve({ client }) });
const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

beforeEach(() => {
  __resetAiAppRateLimitForTests();
  searchParkingMock.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/mcp/[client]", () => {
  it("answers on /chatgpt and /claude only", async () => {
    expect((await POST(req(ping), ctx("chatgpt"))).status).toBe(200);
    expect((await POST(req(ping), ctx("claude"))).status).toBe(200);
    expect((await POST(req(ping), ctx("gemini"))).status).toBe(404);
  });

  it("returns JSON-RPC as uncached JSON", async () => {
    const res = await POST(req(ping), ctx("chatgpt"));
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("a notification gets 202 with no body", async () => {
    const res = await POST(req({ jsonrpc: "2.0", method: "notifications/initialized" }), ctx("chatgpt"));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("rejects bad JSON, batches and oversized bodies", async () => {
    expect((await POST(req("{not json"), ctx("chatgpt"))).status).toBe(400);
    expect((await POST(req([ping, ping]), ctx("chatgpt"))).status).toBe(400);
    expect((await POST(req("x".repeat(70_000)), ctx("chatgpt"))).status).toBe(413);
    // Counted in bytes: 30,000 three-byte characters.
    expect((await POST(req("€".repeat(30_000)), ctx("chatgpt"))).status).toBe(413);
    expect(searchParkingMock).not.toHaveBeenCalled();
  });

  it("refuses a declared oversize without reading the body", async () => {
    const big = req(ping);
    big.headers.set("content-length", "5000000");
    expect((await POST(big, ctx("chatgpt"))).status).toBe(413);
    expect(big.bodyUsed).toBe(false);
  });

  it("stops reading an undeclared body once it is too large", async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 1000) return controller.close();
        sent++;
        controller.enqueue(new Uint8Array(16 * 1024).fill(120));
      },
    });
    const big = new NextRequest("https://www.triplypro.com/api/mcp/chatgpt", { method: "POST", body, duplex: "half" });
    expect((await POST(big, ctx("chatgpt"))).status).toBe(413);
    expect(sent).toBeLessThan(10);
  });

  it("is off with its own switch, and the chat's switch leaves it on", async () => {
    vi.stubEnv("NEXT_PUBLIC_AI_CHAT_ENABLED", "false");
    expect((await POST(req(ping), ctx("chatgpt"))).status).toBe(200);
    vi.stubEnv("AI_APP_ENABLED", "false");
    expect((await POST(req(ping), ctx("chatgpt"))).status).toBe(503);
  });

  it("rate-limits per IP with Retry-After; another IP is unaffected", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 120; i++) expect((await POST(req(ping), ctx("chatgpt"))).status).toBe(200);
    const limited = await POST(req(ping), ctx("chatgpt"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await POST(req(ping, "5.6.7.8"), ctx("chatgpt"))).status).toBe(200);
  });
});

describe("GET /api/mcp/[client]", () => {
  it("is 405: no server stream", () => {
    const res = GET();
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });
});
