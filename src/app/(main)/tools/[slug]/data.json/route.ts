import { TOOLS, loadTool } from "@/lib/tools/registry";

// A tool's data blocks, served as one static JSON file per tool so the
// 100-200 KB of figures isn't inlined into the page HTML and again into the
// RSC payload. The ToolRunner fetches it before it runs the page script.
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return TOOLS.map((t) => ({ slug: t.slug }));
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const tool = await loadTool(slug);
  if (!tool) return new Response("Not found", { status: 404 });
  return Response.json(tool.data, { headers: { "X-Robots-Tag": "noindex" } });
}
