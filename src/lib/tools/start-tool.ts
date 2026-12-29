import { TOOL_SOURCE_URL } from "./runtime";
import type { ToolDataBlock } from "./types";

function isDataBlock(b: unknown): b is ToolDataBlock {
  return (
    typeof b === "object" &&
    b !== null &&
    "id" in b &&
    typeof b.id === "string" &&
    "type" in b &&
    b.type === "application/json" &&
    "text" in b &&
    typeof b.text === "string"
  );
}

/**
 * The page and its data.json come from different deploys (a tab left open across one, or the router's
 * cache). A refresh fixes it, so it is reported as a warning, not an error.
 */
export class ToolDataVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolDataVersionError";
  }
}

/**
 * Whether an error event came from the tool's own script, which runs under the name TOOL_SOURCE_URL.
 * The event's address alone isn't enough: Sentry wraps every listener and timer, catches the error and
 * throws it again from its own file, so the address is Sentry's and only the stack still names the tool.
 * Safari's stack has the page's address instead of the name, and is not matched: injected scripts in
 * iOS in-app browsers carry that address too, and a false "out of date" note is worse than none.
 */
export function isToolScriptError(filename: unknown, error: unknown): boolean {
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  return (typeof filename === "string" && filename.includes(TOOL_SOURCE_URL)) || stack.includes(TOOL_SOURCE_URL);
}

/** The tool's data blocks, or a thrown reason. */
function readPayload(v: unknown, dataVersion: string): ToolDataBlock[] {
  if (typeof v !== "object" || v === null || !("version" in v) || !("data" in v)) throw new Error("data.json has an unexpected shape");
  if (!Array.isArray(v.data) || !v.data.every(isDataBlock)) throw new Error("data.json has an unexpected shape");
  // A tab left open across a deploy: this page's script may not fit the new build's data.
  if (v.version !== dataVersion) throw new ToolDataVersionError(`data.json is from another build (${String(v.version)}, page ${dataVersion})`);
  return v.data;
}

export interface StartToolOptions {
  slug: string;
  dataVersion: string;
  /** false: no data blocks, so nothing is fetched. */
  hasData: boolean;
  signal: AbortSignal;
  fetchData: (url: string, signal: AbortSignal) => Promise<Response>;
  /** Runs the tool's script; throws if it fails. Returns its clean-up. */
  mount: (data: ToolDataBlock[]) => () => void;
  report: (err: unknown) => void;
  /** Puts the message on the page. Returns a function that removes it. */
  showFailure: () => () => void;
}

const DATA_TIMEOUT_MS = 20_000;

/** A stalled request must end in the message, not in "Loading…" for good. */
async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`data.json took over ${DATA_TIMEOUT_MS / 1000} seconds`)), DATA_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function loadData(o: StartToolOptions): Promise<ToolDataBlock[]> {
  if (!o.hasData) return [];
  const url = `/tools/${encodeURIComponent(o.slug)}/data.json?v=${encodeURIComponent(o.dataVersion)}`;
  let res: Response;
  try {
    res = await o.fetchData(url, o.signal);
  } catch (cause) {
    // Our own words: Sentry's ignoreErrors (instrumentation-client.ts) drops the browser's "Failed to fetch".
    throw new Error(`the tool's data could not be requested (${cause instanceof Error ? cause.name : "unknown"})`);
  }
  if (!res.ok) throw new Error(`data.json ${res.status}`);
  return readPayload(await res.json(), o.dataVersion);
}

/**
 * Fetches a tool's data and runs its script. Any failure is reported and shown,
 * never thrown; leaving the page mid-load is neither. Returns the clean-up.
 */
export async function startTool(o: StartToolOptions): Promise<(() => void) | undefined> {
  try {
    const data = await withTimeout(loadData(o));
    return o.signal.aborted ? undefined : o.mount(data);
  } catch (err) {
    if (o.signal.aborted) return undefined;
    o.report(err);
    return o.showFailure();
  }
}
