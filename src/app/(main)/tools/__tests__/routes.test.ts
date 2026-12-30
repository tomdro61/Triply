/**
 * /tools and /tools/<slug>: one route per registry entry, a 404 for anything
 * else, and each page's canonical is its own relative path (metadataBase in
 * the root layout makes it absolute).
 */
import { describe, expect, it } from "vitest";
import { TOOLS } from "@/lib/tools/registry";
import { dynamicParams, generateMetadata, generateStaticParams } from "../[slug]/page";
import { metadata as hubMetadata } from "../page";

const params = (slug: string) => ({ params: Promise.resolve({ slug }) });

describe("/tools routes", () => {
  it("builds one static page per tool and 404s every other slug", () => {
    expect(generateStaticParams()).toEqual(TOOLS.map((t) => ({ slug: t.slug })));
    expect(dynamicParams).toBe(false);
  });

  it("each tool's canonical and og:url is /tools/<slug>", async () => {
    for (const t of TOOLS) {
      const meta = await generateMetadata(params(t.slug));
      expect(meta.alternates?.canonical, t.slug).toBe(`/tools/${t.slug}`);
      expect(meta.openGraph?.url, t.slug).toBe(`/tools/${t.slug}`);
      expect(meta.title, t.slug).toBe(t.title);
      expect(meta.description, t.slug).toBe(t.description);
    }
  });

  it("the hub and every tool are noindex, follow", async () => {
    expect(hubMetadata.robots).toEqual({ index: false, follow: true });
    for (const t of TOOLS) {
      expect((await generateMetadata(params(t.slug))).robots, t.slug).toEqual({ index: false, follow: true });
    }
  });

  it("an unknown slug gets no tool metadata", async () => {
    expect(await generateMetadata(params("not-a-tool"))).toEqual({});
  });

  it("the hub's canonical is /tools", () => {
    expect(hubMetadata.alternates?.canonical).toBe("/tools");
    expect(hubMetadata.openGraph?.url).toBe("/tools");
  });
});
