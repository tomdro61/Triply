"use client";

import { useEffect, useRef } from "react";
import * as Sentry from "@sentry/nextjs";
import { mountTool, type ToolScriptBlock } from "@/lib/tools/runtime";
import { startTool } from "@/lib/tools/start-tool";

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

/** Say so where the visitor is looking: at the top of the tool itself. Returns a function that removes it. */
function showFailure(container: HTMLElement): () => void {
  const note = document.createElement("p");
  note.setAttribute("role", "alert");
  note.style.cssText = "color:#b91c1c;font-weight:600;margin:0 0 12px";
  note.textContent = "This tool didn't load. Please refresh the page to try again.";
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
      mount: (data) => mountTool({ win: window, insertScript, container, script, data }),
      report: (err) => {
        console.error(`[tools] ${slug} failed to start`, err);
        Sentry.captureException(err, { tags: { area: "tools", tool: slug } });
      },
      showFailure: () => showFailure(container),
    }).then((cleanUp) => {
      // The visitor may have left between the script running and this callback.
      if (abort.signal.aborted) cleanUp?.();
      else dispose = cleanUp;
    });
    return () => {
      abort.abort();
      dispose?.();
    };
  }, [slug, rootId, scriptId, dataVersion, hasData]);

  return <div ref={hostRef} hidden data-tool-runtime="" />;
}
