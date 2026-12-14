"use client";

import { useEffect, useRef, useState } from "react";
import { mountTool, type ToolScriptBlock } from "@/lib/tools/runtime";
import type { ToolDataBlock } from "@/lib/tools/types";

interface ToolRunnerProps {
  /** The tool's slug; its data is fetched from /tools/<slug>/data.json. */
  slug: string;
  /** id of the server-rendered `.tool-page` element holding the tool's markup. */
  rootId: string;
  /** id of the server-rendered `<script type="text/plain">` holding the tool's script. */
  scriptId: string;
  /** Hash of the tool's data, so the page and its data.json always come from the same build. */
  dataVersion: string;
  /** false for tools with no data blocks: run the script at once, no fetch. */
  hasData: boolean;
}

function isDataBlocks(v: unknown): v is ToolDataBlock[] {
  return (
    Array.isArray(v) &&
    v.every(
      (b) =>
        b && typeof b === "object" && typeof b.id === "string" && b.type === "application/json" && typeof b.text === "string"
    )
  );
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
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const container = document.getElementById(rootId);
    const source = document.getElementById(scriptId);
    const host = hostRef.current;
    if (!container || !source || !host) {
      // Can't happen when the page renders normally; log it rather than set state mid-effect.
      console.error(`[tools] cannot start ${slug}: missing #${rootId} or #${scriptId}`);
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
    if (!hasData) return mountTool({ win: window, insertScript, container, script, data: [] });
    fetch(`/tools/${encodeURIComponent(slug)}/data.json?v=${encodeURIComponent(dataVersion)}`, { signal: abort.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`data.json ${res.status}`);
        return res.json() as Promise<unknown>;
      })
      .then((data) => {
        if (abort.signal.aborted) return;
        if (!isDataBlocks(data)) throw new Error("data.json has an unexpected shape");
        dispose = mountTool({ win: window, insertScript, container, script, data });
      })
      .catch((err: unknown) => {
        if (abort.signal.aborted) return;
        // Surface it (Sentry picks up console errors in production) and tell the visitor.
        console.error(`[tools] ${slug} failed to start`, err);
        setFailed(true);
      });
    return () => {
      abort.abort();
      dispose?.();
    };
  }, [slug, rootId, scriptId, dataVersion, hasData]);

  return (
    <>
      {failed && (
        <p role="alert" className="mx-auto max-w-3xl px-4 py-3 text-sm text-red-700">
          This tool didn&apos;t load. Please refresh the page to try again.
        </p>
      )}
      <div ref={hostRef} hidden data-tool-runtime="" />
    </>
  );
}
