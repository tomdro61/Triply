/**
 * /blog/[slug]: the 50/50 price test's wiring (PR #210). The page asks for the
 * post's prices once and hands the answer to the CTA slot (mid-article, or the
 * end of a post too short to split) and the sticky bar, and records the arm on
 * both arms. Without this, dropping any of those would quietly show today's
 * layout on the price arm and the test would read as "no lift".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  permanentRedirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT ${to}`);
  }),
}));
const cms = vi.hoisted(() => ({ getPostBySlug: vi.fn(), getContentUpdatedAt: vi.fn() }));
vi.mock("@/lib/cms", () => cms);
vi.mock("@/lib/sentry", () => ({ captureAPIError: vi.fn() }));
vi.mock("@/config/blog-redirects.json", () => ({ default: {} }));

const stub = vi.hoisted(() => () => null);
vi.mock("next/link", () => ({ default: stub }));
vi.mock("next/image", () => ({ default: stub }));
vi.mock("lucide-react", () => ({ ArrowLeft: stub }));
const ui = vi.hoisted(() => ({
  RichText: function RichText() {
    return null;
  },
  PriceOrCta: function PriceOrCta() {
    return null;
  },
  BlogPriceBar: function BlogPriceBar() {
    return null;
  },
  BlogPriceShown: function BlogPriceShown() {
    return null;
  },
}));
vi.mock("@/components/blog/RichText", () => ({ RichText: ui.RichText }));
vi.mock("@/components/blog/PriceOrCta", () => ({ PriceOrCta: ui.PriceOrCta }));
vi.mock("@/components/blog/BlogPriceBar", () => ({ BlogPriceBar: ui.BlogPriceBar }));
vi.mock("@/components/blog/BlogPriceShown", () => ({ BlogPriceShown: ui.BlogPriceShown }));
vi.mock("@/components/shared/navbar", () => ({ Navbar: stub }));
vi.mock("@/components/shared/footer", () => ({ Footer: stub }));
vi.mock("@/components/blog/FaqAccordion", () => ({ FaqAccordion: stub }));
vi.mock("@/components/blog/TableOfContents", () => ({ TableOfContents: stub }));
vi.mock("@/components/blog/HubLayout", () => ({ HubLayout: stub }));
vi.mock("@/components/blog/SubPillarLayout", () => ({ SubPillarLayout: stub }));
vi.mock("@/components/blog/SpokeLayout", () => ({ SpokeLayout: stub }));
vi.mock("@/components/blog/ArticleBookingPrompt", () => ({ ArticleBookingPrompt: stub }));
vi.mock("@/components/blog/ArticleCta", () => ({ ArticleCta: stub, ArticleCtaInline: stub }));
vi.mock("@/components/blog/ArticleEmailCapture", () => ({ ArticleEmailCapture: stub }));
const split = vi.hoisted(() => ({ getMidArticleInsertIndex: vi.fn() }));
vi.mock("@/lib/blog/article-split", () => split);
const prices = vi.hoisted(() => ({ loadBlogPrices: vi.fn() }));
vi.mock("@/lib/blog/price-snapshot", () => prices);

import BlogPostPage, { maxDuration } from "../page";

/** Every element in a tree, expanding the async component the page defines itself (ArticleContent). */
async function elements(node: ReactNode, out: ReactElement[] = []): Promise<ReactElement[]> {
  if (Array.isArray(node)) {
    for (const n of node) await elements(n, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  out.push(node);
  const props = node.props as Record<string, unknown>;
  for (const v of Object.values(props)) if (isValidElement(v) || Array.isArray(v)) await elements(v as ReactNode, out);
  if (typeof node.type === "function" && (node.type as { name: string }).name === "ArticleContent") {
    await elements(await (node.type as (p: unknown) => Promise<ReactNode>)(props), out);
  }
  return out;
}

const snap = { airportCode: "JFK", fromPrice: 12.5, fromUsdLabel: false };
const post = (id: number) => ({ id, slug: "p", title: "T", airportCode: "JFK", content: { root: { children: [] } } });
const render = async () => elements(await BlogPostPage({ params: Promise.resolve({ slug: "p" }), searchParams: Promise.resolve({}) }));
const of = (els: ReactElement[], t: unknown) => els.filter((e) => e.type === t).map((e) => e.props as Record<string, unknown>);

describe("blog post page: price wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cms.getPostBySlug.mockResolvedValue(post(8));
    prices.loadBlogPrices.mockResolvedValue(snap);
  });

  it("asks for prices with the post's id and airport", async () => {
    split.getMidArticleInsertIndex.mockReturnValue(2);
    await render();
    expect(prices.loadBlogPrices).toHaveBeenCalledWith(expect.objectContaining({ id: 8, airportCode: "JFK" }));
  });

  it("a split post: the mid-article slot gets the prices, and the bar shows", async () => {
    split.getMidArticleInsertIndex.mockReturnValue(2);
    const els = await render();
    expect(of(els, ui.PriceOrCta)).toEqual([expect.objectContaining({ prices: snap, placement: "mid-article" })]);
    expect(of(els, ui.BlogPriceBar)).toEqual([expect.objectContaining({ airportCode: "JFK", fromPrice: 12.5, fromUsdLabel: false })]);
  });

  it("a short post: the end slot gets the prices", async () => {
    split.getMidArticleInsertIndex.mockReturnValue(null);
    const els = await render();
    expect(of(els, ui.PriceOrCta)).toEqual([expect.objectContaining({ prices: snap, placement: "end-of-article" })]);
  });

  it("no prices: no bar", async () => {
    prices.loadBlogPrices.mockResolvedValue(null);
    split.getMidArticleInsertIndex.mockReturnValue(2);
    expect(of(await render(), ui.BlogPriceBar)).toEqual([]);
  });

  it("records the exposure once on the price arm, with whether prices showed", async () => {
    split.getMidArticleInsertIndex.mockReturnValue(2);
    expect(of(await render(), ui.BlogPriceShown)).toEqual([{ arm: "price", airportCode: "JFK", pricesShown: true, postId: 8 }]);
    prices.loadBlogPrices.mockResolvedValue(null);
    expect(of(await render(), ui.BlogPriceShown)).toEqual([{ arm: "price", airportCode: "JFK", pricesShown: false, postId: 8 }]);
  });

  it("records the exposure on the control arm too", async () => {
    cms.getPostBySlug.mockResolvedValue(post(7));
    prices.loadBlogPrices.mockResolvedValue(null);
    split.getMidArticleInsertIndex.mockReturnValue(2);
    expect(of(await render(), ui.BlogPriceShown)).toEqual([{ arm: "control", airportCode: "JFK", pricesShown: false, postId: 7 }]);
  });

  it("gives the after() load the same 60 s ceiling as the airport page", () => {
    expect(maxDuration).toBeGreaterThanOrEqual(60);
  });
});
