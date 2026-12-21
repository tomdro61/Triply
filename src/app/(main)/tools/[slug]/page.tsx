import { createHash } from "node:crypto";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
// Direct file imports, not the @/components/shared barrel: the barrel re-exports
// Hero, which would pull the date picker into this page's bundle.
import { Navbar } from "@/components/shared/navbar";
import { Footer } from "@/components/shared/footer";
import { JsonLd } from "@/components/seo/JsonLd";
import { ToolRunner } from "@/components/tools/tool-runner";
import { ToolPageStyle } from "@/components/tools/tool-page-style";
import { TOOLS, getToolSummary, loadTool, toolPath } from "@/lib/tools/registry";

const TOOL_ROOT_ID = "tool-root";
const TOOL_SCRIPT_ID = "tool-script";

// Every tool is generated at build time; any other slug is a 404.
export const dynamicParams = false;

export function generateStaticParams() {
  return TOOLS.map((t) => ({ slug: t.slug }));
}

interface ToolPageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: ToolPageProps): Promise<Metadata> {
  const { slug } = await params;
  const tool = getToolSummary(slug);
  if (!tool) return {};
  const url = toolPath(slug);
  return {
    title: tool.title,
    description: tool.description,
    alternates: { canonical: url },
    openGraph: {
      title: `${tool.title} | Triply`,
      description: tool.description,
      url,
      type: "article",
      modifiedTime: tool.dateModified ?? undefined,
    },
    twitter: {
      card: "summary_large_image",
      title: `${tool.title} | Triply`,
      description: tool.description,
    },
  };
}

export default async function ToolPage({ params }: ToolPageProps) {
  const { slug } = await params;
  const tool = await loadTool(slug);
  if (!tool) notFound();

  return (
    <>
      {tool.articleLd && <JsonLd data={tool.articleLd} />}
      {/* The page script rewrites this block from the FAQ it renders, by id. */}
      {tool.faqLd && <JsonLd id="faq-ld" data={tool.faqLd} />}
      <Navbar forceSolid />
      {/* Scoped under .tool-page by scripts/tool-pages/convert.mjs. */}
      <ToolPageStyle css={tool.css} />
      <div className="bg-white pt-20">
        {/* Markup and script text are server-rendered once; the runner fetches the tool's
            data from /tools/<slug>/data.json and runs the script (no large client props).
            The converter refuses "</script" in the script, so this block can't close early. */}
        <div key={`root-${tool.slug}`} id={TOOL_ROOT_ID} className="tool-page" dangerouslySetInnerHTML={{ __html: tool.bodyHtml }} />
        <script key={`script-${tool.slug}`} id={TOOL_SCRIPT_ID} type="text/plain" dangerouslySetInnerHTML={{ __html: tool.script }} />
        <ToolRunner
          key={tool.slug}
          slug={tool.slug}
          rootId={TOOL_ROOT_ID}
          scriptId={TOOL_SCRIPT_ID}
          dataVersion={createHash("sha256").update(JSON.stringify(tool.data)).digest("hex").slice(0, 12)}
          hasData={tool.data.length > 0}
        />
      </div>
      <Footer />
    </>
  );
}
