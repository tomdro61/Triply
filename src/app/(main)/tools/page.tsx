import type { Metadata } from "next";
import Link from "next/link";
// Direct file imports, not the @/components/shared barrel: the barrel re-exports
// Hero, which would pull the date picker into this page's bundle.
import { Navbar } from "@/components/shared/navbar";
import { Footer } from "@/components/shared/footer";
import { TOOL_HUB } from "@/data/tools/hub";
import { ToolPageStyle } from "@/components/tools/tool-page-style";
import { TOOLS, TOOLS_PATH, TOOLS_ROBOTS, toolPath } from "@/lib/tools/registry";

export const metadata: Metadata = {
  title: TOOL_HUB.title,
  description: TOOL_HUB.description,
  alternates: { canonical: TOOLS_PATH },
  robots: TOOLS_ROBOTS,
  openGraph: {
    title: `${TOOL_HUB.title} | Triply`,
    description: TOOL_HUB.description,
    url: TOOLS_PATH,
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: `${TOOL_HUB.title} | Triply`,
    description: TOOL_HUB.description,
  },
};

export default function ToolsHubPage() {
  return (
    <>
      <Navbar forceSolid />
      {/* Scoped under .tool-page by scripts/tool-pages/convert.mjs. */}
      <ToolPageStyle css={TOOL_HUB.css} />
      <div className="bg-white pt-20">
        <div className="tool-page">
          <div dangerouslySetInnerHTML={{ __html: TOOL_HUB.headerHtml }} />
          <main>
            <ul id="list">
              {TOOLS.map((t) => (
                <li key={t.slug}>
                  {/* No prefetch: 20 long pages, and opening one also loads its data.json (0-182 KB of data). */}
                  <Link href={toolPath(t.slug)} prefetch={false}>
                    <b>{t.name}</b>
                    <span>{t.blurb}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </main>
        </div>
      </div>
      <Footer />
    </>
  );
}
