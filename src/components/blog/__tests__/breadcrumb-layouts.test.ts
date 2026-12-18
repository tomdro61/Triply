/**
 * Spoke and sub-pillar breadcrumbs go through the merge map (PR #237): a parent or hub that was
 * merged into another post shows that post, never a crumb to a 308 (before the merged posts are
 * drafted) or no crumb at all (after). Reverting either layout's map lookup must fail here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const cms = vi.hoisted(() => ({
  getPostBySlug: vi.fn(),
  getSiblingPosts: vi.fn(),
  getRelatedPosts: vi.fn(),
}));
vi.mock("@/lib/cms", () => cms);

// merged slug -> the post it was merged into
vi.mock("@/config/blog-redirects.json", () => ({
  default: {
    "ewr-parking-cheap": "newark-airport-parking-rates", // a merged parent
    "ewr-parking-guide-old": "newark-airport-parking", // a merged hub
    "ewr-parking-overview": "newark-airport-parking", // a parent merged into the hub
    "ewr-long-term-old": "ewr-long-term-parking", // a parent merged into the page that names it
  },
}));

// Stubs so the returned element tree can be read without rendering client components.
const ui = vi.hoisted(() => ({
  ArticleBreadcrumbs: () => null,
  RelatedArticles: () => null,
  Link: () => null,
}));
vi.mock("@/components/blog/ArticleBreadcrumbs", () => ({ ArticleBreadcrumbs: ui.ArticleBreadcrumbs }));
vi.mock("@/components/blog/RelatedArticles", () => ({ RelatedArticles: ui.RelatedArticles }));
vi.mock("next/link", () => ({ default: ui.Link }));

import { SpokeLayout } from "../SpokeLayout";
import { SubPillarLayout } from "../SubPillarLayout";

type El = { type: unknown; props: Record<string, unknown> };
type Crumb = { label: string; href?: string };

/** Every element of `type` in a returned (not rendered) element tree. */
function findAll(node: unknown, type: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, type, out);
  } else if (node && typeof node === "object" && "props" in node) {
    const el = node as El;
    if (el.type === type) out.push(el);
    findAll(el.props.children, type, out);
  }
  return out;
}
const crumbsOf = (tree: unknown) => findAll(tree, ui.ArticleBreadcrumbs)[0]?.props.items as Crumb[];
const hrefs = (tree: unknown) => crumbsOf(tree).map((c) => c.href ?? null);

/** Every slug the CMS knows is published, as getPostBySlug answers it. */
const published = new Set([
  "newark-airport-parking",
  "newark-airport-parking-rates",
  "ewr-long-term-parking",
  "ewr-terminal-c-parking",
]);

beforeEach(() => {
  vi.clearAllMocks();
  cms.getPostBySlug.mockImplementation(async (slug: string) =>
    published.has(slug) ? { slug, title: `Title of ${slug}` } : null,
  );
  cms.getSiblingPosts.mockResolvedValue([]);
  cms.getRelatedPosts.mockResolvedValue([]);
});

const spoke = (over: Record<string, unknown>) => ({
  slug: "ewr-terminal-c-parking",
  title: "EWR Terminal C parking",
  articleType: "spoke",
  ...over,
});

describe("SpokeLayout", () => {
  it("shows a merged parent as the post it was merged into, and fetches that post", async () => {
    const tree = await SpokeLayout({
      post: spoke({ parentSlug: "ewr-parking-cheap", hubSlug: "newark-airport-parking" }),
      children: null,
    });
    expect(hrefs(tree)).toEqual(["/blog/newark-airport-parking", "/blog/newark-airport-parking-rates", null]);
    expect(cms.getPostBySlug).toHaveBeenCalledWith("newark-airport-parking-rates");
    expect(cms.getPostBySlug).not.toHaveBeenCalledWith("ewr-parking-cheap");
  });

  it("shows a merged hub as its survivor, in the crumbs and the complete-guide link", async () => {
    const tree = await SpokeLayout({ post: spoke({ hubSlug: "ewr-parking-guide-old" }), children: null });
    expect(hrefs(tree)).toEqual(["/blog/newark-airport-parking", null]);
    expect(findAll(tree, ui.Link).map((l) => l.props.href)).toEqual(["/blog/newark-airport-parking"]);
  });

  it("shows the hub once when the parent was merged into the hub", async () => {
    const tree = await SpokeLayout({
      post: spoke({ parentSlug: "ewr-parking-overview", hubSlug: "newark-airport-parking" }),
      children: null,
    });
    expect(hrefs(tree)).toEqual(["/blog/newark-airport-parking", null]);
    expect(cms.getPostBySlug).toHaveBeenCalledTimes(1);
  });

  it("shows the hub once when the parent is the hub (the engine's default for a spoke)", async () => {
    const tree = await SpokeLayout({
      post: spoke({ parentSlug: "newark-airport-parking", hubSlug: "newark-airport-parking" }),
      children: null,
    });
    expect(hrefs(tree)).toEqual(["/blog/newark-airport-parking", null]);
  });

  it("drops a parent that was merged into this very post", async () => {
    const tree = await SpokeLayout({
      post: spoke({ slug: "ewr-long-term-parking", parentSlug: "ewr-long-term-old", hubSlug: "newark-airport-parking" }),
      children: null,
    });
    expect(hrefs(tree)).toEqual(["/blog/newark-airport-parking", null]);
    expect(cms.getPostBySlug).not.toHaveBeenCalledWith("ewr-long-term-parking");
  });

  it("still looks siblings up by the parent slug they store (the raw one)", async () => {
    await SpokeLayout({
      post: spoke({ parentSlug: "ewr-parking-cheap", hubSlug: "newark-airport-parking" }),
      children: null,
    });
    expect(cms.getSiblingPosts).toHaveBeenCalledWith("ewr-parking-cheap", "ewr-terminal-c-parking", 6);
  });
});

describe("SubPillarLayout", () => {
  const subPillar = (over: Record<string, unknown> = {}) => ({
    slug: "newark-airport-parking-rates",
    title: "Newark airport parking rates",
    articleType: "sub-pillar",
    airportCode: "EWR",
    ...over,
  });

  it("shows a merged hub as its survivor", async () => {
    const tree = await SubPillarLayout({ post: subPillar({ hubSlug: "ewr-parking-guide-old" }), children: null });
    expect(hrefs(tree)).toEqual(["/blog/newark-airport-parking", null]);
    expect(cms.getPostBySlug).toHaveBeenCalledWith("newark-airport-parking");
  });

  it("lists spokes whose parent was merged into this post, alongside its own spokes", async () => {
    cms.getRelatedPosts.mockResolvedValue([
      { slug: "a", articleType: "spoke", parentSlug: "newark-airport-parking-rates" }, // its own spoke
      { slug: "b", articleType: "spoke", parentSlug: "ewr-parking-cheap" }, // parent merged into this post
      { slug: "c", articleType: "spoke", parentSlug: "newark-airport-parking" }, // another parent
      { slug: "d", articleType: "spoke" }, // no parent
      { slug: "e", articleType: "sub-pillar", parentSlug: "ewr-parking-cheap" }, // not a spoke
    ]);
    const tree = await SubPillarLayout({ post: subPillar({ hubSlug: "newark-airport-parking" }), children: null });
    const listed = findAll(tree, ui.RelatedArticles)[0]?.props.posts as { slug: string }[];
    expect(listed.map((p) => p.slug)).toEqual(["a", "b"]);
  });
});
