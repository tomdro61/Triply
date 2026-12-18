/**
 * scripts/tool-pages/convert.mjs: the rules that make a standalone tool page
 * safe to mount inside the site (scoped CSS, site-relative links, removable
 * listeners) and the refusals that stop a bad page before anything is written.
 */
import { describe, expect, it } from "vitest";
import {
  ConvertError,
  SCOPE_PARAMS,
  convertToolPage,
  rewriteGlobalListeners,
  rewritePageLinks,
  rewriteSiteUrls,
  scopeCss,
} from "../../../../scripts/tool-pages/convert.mjs";
import { TOOL_SCOPE_PARAMS } from "../runtime";

const SLUGS = new Set(["parking-cost", "when-to-leave"]);

/** The CSS rules after the reset layer the scoper always puts first. */
function rules(css: string): string[] {
  return scopeCss(css).split("\n").slice(1);
}

function page({
  head = '<title>Parking Cost | Triply</title><meta name="description" content="What parking costs.">',
  body = "<main><article><h1>Parking cost</h1><p>Text</p></article></main>",
  style = "",
  scripts = "<script>{ const x = 1; }</script>",
}: { head?: string; body?: string; style?: string; scripts?: string } = {}): string {
  return `<!doctype html><html><head>${head}${style ? `<style>${style}</style>` : ""}</head><body>${body}${scripts}</body></html>`;
}

describe("scopeCss", () => {
  it("moves :root, html and body rules onto the wrapper", () => {
    expect(rules(":root{--coral:#ee5d50}html{font-size:16px}body{margin:0}")).toEqual([
      ".tool-page{--coral:#ee5d50}",
      ".tool-page{font-size:16px}",
      ".tool-page{margin:0}",
    ]);
  });

  it("prefixes every other selector, including bare elements and *", () => {
    expect(rules("*{box-sizing:border-box}a,p{color:red}h1{margin:0}main>.x{gap:1px}")).toEqual([
      ".tool-page *{box-sizing:border-box}",
      ".tool-page a,.tool-page p{color:red}",
      ".tool-page h1{margin:0}",
      ".tool-page main > .x{gap:1px}",
    ]);
  });

  it("keeps a root chain's combinator", () => {
    expect(rules("html body .x{a:b}body>main{a:b}")).toEqual([".tool-page .x{a:b}", ".tool-page > main{a:b}"]);
  });

  it("keeps [hidden]{display:none!important}, scoped", () => {
    expect(rules("[hidden]{display:none!important}")).toEqual([".tool-page [hidden]{display:none!important}"]);
  });

  it("scopes inside @media and keeps the query", () => {
    expect(rules("@media (max-width:600px){table.stack td{display:block}}")).toEqual([
      "@media (max-width:600px){.tool-page table.stack td{display:block}}",
    ]);
  });

  it("drops dark mode: the media block, light-dark(), theme switches", () => {
    const out = scopeCss(
      ":root{color-scheme:light dark;--bg:light-dark(#fff,#111)}" +
        "@media (prefers-color-scheme: dark){:root{--bg:#111}}" +
        ":root[data-theme=dark]{--bg:#111}"
    );
    expect(out).not.toMatch(/prefers-color-scheme|light-dark|data-theme|#111/);
    expect(out).toContain(".tool-page{color-scheme:light;--bg:#fff}");
  });

  it("points the Google Fonts at the site's next/font variables", () => {
    expect(rules(':root{--head:"Poppins",system-ui;--body:"Inter",sans-serif}h1{font:700 2em/1 Poppins,sans-serif}')).toEqual([
      ".tool-page{--head:var(--font-poppins),system-ui;--body:var(--font-inter),sans-serif}",
      ".tool-page h1{font:700 2em/1 var(--font-poppins),sans-serif}",
    ]);
  });

  it("refuses a root selector it can't scope", () => {
    expect(() => scopeCss(".x html{a:b}")).toThrow(ConvertError);
    expect(() => scopeCss(".x :root{a:b}")).toThrow(ConvertError);
  });

  it("refuses @import, @font-face and @layer", () => {
    expect(() => scopeCss('@import url("x.css");')).toThrow(ConvertError);
    expect(() => scopeCss("@font-face{font-family:x}")).toThrow(ConvertError);
    expect(() => scopeCss("@layer x{a{b:c}}")).toThrow(ConvertError);
  });
});

describe("links", () => {
  it("makes triplypro.com links site-relative, also JSON-escaped", () => {
    expect(rewriteSiteUrls('<a href="https://www.triplypro.com/boston-bos/airport-parking">')).toBe(
      '<a href="/boston-bos/airport-parking">'
    );
    expect(rewriteSiteUrls('"https://www.triplypro.com"')).toBe('"/"');
    expect(rewriteSiteUrls('"https:\\/\\/triplypro.com\\/x"')).toBe('"\\/x"');
    expect(rewriteSiteUrls("https://www.triplypro.com.example.org/x")).toBe("https://www.triplypro.com.example.org/x");
  });

  it("maps index.html to /tools and a page to /tools/<slug>", () => {
    expect(rewritePageLinks('href="index.html" href="when-to-leave.html#x"', SLUGS, "t")).toBe(
      'href="/tools" href="/tools/when-to-leave#x"'
    );
  });

  it("refuses a link to a page that doesn't exist", () => {
    expect(() => rewritePageLinks('href="missing-page.html"', SLUGS, "t")).toThrow(ConvertError);
  });
});

describe("rewriteGlobalListeners", () => {
  it("routes document, window and bare listeners through __tp.listen", () => {
    const out = rewriteGlobalListeners(
      "document.addEventListener('click', f); window.addEventListener('resize', g); addEventListener('hashchange', h); el.addEventListener('input', i);"
    );
    expect(out).toBe(
      "__tp.listen(document, 'click', f); __tp.listen(window, 'resize', g); __tp.listen(window, 'hashchange', h); el.addEventListener('input', i);"
    );
  });

  it("refuses a script that declares its own addEventListener", () => {
    expect(() => rewriteGlobalListeners("function addEventListener(){} addEventListener('x', f)")).toThrow(ConvertError);
  });

  it("uses the same wrapper parameters as the runtime", () => {
    expect([...SCOPE_PARAMS]).toEqual([...TOOL_SCOPE_PARAMS]);
  });
});

describe("convertToolPage", () => {
  it("converts a minimal page", () => {
    const tool = convertToolPage(
      page({
        body: '<main><article><h1>Parking cost</h1><a href="https://www.triplypro.com/boston-bos/airport-parking">BOS</a><a href="index.html">All</a></article></main>',
        style: "body{margin:0}",
        scripts:
          '<script type="application/json" id="airport-data">{"u":"https://www.triplypro.com/boston-bos/airport-parking"}</script>' +
          "<script>{ document.addEventListener('click', () => {}); }</script>",
      }),
      "parking-cost",
      SLUGS
    );
    expect(tool.title).toBe("Parking Cost");
    expect(tool.h1).toBe("Parking cost");
    expect(tool.bodyHtml).toContain('href="/boston-bos/airport-parking"');
    expect(tool.bodyHtml).toContain('href="/tools"');
    expect(tool.bodyHtml).not.toMatch(/<script|<style/);
    expect(tool.data).toEqual([{ id: "airport-data", type: "application/json", text: '{"u":"/boston-bos/airport-parking"}' }]);
    expect(tool.script).toContain("__tp.listen(document, 'click'");
    expect(tool.css).toContain(".tool-page{margin:0}");
  });

  it.each([
    ["a title", { head: '<meta name="description" content="x">' }],
    ["a description", { head: "<title>T</title>" }],
    ["an h1", { body: "<main><p>No heading</p></main>" }],
  ])("refuses a page without %s", (_what, parts) => {
    expect(() => convertToolPage(page(parts), "parking-cost", SLUGS)).toThrow(ConvertError);
  });

  it('refuses embedded data that could end its <script> ("</script" or "<!--")', () => {
    // A literal "</script" ends the block early, so it reaches the converter as broken JSON.
    for (const data of ['{"a":"</script>"}', '{"a":"<!-- x"}']) {
      const html = page({ scripts: `<script type="application/json" id="d">${data}</script><script>{}</script>` });
      expect(() => convertToolPage(html, "parking-cost", SLUGS)).toThrow(ConvertError);
    }
  });

  it('refuses JSON-LD whose text decodes to "</script"', () => {
    const ld = '{"@context":"https://schema.org","@type":"Article","headline":"<\\/script>"}';
    const html = page({
      head: `<title>T</title><meta name="description" content="x"><script type="application/ld+json">${ld}</script>`,
    });
    expect(() => convertToolPage(html, "parking-cost", SLUGS)).toThrow(/JSON-LD/);
  });

  it("refuses an unscoped selector", () => {
    expect(() => convertToolPage(page({ style: ".x body{margin:0}" }), "parking-cost", SLUGS)).toThrow(ConvertError);
  });

  it('refuses inline handlers other than "return false"', () => {
    const ok = page({ body: '<main><h1>T</h1><form onsubmit="return false"></form></main>' });
    expect(() => convertToolPage(ok, "parking-cost", SLUGS)).not.toThrow();
    const bad = page({ body: '<main><h1>T</h1><button onclick="go()">Go</button></main>' });
    expect(() => convertToolPage(bad, "parking-cost", SLUGS)).toThrow(ConvertError);
  });

  it("refuses an external script and eval", () => {
    expect(() => convertToolPage(page({ scripts: '<script src="x.js"></script>' }), "parking-cost", SLUGS)).toThrow(
      ConvertError
    );
    expect(() => convertToolPage(page({ scripts: "<script>eval('1')</script>" }), "parking-cost", SLUGS)).toThrow(
      ConvertError
    );
  });
});
