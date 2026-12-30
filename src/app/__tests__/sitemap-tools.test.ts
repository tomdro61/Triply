/**
 * The tool pages are noindex (TOOLS_ROBOTS), so the static sitemap segment must
 * not list them: a sitemap entry asks Google to index a page that says no.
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
import { TOOLS_ROBOTS } from "@/lib/tools/registry";

describe("sitemap: tool pages", () => {
  it("lists none of them while they are noindex", async () => {
    expect(TOOLS_ROBOTS.index).toBe(false);
    const entries = await sitemap({ id: Promise.resolve(STATIC_ID) });
    const paths = entries.map((e) => new URL(e.url).pathname);
    expect(paths).toContain("/blog"); // the segment itself is there
    expect(paths.filter((p) => p.startsWith("/tools"))).toEqual([]);
  });
});
