/**
 * Triply inside ChatGPT and Claude: a Model Context Protocol (MCP) server.
 *
 * ChatGPT ("apps in ChatGPT") and Claude ("connectors") both call a remote MCP
 * server over HTTP. This file is the protocol logic, kept free of Next.js so it
 * is unit-tested directly; src/app/api/mcp/[client]/route.ts is the thin HTTP
 * shell around it.
 *
 * What the assistant can do here, and nothing else:
 *   - list_airports: the airports we sell parking at.
 *   - search_parking: live lots and all-in prices for one airport and dates
 *     (the same searchParking the site's own chat uses), each with a link that
 *     opens the lot page on triplypro.com with the dates filled in.
 * Read-only. No sign-in, no customer data, no payment: the customer always
 * books and pays on our site. Stateless: every request stands alone, so no
 * session store and nothing to clean up on a cold start.
 *
 * Transport: MCP "Streamable HTTP" with plain JSON responses (the spec lets a
 * server answer a POST with application/json instead of opening an SSE stream).
 */

import { z } from "zod";
import { enabledAirports } from "@/config/airports";
import { searchParking, isLocationBackoffError, SearchDateError } from "@/lib/reslab/search";
import { customerTotalFromPricing, customerPerDayFromPricing } from "@/lib/utils/service-fee";
import { money, isUsdLabelled } from "@/lib/fx/usd-label";
import { captureAPIError } from "@/lib/sentry";
import { siteConfig } from "@/config/site";
import { isRealDate } from "@/lib/availability/log";
import type { UnifiedLot } from "@/types/lot";

/** Which assistant the server was registered in: a path segment, so the link it
 *  hands out credits the right one (src/lib/attribution/source.ts reads
 *  utm_source=chatgpt as ChatGPT and utm_source=claude as another AI). */
export const AI_APP_CLIENTS = ["chatgpt", "claude"] as const;
export type AiAppClient = (typeof AI_APP_CLIENTS)[number];
export function isAiAppClient(x: string): x is AiAppClient {
  return (AI_APP_CLIENTS as readonly string[]).includes(x);
}

/** Protocol versions we answer to, newest first. A client asking for another
 *  one gets our newest, which the spec allows; it then decides. */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

const SERVER_INFO = { name: "triply-parking", title: "Triply Airport Parking", version: "1.0.0" };

/** At most this many lots per answer: enough to compare, short enough to read. */
export const MAX_LOTS = 8;

const INSTRUCTIONS =
  "Triply (triplypro.com) sells off-airport parking at US and Canadian airports. " +
  "Use search_parking when someone asks about parking at an airport for specific dates; ask for the dates if they did not give them. " +
  "Prices are live totals for the stay including taxes and fees, priced at the drop-off and pick-up times shown, and can change until booked. " +
  "Always give the customer the lot's bookingUrl: they choose times and book on triplypro.com, never in this chat. For a lot marked payAtLot, part of the total is charged online when booking and the rest is paid at the lot; checkout shows both amounts.";

// ── JSON-RPC ────────────────────────────────────────────────────────────────

export type JsonRpcId = string | number;

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: Record<string, unknown>;
}
export interface JsonRpcError {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: { code: number; message: string };
}
export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
} as const;

const messageSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

function ok(id: JsonRpcId, result: Record<string, unknown>): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}
export function rpcError(id: JsonRpcId | null, code: number, message: string): JsonRpcError {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// ── Tools ───────────────────────────────────────────────────────────────────

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// Only the half-hour slots the lot page's time pickers offer: any other time
// would price here but land the customer on blank pickers and a new price.
const TIME_12H = /^(1[0-2]|[1-9]):(00|30) (AM|PM)$/;
const realDate = z.string().regex(ISO_DATE).refine(isRealDate);

const searchArgsSchema = z
  .object({
    airport: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
    checkin: realDate,
    checkout: realDate,
    checkinTime: z.string().regex(TIME_12H).optional(),
    checkoutTime: z.string().regex(TIME_12H).optional(),
  })
  .strict();

/** Annotations ChatGPT's app review requires on every tool (title repeated for
 *  clients on protocol 2025-03-26, which only read annotations.title). */
const readOnly = (title: string) => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
});

/** OpenAI's Apps SDK asks for an outputSchema on any tool returning
 *  structuredContent; results must conform, so optional fields stay optional. */
const LOT_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    totalPrice: { type: "string" },
    perDay: { type: "string" },
    days: { type: ["number", "null"] },
    distanceMiles: { type: ["number", "null"] },
    shuttle: { type: ["string", "null"] },
    amenities: { type: "array", items: { type: "string" } },
    rating: { type: "number" },
    bookable: { type: "boolean" },
    payAtLot: { type: "boolean" },
    bookingUrl: { type: "string" },
    note: { type: "string" },
  },
  required: ["name", "totalPrice", "days", "distanceMiles", "shuttle", "amenities", "bookable", "payAtLot"],
} as const;

export const TOOLS = [
  {
    name: "list_airports",
    title: "List airports",
    description:
      "List the airports Triply sells parking at, with their 3-letter codes. Use it to find an airport's code, or to check whether Triply covers an airport.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        airports: {
          type: "array",
          items: {
            type: "object",
            properties: { code: { type: "string" }, name: { type: "string" }, city: { type: "string" }, state: { type: "string" } },
            required: ["code", "name", "city", "state"],
          },
        },
      },
      required: ["airports"],
    },
    annotations: readOnly("List airports"),
  },
  {
    name: "search_parking",
    title: "Search airport parking",
    description:
      "Find bookable off-airport parking lots near one airport for specific dates, with live total prices (taxes and fees included), distance and shuttle details, " +
      "and a bookingUrl per lot that opens that lot on triplypro.com with the dates filled in. Use it whenever someone asks where to park at an airport or what parking costs.",
    inputSchema: {
      type: "object",
      properties: {
        airport: { type: "string", description: "3-letter airport code, e.g. EWR, JFK, MCO. Call list_airports if unsure." },
        checkin: { type: "string", description: "Drop-off date, YYYY-MM-DD." },
        checkout: { type: "string", description: "Pick-up date, YYYY-MM-DD." },
        checkinTime: { type: "string", description: 'Drop-off time on the hour or half hour, like "10:00 AM" or "6:30 AM". Omit unless the customer gave one.' },
        checkoutTime: { type: "string", description: 'Pick-up time on the hour or half hour, like "2:00 PM". Omit unless the customer gave one.' },
      },
      required: ["airport", "checkin", "checkout"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        airport: { type: "object", properties: { code: { type: "string" }, name: { type: "string" } }, required: ["code", "name"] },
        checkin: { type: "string" },
        checkout: { type: "string" },
        checkinTime: { type: "string" },
        checkoutTime: { type: "string" },
        lots: { type: "array", items: LOT_SCHEMA },
        notes: { type: "array", items: { type: "string" } },
        pricesNote: { type: "string" },
      },
      required: ["airport", "checkin", "checkout", "checkinTime", "checkoutTime", "lots", "pricesNote"],
    },
    annotations: readOnly("Search airport parking"),
  },
] as const;

export interface AiAppDeps {
  search: typeof searchParking;
  /** Origin for the links we hand out, no trailing slash. */
  siteUrl: string;
  /** The per-caller search budget (each search prices every lot at the
   *  airport); false = refuse this search. */
  searchAllowed: () => boolean;
}

/** The site's own origin (siteConfig.url), without a trailing slash. */
export function siteUrl(): string {
  return siteConfig.url.replace(/\/$/, "");
}

/** The lot page with dates (and times, if given) filled in, tagged so the
 *  booking is credited to the assistant and to this app, not the blog. */
export function bookingUrl(
  siteUrl: string,
  airportSlug: string,
  lotSlug: string,
  q: { checkin: string; checkout: string; checkinTime?: string; checkoutTime?: string },
  client: AiAppClient
): string {
  const params = new URLSearchParams({ checkin: q.checkin, checkout: q.checkout });
  if (q.checkinTime) params.set("checkinTime", q.checkinTime);
  if (q.checkoutTime) params.set("checkoutTime", q.checkoutTime);
  params.set("utm_source", client);
  params.set("utm_medium", "ai-app");
  params.set("utm_campaign", "triply-ai-app");
  return `${siteUrl}/${airportSlug}/airport-parking/${encodeURIComponent(lotSlug)}?${params.toString()}`;
}

function toolText(text: string, structured?: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text", text }],
    ...(structured ? { structuredContent: structured } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function listAirports() {
  const list = enabledAirports.map((a) => ({ code: a.code, name: a.name, city: a.city, state: a.state }));
  const text = list.map((a) => `${a.code}: ${a.name} (${a.city}, ${a.state})`).join("\n");
  return toolText(text, { airports: list });
}

/** One lot as the assistant sees it. Null when it has no price we can show. */
function lotSummary(lot: UnifiedLot, url: string) {
  const usd = isUsdLabelled(lot);
  const total = customerTotalFromPricing(lot.pricing);
  if (total === null) return null;
  const perDay = customerPerDayFromPricing(lot.pricing);
  // A direct lot is listed before its online checkout opens (lot.checkoutOpen,
  // set server-side); never send a customer to a Reserve button that is off.
  const checkoutClosed = lot.source === "direct" && !lot.checkoutOpen;
  // Reserve is also off for a stay under the lot's minimum (booking-widget.tsx).
  const days = lot.pricing?.numberOfDays ?? null;
  const minDays = lot.minimumBookingDays ?? 0;
  const tooShort = days !== null && days < minDays;
  const bookable = !checkoutClosed && !tooShort;
  return {
    name: lot.name,
    totalPrice: money(total, usd),
    ...(perDay !== null ? { perDay: money(perDay, usd) } : {}),
    days,
    distanceMiles: lot.distanceFromAirport !== undefined ? Number(lot.distanceFromAirport.toFixed(1)) : null,
    shuttle: lot.shuttleInfo?.summary ?? null,
    amenities: lot.amenities.slice(0, 5).map((a) => a.displayName),
    ...(lot.rating !== undefined ? { rating: lot.rating } : {}),
    bookable,
    // The site shows these lots as "Pay at Location" (lot-card.tsx). Our service fee is still charged online.
    payAtLot: lot.dueAtLocation === true,
    ...(bookable ? { bookingUrl: url }
      : {
          note: checkoutClosed
            ? "Online booking for this lot opens soon; it cannot be reserved yet."
            : `This lot takes stays of ${minDays} days or more; these dates are too short to reserve.`,
        }),
  };
}

async function searchTool(args: unknown, client: AiAppClient, deps: AiAppDeps) {
  const parsed = searchArgsSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return toolText(
      'I need an airport code (like EWR) and both dates as YYYY-MM-DD; times, if given, look like "10:00 AM".',
      undefined,
      true
    );
  }
  const q = parsed.data;
  // Before the budget: an airport we don't sell costs no search, and must not use up a shared IP's allowance.
  const airport = enabledAirports.find((a) => a.code === q.airport);
  if (!airport) {
    return toolText(`Triply doesn't sell parking at ${q.airport}. Call list_airports for the airports we cover.`, undefined, true);
  }
  if (!deps.searchAllowed()) {
    // Visible in the logs: the assistants call from shared server IPs, so a
    // limit hit here may be real customers being turned away.
    console.warn(`ai-app: search budget hit (${client})`);
    return toolText("Triply's search is busy right now. Please try again in a minute.", undefined, true);
  }

  try {
    const result = await deps.search({
      airport: airport.code,
      checkin: q.checkin,
      checkout: q.checkout,
      checkinTime: q.checkinTime,
      checkoutTime: q.checkoutTime,
      // The AI-assistant surface. A separate "ai-app" tag needs a migration
      // (availability_log / search_events CHECK); bookings are told apart by
      // the link's utm tags instead.
      source: "chat",
    });

    const lots = result.results
      .map((lot) => lotSummary(lot, bookingUrl(deps.siteUrl, airport.slug, lot.slug, q, client)))
      .filter((l): l is NonNullable<typeof l> => l !== null)
      .slice(0, MAX_LOTS);

    const notes: string[] = [];
    if (result.closedForToday) notes.push("No lot here can take a booking for the rest of today; suggest a drop-off tomorrow.");
    // A partial answer is never presented as the whole market (review lesson 5);
    // directUnavailable is deliberately kept out of `degraded` (search.ts).
    if (result.reslabUnavailable || result.degraded || result.directUnavailable) {
      notes.push("Partial results: some lots could not be checked just now, so the list may be missing some. Suggest trying again shortly.");
    }

    // When the customer gave no times, searchParking prices a default window
    // (pricing only: the customer picks real times on the lot page before
    // booking, so the default never reaches a booking). Say which times were
    // priced, because a different drop-off or pick-up can change the total.
    const structured = {
      airport: { code: airport.code, name: airport.name },
      checkin: result.checkin,
      checkout: result.checkout,
      checkinTime: result.checkinTime,
      checkoutTime: result.checkoutTime,
      lots,
      ...(notes.length ? { notes } : {}),
      pricesNote:
        `Totals include taxes and fees, priced for drop-off ${result.checkinTime} and pick-up ${result.checkoutTime} ` +
        "(for a drop-off today, a lot that can't take that time is priced at its earliest open time); " +
        "other times can change the price, and prices can change until booked. " +
        "Some lots charge extra at the lot for an oversized vehicle. Book on triplypro.com.",
    };

    if (lots.length === 0) {
      const text = notes.length ? notes.join("\n") : `No lots near ${airport.code} are bookable for ${q.checkin} to ${q.checkout}. Suggest other dates.`;
      return toolText(text, structured);
    }
    const lines = lots.map(
      (l, i) =>
        `${i + 1}. ${l.name}: ${l.totalPrice} total` +
        (l.distanceMiles !== null ? `, ${l.distanceMiles} mi` : "") +
        (l.shuttle ? `, ${l.shuttle}` : "") +
        (l.payAtLot ? ", part paid online when booking, the rest at the lot" : "") +
        ("bookingUrl" in l ? ` — book: ${l.bookingUrl}` : ` — ${l.note}`)
    );
    const text =
      `Parking near ${airport.name} (${airport.code}), ${result.checkin} to ${result.checkout}:\n` +
      lines.join("\n") +
      (notes.length ? `\n${notes.join("\n")}` : "") +
      `\n${structured.pricesNote}`;
    return toolText(text, structured);
  } catch (err) {
    // Same split as the site's chat (src/app/api/chat/route.ts): bad dates are
    // the caller's to fix and never page ops; anything else is reported.
    if (err instanceof Error && err.message.startsWith("Invalid date range") && err.message.includes("is before check-in")) {
      return toolText("The pick-up date is before the drop-off date. Please confirm the dates.", undefined, true);
    }
    if (err instanceof SearchDateError) {
      return toolText(
        err.code === "same_day_too_late"
          ? "It's too late today to book parking at this airport. Suggest a drop-off tomorrow."
          : "That drop-off date has already passed at this airport. Please confirm the dates.",
        undefined,
        true
      );
    }
    if (!isLocationBackoffError(err)) {
      captureAPIError(err instanceof Error ? err : new Error(String(err)), { endpoint: "/api/mcp", method: "POST" });
    }
    return toolText(
      `I couldn't search right now. The customer can search at ${deps.siteUrl}/search.`,
      undefined,
      true
    );
  }
}

// ── Dispatcher ──────────────────────────────────────────────────────────────

/**
 * Handle one JSON-RPC message. Returns the response to send, or null for a
 * notification (no id), which gets HTTP 202 and no body.
 */
export async function handleMcpMessage(
  raw: unknown,
  client: AiAppClient,
  deps: AiAppDeps
): Promise<JsonRpcResponse | null> {
  // A client's reply to a server request (we never send one) is acknowledged with 202, like a notification.
  if (raw && typeof raw === "object" && !("method" in raw) && ("result" in raw || "error" in raw)) return null;
  const parsed = messageSchema.safeParse(raw);
  if (!parsed.success) {
    const id =
      raw && typeof raw === "object" && "id" in raw && (typeof raw.id === "string" || typeof raw.id === "number")
        ? raw.id
        : null;
    return rpcError(id, RPC.INVALID_REQUEST, "Invalid JSON-RPC request");
  }
  const { id, method, params } = parsed.data;
  if (id === undefined) return null; // notification, e.g. notifications/initialized

  switch (method) {
    case "initialize": {
      const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
        ? asked
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      if (name === "list_airports") return ok(id, listAirports());
      if (name === "search_parking") return ok(id, await searchTool(params?.arguments, client, deps));
      return rpcError(id, RPC.INVALID_PARAMS, `Unknown tool: ${String(name)}`);
    }
    default:
      return rpcError(id, RPC.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}
