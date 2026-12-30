"use client";

import { useEffect, useRef } from "react";
import * as Sentry from "@sentry/nextjs";
import { mountTool, type ToolScriptBlock } from "@/lib/tools/runtime";
import { isToolScriptError, startTool, ToolDataVersionError } from "@/lib/tools/start-tool";

interface ToolRunnerProps {
  /** The tool's slug; its data is fetched from /tools/<slug>/data.json. */
  slug: string;
  /** id of the server-rendered `.tool-page` element holding the tool's markup. */
  rootId: string;
  /** id of the server-rendered `<script type="text/plain">` holding the tool's script. */
  scriptId: string;
  /** Hash of the tool's data; data.json carries its own, and the runner refuses a mismatch. */
  dataVersion: string;
  /** false for tools with no data blocks: run the script at once, no fetch. */
  hasData: boolean;
}

const LOAD_FAILED = "This tool didn't load. Please refresh the page to try again.";
const FAILED_AFTER_LOAD = "This tool hit an error, so the figures here may be out of date. Please refresh the page to try again.";
const ALERT_STYLE = "color:#b91c1c;font-weight:600";

/**
 * Say so where the visitor is looking. A result line still saying "Loading…" (the server's text, which
 * the script replaces) takes the message in its place; otherwise it goes at the top of the tool.
 * Returns a function that undoes it.
 */
function showFailure(container: HTMLElement, message: string): () => void {
  const headline = container.querySelector<HTMLElement>("#headline");
  if (headline && /^Loading/.test(headline.textContent?.trim() ?? "")) {
    const text = headline.textContent;
    const role = headline.getAttribute("role");
    const style = headline.style.cssText;
    headline.textContent = message;
    headline.setAttribute("role", "alert");
    headline.style.cssText = `${style};${ALERT_STYLE}`;
    return () => {
      headline.textContent = text;
      if (role === null) headline.removeAttribute("role");
      else headline.setAttribute("role", role);
      headline.style.cssText = style;
    };
  }
  const note = document.createElement("p");
  note.setAttribute("role", "alert");
  note.style.cssText = `${ALERT_STYLE};margin:0 0 12px`;
  note.textContent = message;
  (container.querySelector(".tool") ?? container.querySelector("article") ?? container).prepend(note);
  return () => note.remove();
}

/**
 * Runs a tool page's script against markup the server already rendered
 * (src/app/(main)/tools/[slug]/page.tsx). The figures the script reads are
 * fetched from a static JSON file instead of being inlined, so they aren't
 * sent twice (HTML + hydration payload). Give it a `key` per tool so a move
 * between tools remounts it.
 */
export function ToolRunner({ slug, rootId, scriptId, dataVersion, hasData }: ToolRunnerProps) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = document.getElementById(rootId);
    const source = document.getElementById(scriptId);
    const host = hostRef.current;
    if (!container || !source || !host) {
      // Can't happen when the page renders normally, and there is no tool to put a message in.
      Sentry.captureException(new Error(`cannot start: missing #${rootId} or #${scriptId}`), { tags: { area: "tools", tool: slug } });
      return;
    }
    const abort = new AbortController();
    let dispose: (() => void) | undefined;
    let running = false;
    let shownLate = false;
    const report = (err: unknown, stage: "start" | "after_load") => {
      console.error(`[tools] ${slug} ${stage === "start" ? "failed to start" : "threw after it started"}`, err);
      Sentry.captureException(err, {
        level: err instanceof ToolDataVersionError ? "warning" : "error",
        tags: { area: "tools", tool: slug, stage },
      });
    };
    // Sentry records an error in one of the tool's handlers or timers itself, before this page sees it
    // (it wraps them), so the tool's name goes on the scope while the tool is on the page. The tag means
    // "on this tool's page": any error there carries it.
    Sentry.setTag("tool", slug);
    // Such an error would leave the tool's last result on screen as if it were current: tell the
    // visitor, once per visit (Chrome and Firefox; see isToolScriptError). report() adds nothing in
    // Sentry when Sentry already has the error, so don't search Sentry for stage:after_load.
    window.addEventListener(
      "error",
      (event: Event) => {
        if (!(event instanceof ErrorEvent)) return;
        if (!running || shownLate || !isToolScriptError(event.filename, event.error)) return;
        shownLate = true;
        report(event.error ?? new Error(event.message), "after_load");
        showFailure(container, FAILED_AFTER_LOAD);
      },
      { signal: abort.signal }
    );
    const insertScript = (block: ToolScriptBlock) => {
      const el = document.createElement("script");
      if (block.type) el.type = block.type;
      if (block.id) el.id = block.id;
      el.textContent = block.text;
      host.appendChild(el);
      return () => el.remove();
    };
    const script = source.textContent ?? "";
    void startTool({
      slug,
      dataVersion,
      hasData,
      signal: abort.signal,
      fetchData: (url, signal) => fetch(url, { signal }),
      mount: (data) => {
        const cleanUp = mountTool({ win: window, insertScript, container, script, data });
        running = true;
        return cleanUp;
      },
      report: (err) => report(err, "start"),
      showFailure: () => showFailure(container, LOAD_FAILED),
    }).then((cleanUp) => {
      // The visitor may have left between the script running and this callback.
      if (abort.signal.aborted) cleanUp?.();
      else dispose = cleanUp;
    });
    return () => {
      abort.abort();
      running = false;
      Sentry.setTag("tool", undefined);
      // Putting the markup back also drops a note shown after load.
      dispose?.();
    };
  }, [slug, rootId, scriptId, dataVersion, hasData]);

  return <div ref={hostRef} hidden data-tool-runtime="" />;
}
