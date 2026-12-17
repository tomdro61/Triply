/**
 * /blog/[slug]: a merged post answers with a 308 to its survivor (src/config/blog-redirects.json),
 * keeping the query, before the CMS is asked for the post (PR #237). Guards the page wiring:
 * deleting either redirectIfMerged call, moving it below getPostBySlug or dropping the query
 * must fail here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  permanentRedirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT ${to}`);
  }),
}));
vi.mock("next/navigation", () => nav);

const cms = vi.hoisted(() => ({ getPostBySlug: vi.fn(), getContentUpdatedAt: vi.fn() }));
vi.mock("@/lib/cms", () => cms);

const sentry = vi.hoisted(() => ({ captureAPIError: vi.fn() }));
vi.mock("@/lib/sentry", () => sentry);

vi.mock("@/config/blog-redirects.json", () => ({
  default: { "ewr-parking-prices": "newark-airport-parking-rates", "ewr-parking-deals": "newark-airport-parking-rates" },
}));

// The page's UI modules are irrelevant to the redirect and pull client code; stub them.
const stub = vi.hoisted(() => () => null);
vi.mock("next/link", () => ({ default: stub }));
vi.mock("next/image", () => ({ default: stub }));
vi.mock("lucide-react", () => ({ ArrowLeft: stub }));
vi.mock("@/components/blog/RichText", () => ({ RichText: stub }));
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

import BlogPostPage, { generateMetadata } from "../page";

type Query = Record<string, string | string[] | undefined>;
const props = (slug: string, query: Query = {}) => ({
  params: Promise.resolve({ slug }),
  searchParams: Promise.resolve(query),
});
/** A searchParams promise that records whether anyone awaited it. */
const watchedQuery = () => {
  const then = vi.fn((resolve: (q: Query) => unknown) => resolve({}));
  return { then, promise: { then } as unknown as Promise<Query> };
};

const entries = [
  ["page", (p: ReturnType<typeof props>) => BlogPostPage(p)],
  ["generateMetadata", (p: ReturnType<typeof props>) => generateMetadata(p)],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  cms.getPostBySlug.mockResolvedValue(null);
});

describe.each(entries)("%s", (_name, render) => {
  it("308s a merged slug to its survivor with the query kept, before fetching the post", async () => {
    await expect(render(props("ewr-parking-prices", { utm_source: "email", tag: ["a", "b"] }))).rejects.toThrow(
      "REDIRECT /blog/newark-airport-parking-rates?utm_source=email&tag=a&tag=b",
    );
    expect(nav.permanentRedirect).toHaveBeenCalledTimes(1);
    expect(cms.getPostBySlug).not.toHaveBeenCalled();
  });

  it("matches an uppercase merged slug", async () => {
    await expect(render(props("EWR-Parking-Prices", { utm_source: "x" }))).rejects.toThrow(
      "REDIRECT /blog/newark-airport-parking-rates?utm_source=x",
    );
    expect(cms.getPostBySlug).not.toHaveBeenCalled();
  });

  it("redirects with no '?' when there is no query", async () => {
    await expect(render(props("ewr-parking-deals"))).rejects.toThrow(/^REDIRECT \/blog\/newark-airport-parking-rates$/);
  });

  it("never awaits searchParams for a post that was not merged", async () => {
    const q = watchedQuery();
    await render({ params: Promise.resolve({ slug: "some-other-post" }), searchParams: q.promise }).catch(() => undefined);
    expect(q.then).not.toHaveBeenCalled();
    expect(nav.permanentRedirect).not.toHaveBeenCalled();
    expect(cms.getPostBySlug).toHaveBeenCalledWith("some-other-post");
  });
});

describe("a missing post", () => {
  it("reports a survivor that is not published, then 404s", async () => {
    await expect(BlogPostPage(props("newark-airport-parking-rates"))).rejects.toThrow("NOT_FOUND");
    expect(sentry.captureAPIError).toHaveBeenCalledTimes(1);
    const [err, ctx] = sentry.captureAPIError.mock.calls[0];
    expect(String(err)).toContain("not published");
    // One issue for all missing survivors (a CMS-wide failure must not open one issue per slug);
    // the slug rides in the endpoint tag and the detail context.
    expect(ctx.fingerprint).toEqual(["blog-redirect-survivor-missing"]);
    expect(ctx).toMatchObject({
      endpoint: "/blog/newark-airport-parking-rates",
      statusCode: 404,
      extra: { slug: "newark-airport-parking-rates", mergedInto: 2 },
    });
  });

  it("reports the same missing survivor at most once per 5 minutes, then again with the held count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Relative and in the future: the module keeps earlier tests' report times (real clock).
      const t0 = Date.now() + 86_400_000;
      vi.setSystemTime(t0);
      const slug = "newark-airport-parking-rates";
      await BlogPostPage(props(slug)).catch(() => undefined); // may already be throttled by the test above
      sentry.captureAPIError.mockClear();
      vi.setSystemTime(t0 + 60_000);
      await BlogPostPage(props(slug)).catch(() => undefined);
      await BlogPostPage(props(slug)).catch(() => undefined);
      expect(sentry.captureAPIError).not.toHaveBeenCalled();
      vi.setSystemTime(t0 + 360_000);
      await BlogPostPage(props(slug)).catch(() => undefined);
      expect(sentry.captureAPIError).toHaveBeenCalledTimes(1);
      expect(sentry.captureAPIError.mock.calls[0][1]).toMatchObject({ extra: { heldBackSinceLast: 2 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("404s an ordinary unknown slug without an alert", async () => {
    await expect(BlogPostPage(props("no-such-post"))).rejects.toThrow("NOT_FOUND");
    expect(sentry.captureAPIError).not.toHaveBeenCalled();
  });
});
