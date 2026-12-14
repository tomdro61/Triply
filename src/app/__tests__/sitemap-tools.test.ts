/**
 * The static sitemap segment lists /tools and every tool page, from the same
 * registry the routes are built from. No supplier or CMS call: the static
 * segment reads nothing but config.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cms", () => ({
  getPublishedPosts: vi.fn(),
  CmsAuthError: class extends Error {},
  getDistinctAirportCodes: vi.fn(),
  getCategories: vi.fn(),
  getContentUpdatedAt: vi.fn(),
  getPublishedPostCount: vi.fn(async () => 0),
}));

import sitemap from "../sitemap";
import { STATIC_ID } from "@/lib/sitemap-config";
import { TOOLS } from "@/lib/tools/registry";
import { generateStaticParams } from "../(main)/tools/[slug]/page";

describe("sitemap: tool pages", () => {
  it("lists /tools and each tool exactly once, the same set the routes build", async () => {
    const entries = await sitemap({ id: Promise.resolve(STATIC_ID) });
    const paths = entries.map((e) => new URL(e.url).pathname).filter((p) => p === "/tools" || p.startsWith("/tools/"));
    const expected = ["/tools", ...TOOLS.map((t) => `/tools/${t.slug}`)];
    expect(paths.sort()).toEqual([...expected].sort());
    expect(generateStaticParams().map((p) => `/tools/${p.slug}`).sort()).toEqual(expected.slice(1).sort());
  });
});
