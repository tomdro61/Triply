/**
 * Runs a tool page's script (src/data/tools/<slug>.ts) so it can be mounted
 * any number of times without piling up listeners or timers.
 *
 * The script was written for a standalone page that loads once. Here the
 * ToolRunner mounts it on every visit (client-side navigation, React strict
 * mode), so each run gets:
 *   - `__tp.listen(target, type, fn, options)`: the converter rewrites every
 *     document/window addEventListener to it; all are removed on dispose;
 *   - setTimeout / setInterval / requestAnimationFrame (and their clear/cancel)
 *     shadowed by tracked versions, cleared on dispose;
 *   - the page's markup put back as it was server-rendered on dispose, which
 *     drops the listeners the script put on its own elements.
 *
 * The script runs as an inline <script> element, not eval: the site's CSP has
 * no 'unsafe-eval'. An inline script runs as soon as it is inserted, so the
 * arguments are handed over through a window property that only exists for
 * that one insert.
 */
import type { ToolDataBlock } from "./types";

/** The window property the wrapped script reads its arguments from. */
export const TOOL_GLOBAL = "__TRIPLY_TOOL__";

/**
 * The wrapper function's parameters, in order. scripts/tool-pages/convert.mjs
 * (SCOPE_PARAMS) compiles every script inside the same wrapper; a test keeps
 * the two lists equal.
 */
export const TOOL_SCOPE_PARAMS = [
  "__tp",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

/** What the runtime needs from `window` (the real one, or a test double). */
export interface ToolWindow {
  [TOOL_GLOBAL]?: readonly unknown[];
  setTimeout(handler: () => void, timeout?: number): number;
  clearTimeout(id: number | undefined): void;
  setInterval(handler: () => void, timeout?: number): number;
  clearInterval(id: number | undefined): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}

export interface ToolScriptBlock {
  /** Omitted for the page script itself (a classic script). */
  type?: string;
  id?: string;
  text: string;
}

export interface MountToolOptions {
  win: ToolWindow;
  /** Insert a <script> with these attributes and text; returns a function that removes it. */
  insertScript: (block: ToolScriptBlock) => () => void;
  /** The element holding the page's markup; put back as it was on dispose. */
  container?: { innerHTML: string };
  script: string;
  data: readonly ToolDataBlock[];
}

/** The page script inside a function whose parameters shadow the globals it must not reach directly. */
export function wrapToolScript(script: string): string {
  return `(function (${TOOL_SCOPE_PARAMS.join(", ")}) {\n${script}\n}).apply(undefined, window.${TOOL_GLOBAL});`;
}

function callHandler(handler: unknown, args: readonly unknown[]): void {
  if (typeof handler === "function") Reflect.apply(handler, undefined, args);
}

/** Mount one tool: insert its data blocks, run its script. Returns dispose (safe to call twice). */
export function mountTool({ win, insertScript, container, script, data }: MountToolOptions): () => void {
  const controller = new AbortController();
  const timeouts = new Set<number>();
  const intervals = new Set<number>();
  const frames = new Set<number>();
  const removers: Array<() => void> = [];
  const pristine = container ? container.innerHTML : null;
  let disposed = false;

  const handle = {
    listen(
      target: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions
    ): void {
      if (disposed) return;
      const opts: AddEventListenerOptions = typeof options === "boolean" ? { capture: options } : { ...options };
      const own = opts.signal;
      opts.signal =
        own && typeof AbortSignal.any === "function" ? AbortSignal.any([own, controller.signal]) : controller.signal;
      target.addEventListener(type, listener, opts);
    },
  };

  const setTimeoutTracked = (handler: unknown, timeout?: number, ...args: unknown[]): number => {
    if (disposed || typeof handler !== "function") return 0;
    const id = win.setTimeout(() => {
      timeouts.delete(id);
      callHandler(handler, args);
    }, timeout);
    timeouts.add(id);
    return id;
  };
  const clearTimeoutTracked = (id?: number): void => {
    if (id === undefined) return;
    timeouts.delete(id);
    win.clearTimeout(id);
  };
  const setIntervalTracked = (handler: unknown, timeout?: number, ...args: unknown[]): number => {
    if (disposed || typeof handler !== "function") return 0;
    const id = win.setInterval(() => callHandler(handler, args), timeout);
    intervals.add(id);
    return id;
  };
  const clearIntervalTracked = (id?: number): void => {
    if (id === undefined) return;
    intervals.delete(id);
    win.clearInterval(id);
  };
  const requestFrameTracked = (callback: unknown): number => {
    if (disposed || typeof callback !== "function") return 0;
    const id = win.requestAnimationFrame((time) => {
      frames.delete(id);
      callHandler(callback, [time]);
    });
    frames.add(id);
    return id;
  };
  const cancelFrameTracked = (id: number): void => {
    frames.delete(id);
    win.cancelAnimationFrame(id);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    controller.abort();
    for (const id of timeouts) win.clearTimeout(id);
    for (const id of intervals) win.clearInterval(id);
    for (const id of frames) win.cancelAnimationFrame(id);
    timeouts.clear();
    intervals.clear();
    frames.clear();
    for (const remove of removers.splice(0)) remove();
    // Always restore: it is the only thing that drops listeners the script put on its own
    // elements, and a run can leave the HTML byte-identical while still adding listeners.
    if (container && pristine !== null) container.innerHTML = pristine;
  };

  for (const block of data) removers.push(insertScript({ type: block.type, id: block.id, text: block.text }));

  win[TOOL_GLOBAL] = [
    handle,
    setTimeoutTracked,
    clearTimeoutTracked,
    setIntervalTracked,
    clearIntervalTracked,
    requestFrameTracked,
    cancelFrameTracked,
  ];
  try {
    removers.push(insertScript({ text: wrapToolScript(script) }));
  } finally {
    delete win[TOOL_GLOBAL];
  }
  return dispose;
}
