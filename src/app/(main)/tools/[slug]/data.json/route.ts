import { toolDataVersion, type ToolDataPayload } from "@/lib/tools/data-version";
import { TOOLS, loadTool } from "@/lib/tools/registry";

// A tool's data blocks, served as one static JSON file per tool so the
// figures (up to about 200 KB) isn't inlined into the page HTML and again into the
// RSC payload. The ToolRunner fetches it before it runs the page script, and
// compares `version` with the page's own: this route is static, so the ?v= in
// the request only separates cache entries, it doesn't pick a build.
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return TOOLS.map((t) => ({ slug: t.slug }));
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const tool = await loadTool(slug);
  if (!tool) return new Response("Not found", { status: 404 });
  const payload: ToolDataPayload = { version: toolDataVersion(tool.data), data: tool.data };
  return Response.json(payload, { headers: { "X-Robots-Tag": "noindex" } });
}
