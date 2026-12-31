/**
 * POST /api/mcp/chatgpt and /api/mcp/claude: Triply's app inside ChatGPT and
 * Claude (an MCP server; the logic and its rules are in src/lib/ai-app/mcp.ts).
 *
 * The path names the assistant the URL was registered in, only so the booking
 * links credit it. Public and read-only: no sign-in, no cookies, no customer
 * data; it answers with live lots and links to triplypro.com, where the
 * customer books and pays.
 *
 * Off with AI_APP_ENABLED=false (src/lib/ai/flag.ts), separate from the site chat's switch.
 */
import { NextRequest } from "next/server";
import { isAiAppEnabled } from "@/lib/ai/flag";
import { checkAiAppRateLimit, checkAiAppSearchRateLimit, AI_APP_RATE_LIMIT_WINDOW_SECONDS } from "@/lib/attribution/limiter";
import { clientKey } from "@/lib/http/origin";
import { searchParking } from "@/lib/reslab/search";
import { handleMcpMessage, isAiAppClient, rpcError, RPC, siteUrl } from "@/lib/ai-app/mcp";

// search_parking reaches the same ResLab location sweep as /api/chat and
// /api/search (budgeted at 40s); the ceiling must sit above it so the sweep
// settles and arms its circuit breaker (see the note in api/chat/route.ts).
export const maxDuration = 60;

/** Requests are small JSON-RPC messages; anything bigger is not one. */
const MAX_BODY_BYTES = 64 * 1024;

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };

function rpcResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** The body as text, or null once it passes `max` bytes: read in chunks, so an undeclared large body is never held. */
async function readTextUpTo(request: Request, max: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ client: string }> }) {
  const { client } = await params;
  if (!isAiAppClient(client)) return new Response("Not found", { status: 404 });

  if (!isAiAppEnabled()) {
    return rpcResponse(rpcError(null, RPC.INVALID_REQUEST, "Triply's assistant is turned off right now."), 503);
  }

  const key = clientKey(request);
  if (!checkAiAppRateLimit(key)) {
    console.warn(`ai-app: request budget hit (${client})`);
    return new Response(JSON.stringify(rpcError(null, RPC.INVALID_REQUEST, "Too many requests")), {
      status: 429,
      headers: { ...JSON_HEADERS, "Retry-After": String(AI_APP_RATE_LIMIT_WINDOW_SECONDS) },
    });
  }

  const tooLarge = () => rpcResponse(rpcError(null, RPC.INVALID_REQUEST, "Request too large"), 413);
  // Refuse by the declared size before reading; a body without one is measured as it arrives.
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return tooLarge();
  const text = await readTextUpTo(request, MAX_BODY_BYTES);
  if (text === null) return tooLarge();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return rpcResponse(rpcError(null, RPC.PARSE_ERROR, "Parse error"), 400);
  }
  // MCP 2025-06-18 dropped JSON-RPC batches; one message per request.
  if (Array.isArray(body)) {
    return rpcResponse(rpcError(null, RPC.INVALID_REQUEST, "Batch requests are not supported"), 400);
  }

  const response = await handleMcpMessage(body, client, {
    search: searchParking,
    siteUrl: siteUrl(),
    searchAllowed: () => checkAiAppSearchRateLimit(key),
  });
  // A notification (or a client's response) gets 202 and no body, per the spec.
  if (response === null) return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
  return rpcResponse(response);
}

/** No server-to-client stream and no sessions: the spec's answer is 405. */
export function GET() {
  return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
}

export function DELETE() {
  return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
}
