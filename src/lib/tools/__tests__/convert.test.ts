/**
 * scripts/tool-pages/convert.mjs: the rules that make a standalone tool page
 * safe to mount inside the site (scoped CSS, site-relative links, removable
 * listeners) and the refusals that stop a bad page before anything is written.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConvertError,
  SCOPE_PARAMS,
  convertFolder,
  convertToolPage,
  rewriteGlobalListeners,
  rewritePageLinks,
  rewriteSiteUrls,
  scopeCss,
  staleOutput,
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

  it("also moves window.document, optional chaining and body listeners", () => {
    expect(rewriteGlobalListeners("window.document.addEventListener('a', f)")).toBe("__tp.listen(document, 'a', f)");
    expect(rewriteGlobalListeners("document?.addEventListener('a', f)")).toBe("__tp.listen(document, 'a', f)");
    expect(rewriteGlobalListeners("window.document.body.addEventListener?.('a', f)")).toBe("__tp.listen(document.body, 'a', f)");
  });

  it.each(["document['addEventListener']('a', f)", "window.top.addEventListener('a', f)", "document.querySelector('a').x; window[`addEventListener`]('a', f)"])(
    "refuses a page-wide listener it can't move: %s",
    (js) => expect(() => rewriteGlobalListeners(js)).toThrow(ConvertError),
  );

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

  it.each(["const d = document; d.addEventListener('click', f);", "((w) => w.addEventListener('resize', f))(window);", "const o = { w: window };"])(
    "refuses document or window under another name: %s",
    (js) => expect(() => convertToolPage(page({ scripts: `<script>{ ${js} }</script>` }), "parking-cost", SLUGS)).toThrow(/another name/),
  );

  it.each([
    "[window, document].forEach((t) => t.addEventListener('click', f));",
    "onscroll = f;",
    "window['onscroll'] = f;",
    "document.onclick ||= f;",
    "document.querySelector('body').addEventListener('click', f);",
    "el.ownerDocument.addEventListener('click', f);",
    "const m = matchMedia('(min-width: 1px)'); m.addEventListener('change', f);",
    "document/**/.addEventListener('click', f);",
    "window?.setTimeout(f, 1);",
    "self.setInterval(f, 1);",
  ])("refuses a listener or timer that would outlive the page: %s", (js) => {
    expect(() => convertToolPage(page({ scripts: `<script>{ ${js} }</script>` }), "parking-cost", SLUGS)).toThrow(ConvertError);
  });

  it.each([
    "<!--><img src=/x onerror=alert(1)>-->",
    "<!-- --!><img src=/x onerror=alert(1)> -->",
    '<p title="<!--"></p><img src=/x onerror=alert(1)><p title="-->"></p>',
    "<noscript><!-- </noscript><img src=/x onerror=alert(1)> --></noscript>",
  ])("markup hidden in a comment is refused or dropped, never shipped: %s", (html) => {
    let shipped = "";
    try {
      shipped = convertToolPage(page({ body: `<main><article><h1>Parking cost</h1>${html}</article></main>` }), "parking-cost", SLUGS).bodyHtml;
    } catch (e) {
      expect(e).toBeInstanceOf(ConvertError);
    }
    expect(shipped).not.toContain("onerror");
  });

  it("refuses an external script and eval", () => {
    expect(() => convertToolPage(page({ scripts: '<script src="x.js"></script>' }), "parking-cost", SLUGS)).toThrow(
      ConvertError
    );
    expect(() => convertToolPage(page({ scripts: "<script>eval('1')</script>" }), "parking-cost", SLUGS)).toThrow(
      ConvertError
    );
  });

  it.each([
    ["an unquoted handler after a slash", "<img/onerror=alert(1) src=https://x.test/a.png>"],
    ["a handler on a tag that isn't on the refused list", "<details ontoggle='x()'>t</details>"],
    ["an <svg>", "<svg/onload=alert(1)></svg>"],
    ["a <math>", "<math><mtext>x</mtext></math>"],
    ["an unquoted javascript: link", "<a href=javascript:alert(1)>x</a>"],
    ["an entity-encoded javascript: link", '<a href="&#106;avascript:alert(1)">x</a>'],
    ["a javascript: link split by a tab", '<a href="java&#9;script:alert(1)">x</a>'],
    ["a data: link", '<a href="data:text/html,x">x</a>'],
    ["a link left as a template", '<a href="${url}">x</a>'],
    ["a protocol-relative link", '<a href="//evil.test/">x</a>'],
    ["a backslash link", '<a href="/\\evil.test/">x</a>'],
    ["a tag that never closes its quote", '<p title="x>y</p>'],
    ["a closing tag hidden in an attribute", '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></p></noscript>'],
    ["the id of the tool's own wrapper", '<div id="tool-root"></div>'],
    ["the id of the tool's own script", '<div id="tool-script"></div>'],
  ])("refuses %s", (_what, markup) => {
    const body = `<main><article><h1>Parking cost</h1>${markup}</article></main>`;
    expect(() => convertToolPage(page({ body }), "parking-cost", SLUGS)).toThrow(ConvertError);
  });

  it("keeps ordinary links, with or without quotes", () => {
    const body = "<main><article><h1>Parking cost</h1><a href=#faq>a</a><a href='mailto:x@example.com'>b</a><a href=\"https://atl.com/\">c</a></article></main>";
    expect(() => convertToolPage(page({ body }), "parking-cost", SLUGS)).not.toThrow();
  });
});

describe("the committed tool pages", () => {
  it("are exactly what the committed sources produce", () => {
    const root = path.resolve(__dirname, "../../../..");
    const { files } = convertFolder(path.join(root, "scripts/tool-pages/source"));
    expect(staleOutput(path.join(root, "src/data/tools"), files)).toEqual([]);
  }, 60_000);

  it("a stale, missing or leftover file is named; line endings alone are not stale", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tools-stale-"));
    try {
      const files = new Map([["a.ts", "one\ntwo\n"], ["b.ts", "b\n"], ["c.ts", "c\n"]]);
      fs.writeFileSync(path.join(dir, "a.ts"), "one\r\ntwo\r\n");
      fs.writeFileSync(path.join(dir, "b.ts"), "edited\n");
      fs.writeFileSync(path.join(dir, "old.ts"), "// GENERATED by scripts/tool-pages/convert.mjs x\n");
      fs.writeFileSync(path.join(dir, "hand-written.ts"), "x\n");
      const stale = staleOutput(dir, files).join(" ");
      expect(stale).not.toContain("a.ts");
      expect(stale).not.toContain("hand-written.ts");
      for (const f of ["b.ts", "c.ts", "old.ts"]) expect(stale).toContain(f);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
