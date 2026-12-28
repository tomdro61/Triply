import { describe, expect, it } from "vitest";
import { assertBlogRedirectMap, blogRedirectTarget, queryString, resolveBlogHref, resolveBlogSlug, rewriteBlogLinks, validateBlogRedirectMap } from "../blog-redirects.mjs";
import liveMap from "../../../config/blog-redirects.json";

const map = { "ewr-parking-prices": "newark-airport-parking-rates" };

describe("assertBlogRedirectMap", () => {
  it("fails the build on a self-redirect, a chain, a bad slug or a non-object map", () => {
    expect(() => assertBlogRedirectMap(liveMap)).not.toThrow();
    expect(() => assertBlogRedirectMap({ a: "a" })).toThrow(/redirects to itself/);
    expect(() => assertBlogRedirectMap({ a: "b", b: "c" })).toThrow(/chain/);
    expect(() => assertBlogRedirectMap({ "Bad Slug": "b" })).toThrow(/not a slug/);
    expect(() => assertBlogRedirectMap({ a: "b/c" })).toThrow(/not a slug/);
    expect(validateBlogRedirectMap([])).toEqual(["must be a flat { oldSlug: newSlug } object"]);
    expect(validateBlogRedirectMap({ a: "b", c: "b" })).toEqual([]);
  });
});

describe("queryString", () => {
  it("keeps the query for the redirect, repeated keys included", () => {
    expect(queryString({ utm_source: "email", utm_campaign: "xmas 26" })).toBe("?utm_source=email&utm_campaign=xmas+26");
    expect(queryString({ tag: ["a", "b"], gone: undefined })).toBe("?tag=a&tag=b");
  });
  it("returns an empty string when there is no query", () => {
    expect(queryString({})).toBe("");
    expect(queryString(undefined)).toBe("");
  });
});

describe("resolveBlogHref", () => {
  it.each([
    ["/blog/ewr-parking-prices", "/blog/newark-airport-parking-rates"],
    ["/blog/ewr-parking-prices/", "/blog/newark-airport-parking-rates/"],
    ["/blog/ewr-parking-prices#rates", "/blog/newark-airport-parking-rates#rates"],
    ["/blog/ewr-parking-prices/?utm=x#a", "/blog/newark-airport-parking-rates/?utm=x#a"],
    ["https://www.triplypro.com/blog/ewr-parking-prices", "https://www.triplypro.com/blog/newark-airport-parking-rates"],
    ["https://triplypro.com/blog/EWR-parking-prices", "https://triplypro.com/blog/newark-airport-parking-rates"],
  ])("swaps %s", (href, want) => {
    expect(resolveBlogHref(href, map)).toBe(want);
  });

  it.each([
    "/blog/newark-airport-parking-rates",
    "/blog/ewr-parking-prices-2",
    "https://example.com/blog/ewr-parking-prices",
    "/newark-ewr/airport-parking",
    "mailto:hi@triplypro.com",
    "/blog/constructor",
    "/blog/x/sub",
  ])("leaves %s alone", (href) => {
    expect(resolveBlogHref(href, map)).toBe(href);
  });

  it("passes undefined through", () => {
    expect(resolveBlogHref(undefined, map)).toBeUndefined();
  });
});

describe("blogRedirectTarget", () => {
  it("returns the survivor for a merged slug, any case", () => {
    expect(blogRedirectTarget("ewr-parking-prices", map)).toBe("newark-airport-parking-rates");
    expect(blogRedirectTarget("EWR-Parking-Prices", map)).toBe("newark-airport-parking-rates");
  });
  it.each(["newark-airport-parking-rates", "constructor", "toString", "__proto__", ""])("returns undefined for %s", (slug) => {
    expect(blogRedirectTarget(slug, map)).toBeUndefined();
  });
  it("sends every key of the committed map to a slug that is not itself redirected", () => {
    const live = liveMap as Record<string, string>;
    for (const from of Object.keys(live)) {
      const to = blogRedirectTarget(from, live);
      expect(to).toBeTruthy();
      expect(blogRedirectTarget(to as string, live)).toBeUndefined();
    }
  });
});

/** A Lexical node, as loose as the CMS's: links carry `fields.url` and sometimes a top-level `url`. */
type LexNode = { type: string; text?: string; url?: string; fields?: { url?: string; linkType?: string; newTab?: boolean }; children?: LexNode[] };
type LexDoc = { root: LexNode };
/** The node at a path of child indexes (throws on a wrong path, which fails the test). */
const at = (doc: LexDoc, ...path: number[]): LexNode =>
  path.reduce<LexNode>((n, i) => {
    const kid = n.children?.[i];
    if (!kid) throw new Error(`no child ${i}`);
    return kid;
  }, doc.root);

describe("resolveBlogSlug", () => {
  it("gives the survivor for a merged slug and the slug itself otherwise", () => {
    expect(resolveBlogSlug("ewr-parking-prices", map)).toBe("newark-airport-parking-rates");
    expect(resolveBlogSlug("EWR-Parking-Prices", map)).toBe("newark-airport-parking-rates");
    expect(resolveBlogSlug("newark-airport-parking-rates", map)).toBe("newark-airport-parking-rates");
    expect(resolveBlogSlug("constructor", map)).toBe("constructor");
  });
});

describe("rewriteBlogLinks", () => {
  const doc: LexDoc = {
    root: {
      type: "root",
      children: [
        { type: "paragraph", children: [
          { type: "text", text: "see " },
          { type: "link", url: "/blog/ewr-parking-prices#rates", fields: { url: "https://www.triplypro.com/blog/ewr-parking-prices", newTab: false }, children: [{ type: "text", text: "rates" }] },
        ] },
        { type: "list", children: [{ type: "listitem", children: [{ type: "autolink", url: "/blog/ewr-parking-prices", children: [] }] }] },
        { type: "paragraph", children: [{ type: "link", url: "/blog/other-post", children: [] }] },
      ],
    },
  };
  it("swaps merged-post links (url and fields.url, inside lists too) and keeps the rest", () => {
    const out = rewriteBlogLinks(doc, map);
    const link = at(out, 0, 1);
    expect(link.url).toBe("/blog/newark-airport-parking-rates#rates");
    expect(link.fields).toEqual({ url: "https://www.triplypro.com/blog/newark-airport-parking-rates", newTab: false });
    expect(at(out, 1, 0, 0).url).toBe("/blog/newark-airport-parking-rates");
    expect(at(out, 2)).toBe(at(doc, 2));
  });
  it("swaps the blog engine's real link shape: fields.url with no top-level url", () => {
    // html-to-lexical.ts, hub-index.ts and booking-links.ts write links exactly like this.
    const engine: LexDoc = {
      root: { type: "root", children: [
        { type: "paragraph", children: [
          { type: "link", fields: { linkType: "custom", url: "/blog/ewr-parking-prices", newTab: false }, children: [{ type: "text", text: "rates" }] },
          { type: "link", fields: { linkType: "custom", url: "https://triplypro.com/blog/EWR-parking-prices/?utm_source=x", newTab: true }, children: [] },
          { type: "link", fields: { linkType: "custom", url: "/blog/other-post", newTab: false }, children: [] },
        ] },
      ] },
    };
    const before = JSON.stringify(engine);
    const out = rewriteBlogLinks(engine, map);
    expect(at(out, 0, 0)).toEqual({ type: "link", fields: { linkType: "custom", url: "/blog/newark-airport-parking-rates", newTab: false }, children: [{ type: "text", text: "rates" }] });
    expect("url" in at(out, 0, 0)).toBe(false); // no top-level url invented
    expect(at(out, 0, 1).fields?.url).toBe("https://triplypro.com/blog/newark-airport-parking-rates/?utm_source=x");
    expect(at(out, 0, 2)).toBe(at(engine, 0, 2));
    expect(JSON.stringify(engine)).toBe(before);
  });
  it("never mutates the input and returns it unchanged when nothing matches", () => {
    const before = JSON.stringify(doc);
    rewriteBlogLinks(doc, map);
    expect(JSON.stringify(doc)).toBe(before);
    expect(rewriteBlogLinks(doc, {})).toBe(doc);
  });
  it("passes null, undefined and root-less content through", () => {
    expect(rewriteBlogLinks(null, map)).toBeNull();
    expect(rewriteBlogLinks(undefined, map)).toBeUndefined();
    const odd = { foo: 1 };
    expect(rewriteBlogLinks(odd, map)).toBe(odd);
  });
});
