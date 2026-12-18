import { describe, expect, it } from "vitest";
import { GET, generateStaticParams } from "../[slug]/data.json/route";
import { TOOLS, loadTool } from "@/lib/tools/registry";

const call = (slug: string) => GET(new Request("https://www.triplypro.com/x"), { params: Promise.resolve({ slug }) });

describe("/tools/[slug]/data.json", () => {
  it("has one static file per tool", () => {
    expect(generateStaticParams().map((p) => p.slug)).toEqual(TOOLS.map((t) => t.slug));
  });

  it("serves the tool's data blocks as JSON, not indexed", async () => {
    const slug = TOOLS[0].slug;
    const res = await call(slug);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const tool = await loadTool(slug);
    expect(await res.json()).toEqual(tool?.data);
  });

  it("404s an unknown slug", async () => {
    expect((await call("__proto__")).status).toBe(404);
  });
});
