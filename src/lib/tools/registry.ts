/**
 * The tool pages' registry: the one list the /tools routes, the sitemap and
 * llms.txt read (generated into src/data/tools/index.ts).
 */
import { TOOLS, TOOL_LOADERS } from "@/data/tools";
import type { ToolPage, ToolSummary } from "./types";

export { TOOLS };

export const TOOLS_PATH = "/tools";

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
