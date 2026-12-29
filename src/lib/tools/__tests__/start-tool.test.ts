import { describe, it, expect, vi } from "vitest";
import { TOOL_SOURCE_URL, wrapToolScript } from "../runtime";
import { isToolScriptError, startTool, ToolDataVersionError, type StartToolOptions } from "../start-tool";

const GOOD = { version: "v1", data: [{ id: "d", type: "application/json", text: "[]" }] };
const fail = (err: Error) => () => {
  throw err;
};

function setup(over: Partial<StartToolOptions> = {}, body: unknown = GOOD, status = 200) {
  const abort = new AbortController();
  const dispose = vi.fn();
  const removeNote = vi.fn();
  const fetchData = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const mount = vi.fn(() => dispose);
  const report = vi.fn();
  const showFailure = vi.fn(() => removeNote);
  const o: StartToolOptions = { slug: "tip", dataVersion: "v1", hasData: true, signal: abort.signal, fetchData, mount, report, showFailure, ...over };
  return { o, abort, dispose, removeNote, fetchData, mount, report, showFailure };
}

describe("startTool", () => {
  it("fetches this build's data, runs the script and hands back its clean-up", async () => {
    const t = setup();
    expect(await startTool(t.o)).toBe(t.dispose);
    expect(t.fetchData).toHaveBeenCalledWith("/tools/tip/data.json?v=v1", t.abort.signal);
    expect(t.mount).toHaveBeenCalledWith(GOOD.data);
    expect(t.report).not.toHaveBeenCalled();
    expect(t.showFailure).not.toHaveBeenCalled();
  });

  it("a tool with no data runs without a request", async () => {
    const t = setup({ hasData: false });
    await startTool(t.o);
    expect(t.fetchData).not.toHaveBeenCalled();
    expect(t.mount).toHaveBeenCalledWith([]);
  });

  it.each([
    { name: "a 404", t: setup({}, GOOD, 404), message: "data.json 404" },
    { name: "no version wrapper", t: setup({}, GOOD.data), message: "unexpected shape" },
    { name: "a bad block", t: setup({}, { version: "v1", data: [{ id: 1 }] }), message: "unexpected shape" },
    { name: "another build's data", t: setup({}, { ...GOOD, version: "v0" }), message: "another build" },
    { name: "a script that throws", t: setup({ mount: fail(new Error("boom")) }), message: "boom" },
    // Sentry's ignoreErrors drops "Failed to fetch", so the report must use other words.
    { name: "no network", t: setup({ fetchData: async () => fail(new TypeError("Failed to fetch"))() }), message: "could not be requested (TypeError)" },
  ])("$name: reported once and shown", async ({ t, message }) => {
    expect(await startTool(t.o)).toBe(t.removeNote);
    expect(t.report).toHaveBeenCalledTimes(1);
    const err: unknown = t.report.mock.calls[0][0];
    expect(String(err)).toContain(message);
    expect(String(err)).not.toContain("Failed to fetch");
    expect(t.showFailure).toHaveBeenCalledTimes(1);
    expect(t.mount).not.toHaveBeenCalled();
  });

  it("data from another build is its own kind of error (reported as a warning: a refresh fixes it)", async () => {
    const stale = setup({}, { ...GOOD, version: "v0" });
    await startTool(stale.o);
    expect(stale.report.mock.calls[0][0]).toBeInstanceOf(ToolDataVersionError);
    const missing = setup({}, GOOD, 404);
    await startTool(missing.o);
    expect(missing.report.mock.calls[0][0]).not.toBeInstanceOf(ToolDataVersionError);
  });

  it("a request that stalls is reported and shown", async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ fetchData: () => new Promise<Response>(() => {}) });
      const started = startTool(t.o);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await started).toBe(t.removeNote);
      expect(String(t.report.mock.calls[0][0])).toContain("took over 20 seconds");
      expect(t.mount).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaving the page mid-load runs nothing and reports nothing", async () => {
    const loaded = setup();
    const stopped = setup({ fetchData: async () => fail(new DOMException("x", "AbortError"))() });
    for (const t of [loaded, stopped]) {
      t.abort.abort();
      expect(await startTool(t.o)).toBeUndefined();
      expect(t.mount).not.toHaveBeenCalled();
      expect(t.report).not.toHaveBeenCalled();
      expect(t.showFailure).not.toHaveBeenCalled();
    }
  });
});

describe("isToolScriptError", () => {
  const chunk = "https://www.triplypro.com/_next/static/immutable/chunks/28hdm3qr3e2dk.js";
  const thrown = (stack: string) => Object.assign(new TypeError("x"), { stack });
  // As Chrome showed it on a preview: Sentry's listener wrapper rethrows, so the address is its chunk.
  const toolStack = `TypeError: Cannot set properties of null (setting 'textContent')\n    at render (${TOOL_SOURCE_URL}:124:19)\n    at HTMLInputElement.<anonymous> (${TOOL_SOURCE_URL}:168:84)\n    at HTMLInputElement.n (${chunk}:32:217465)`;
  const siteStack = `TypeError: x\n    at onClick (${chunk}:1:2)`;
  it.each([
    ["a tool handler rethrown by Sentry (address = Sentry's chunk)", chunk, thrown(toolStack), true],
    ["the tool's script itself as the address", `https://www.triplypro.com/tools/${TOOL_SOURCE_URL}`, null, true],
    // Firefox 159 and WebKit 27, probed with Playwright under a wrapper that rethrows like Sentry's.
    ["Firefox's frame format", chunk, thrown(`render@${TOOL_SOURCE_URL}:1:88\n`), true],
    ["Safari keeps the page's address: not matched (iOS injected scripts carry it too)", chunk, thrown("render@https://www.triplypro.com/tools/x:1:92\n@https://www.triplypro.com/wrapper.js:4:85"), false],
    ["the site's own code", chunk, thrown(siteStack), false],
    ["a third party", "https://www.googletagmanager.com/gtag/js?id=G-X", thrown("Error: y\n    at f (https://www.googletagmanager.com/gtag/js:1:1)"), false],
    ["a cross-origin \"Script error.\" (no address, no error)", "", null, false],
    ["a thrown string", chunk, "boom", false],
    ["an error event with no address", undefined, null, false],
  ])("%s", (_name, filename, error, expected) => {
    expect(isToolScriptError(filename, error)).toBe(expected);
  });

  it("the tool's script runs under that name", () => {
    expect(wrapToolScript("x").endsWith(`\n//# sourceURL=${TOOL_SOURCE_URL}`)).toBe(true);
  });
});
