/**
 * The ToolRunner mounts a tool page's script on every visit and on React
 * strict mode's double mount. A remount must not leave the previous run's
 * document/window listeners or timers behind (two construction-2026 runs
 * would answer every click twice).
 *
 * No DOM in this suite (node environment): document and window are plain
 * EventTargets and the "inserted <script>" runs in a node:vm context, the way
 * a browser runs an inline script on insert.
 */
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { rewriteGlobalListeners } from "../../../../scripts/tool-pages/convert.mjs";
import { TOOL_GLOBAL, mountTool, wrapToolScript, type ToolScriptBlock } from "../runtime";
import type { ToolDataBlock } from "../types";

function makeEnv() {
  const document = new EventTarget();
  const hits: string[] = [];
  const pending = new Map<number, () => void>();
  let nextId = 1;
  const schedule = (fn: () => void): number => {
    const id = nextId++;
    pending.set(id, fn);
    return id;
  };
  const cancel = (id: number | undefined): void => {
    if (id !== undefined) pending.delete(id);
  };
  const win = Object.assign(new EventTarget(), {
    setTimeout: (fn: () => void) => schedule(fn),
    clearTimeout: cancel,
    setInterval: (fn: () => void) => schedule(fn),
    clearInterval: cancel,
    requestAnimationFrame: (fn: (time: number) => void) => schedule(() => fn(0)),
    cancelAnimationFrame: (id: number) => cancel(id),
  });
  const container = { innerHTML: "<p>server-rendered</p>" };
  const context = vm.createContext({ window: win, document, hits, container });
  const inserted: ToolScriptBlock[] = [];
  /** What a browser would hand to window.onerror. */
  const escaped: unknown[] = [];
  const insertScript = (block: ToolScriptBlock) => {
    inserted.push(block);
    if (!block.type) {
      try {
        vm.runInContext(block.text, context);
      } catch (e) {
        escaped.push(e);
      }
    }
    return () => {
      inserted.splice(inserted.indexOf(block), 1);
    };
  };
  const runTimers = () => {
    for (const [id, fn] of [...pending]) {
      pending.delete(id);
      fn();
    }
  };
  const mount = (script: string, data: readonly ToolDataBlock[] = []) =>
    mountTool({ win, insertScript, container, script, data });
  return { win, document, hits, pending, container, context, inserted, escaped, runTimers, mount };
}

// The page's own code, as the source page has it; the converter rewrites it.
const PAGE_SCRIPT = `{
  document.addEventListener('click', () => hits.push('document click'));
  window.addEventListener('resize', () => hits.push('window resize'));
  addEventListener('hashchange', () => hits.push('bare hashchange'));
  setTimeout(() => hits.push('timer'), 100);
  container.innerHTML = '<p>changed by the script</p>';
}`;

describe("mountTool", () => {
  it("a mount, unmount, mount leaves one of each listener and timer", () => {
    const env = makeEnv();
    const script = rewriteGlobalListeners(PAGE_SCRIPT);
    env.mount(script)();
    const dispose = env.mount(script);

    env.document.dispatchEvent(new Event("click"));
    env.win.dispatchEvent(new Event("resize"));
    env.win.dispatchEvent(new Event("hashchange"));
    env.runTimers();
    expect(env.hits.sort()).toEqual(["bare hashchange", "document click", "timer", "window resize"]);

    dispose();
    env.document.dispatchEvent(new Event("click"));
    env.win.dispatchEvent(new Event("resize"));
    expect(env.hits).toHaveLength(4);
  });

  it("without the converter's rewrite, the same remount doubles the listener", () => {
    // The control for the test above: proves the fake would show a leak.
    const env = makeEnv();
    const script = "{ document.addEventListener('click', () => hits.push('document click')); }";
    env.mount(script)();
    env.mount(script);
    env.document.dispatchEvent(new Event("click"));
    expect(env.hits).toEqual(["document click", "document click"]);
  });

  it("dispose clears pending timers and puts the markup back", () => {
    const env = makeEnv();
    const dispose = env.mount(rewriteGlobalListeners(PAGE_SCRIPT));
    expect(env.pending.size).toBe(1);
    expect(env.container.innerHTML).toBe("<p>changed by the script</p>");
    dispose();
    expect(env.pending.size).toBe(0);
    expect(env.container.innerHTML).toBe("<p>server-rendered</p>");
    env.runTimers();
    expect(env.hits).toEqual([]);
  });

  it("inserts the data blocks before the script and removes everything on dispose", () => {
    const env = makeEnv();
    const data: ToolDataBlock[] = [{ id: "airport-data", type: "application/json", text: "[]" }];
    const dispose = env.mount("{}", data);
    expect(env.inserted.map((b) => b.id ?? "script")).toEqual(["airport-data", "script"]);
    expect(env.inserted[0]).toMatchObject({ type: "application/json", text: "[]" });
    dispose();
    dispose(); // twice is harmless
    expect(env.inserted).toEqual([]);
  });

  it("a script that throws reaches the caller, and the page is put back", () => {
    // A browser reports an inline script's error to window.onerror, never to the code that inserted it.
    // The fake does the same, so this fails if the wrapper stops passing the error on.
    const env = makeEnv();
    const script = rewriteGlobalListeners(
      "{ document.addEventListener('click', () => hits.push('x')); container.innerHTML = 'half done'; throw new Error('broken tool'); }",
    );
    expect(() => env.mount(script)).toThrow("broken tool");
    expect(env.escaped).toEqual([]);
    expect(env.container.innerHTML).toBe("<p>server-rendered</p>");
    env.document.dispatchEvent(new Event("click"));
    expect(env.hits).toEqual([]);
    expect(env.inserted).toEqual([]);
  });

  it("a script that never ran (blocked, or it doesn't parse) is a failure too", () => {
    const env = makeEnv();
    expect(() => env.mount("{ this is not javascript }")).toThrow("did not run");
    expect(env.escaped).toHaveLength(1);
  });

  it("hands the arguments over only for the insert, even when the script throws", () => {
    const env = makeEnv();
    env.mount("{}");
    expect(env.win).not.toHaveProperty(TOOL_GLOBAL);
    expect(() => env.mount("{ throw new Error('broken tool'); }")).toThrow("broken tool");
    expect(env.win).not.toHaveProperty(TOOL_GLOBAL);
  });

  it("wraps the script in a function, so its declarations stay off the global object", () => {
    const script = "{ var leaked = 1; function open() {} }";
    const env = makeEnv();
    env.mount(script);
    expect(env.context).not.toHaveProperty("leaked");
    expect(env.context).not.toHaveProperty("open");
    // The control: the same code run unwrapped (as the standalone page did) leaks both.
    vm.runInContext(script, env.context);
    expect(env.context).toHaveProperty("leaked");
    expect(env.context).toHaveProperty("open");
    expect(wrapToolScript("x")).toContain(`window.${TOOL_GLOBAL}`);
  });
});
