/**
 * The tool pages' registry: the one list the /tools routes read (generated into
 * src/data/tools/index.ts).
 */
import { TOOLS, TOOL_LOADERS } from "@/data/tools";
import type { ToolPage, ToolSummary } from "./types";

export { TOOLS };

export const TOOLS_PATH = "/tools";

/**
 * The tool pages stay out of search for now (Tom, 15 Dec 2026): the December drop is still being measured
 * against the blog merge, and 21 new pages would blur it. While this is set they are also left out of the
 * sitemap, llms.txt and the footer; to open them, remove it and list them in those three places.
 */
export const TOOLS_ROBOTS = { index: false, follow: true } as const;

export function toolPath(slug: string): string {
  return `${TOOLS_PATH}/${slug}`;
}

export function getToolSummary(slug: string): ToolSummary | undefined {
  return TOOLS.find((t) => t.slug === slug);
}

/** The full page for a slug, or null for a slug that isn't a tool. */
export async function loadTool(slug: string): Promise<ToolPage | null> {
  if (!Object.prototype.hasOwnProperty.call(TOOL_LOADERS, slug)) return null;
  const mod = await TOOL_LOADERS[slug]();
  return mod.default;
}
