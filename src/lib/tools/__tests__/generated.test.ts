/**
 * The generated tool modules (src/data/tools/, from scripts/tool-pages/convert.mjs).
 * The converter refuses bad pages; these checks hold the committed output to
 * the same rules with independent code, so a hand edit or a converter bug
 * still fails here.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { productionAirports } from "@/config/airports";
import { TOOL_LOADERS } from "@/data/tools";
import { TOOL_HUB } from "@/data/tools/hub";
import { TOOLS, loadTool } from "../registry";
import { wrapToolScript } from "../runtime";
import type { ToolPage } from "../types";

const DATA_DIR = path.join(process.cwd(), "src", "data", "tools");

let pages: ToolPage[] = [];
// Transforming ~3 MB of generated modules takes well over the 10 s default on a loaded machine.
beforeAll(async () => {
  const loaded = await Promise.all(TOOLS.map((t) => loadTool(t.slug)));
  pages = loaded.filter((p): p is ToolPage => p !== null);
}, 120_000);

// ─── an independent CSS selector check ─────────────────────────────────────

/** Every style-rule selector in `css` (not at-rule preludes, not keyframe steps). */
function selectorsOf(css: string): string[] {
  const out: string[] = [];
  const open: string[] = [];
  let buf = "";
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c) j += css[j] === "\\" ? 2 : 1;
      buf += css.slice(i, j + 1);
      i = j;
    } else if (c === "/" && css[i + 1] === "*") {
      i = css.indexOf("*/", i + 2) + 1;
    } else if (c === "{") {
      const prelude = buf.trim();
      const inKeyframes = open.some((p) => /^@(-webkit-)?keyframes\b/i.test(p));
      if (!prelude.startsWith("@") && !inKeyframes) {
        let depth = 0;
        let start = 0;
        for (let k = 0; k <= prelude.length; k++) {
          const ch = prelude[k];
          if (ch === "(" || ch === "[") depth++;
          else if (ch === ")" || ch === "]") depth--;
          else if ((ch === "," && depth === 0) || k === prelude.length) {
            out.push(prelude.slice(start, k).trim());
            start = k + 1;
          }
        }
      }
      open.push(prelude);
      buf = "";
    } else if (c === "}") {
      open.pop();
      buf = "";
    } else if (c === ";") {
      buf = "";
    } else {
      buf += c;
    }
  }
  return out;
}

/** Selectors that would style anything outside the .tool-page wrapper. */
function unscopedSelectors(css: string): string[] {
  return selectorsOf(css).filter((sel) => {
    const m = /^\.tool-page(?=$|[\s.:[#>+~])/.exec(sel);
    if (!m) return true;
    return /(^|[\s>+~(,])(?::root|html|body)(?![\w-])/i.test(sel.slice(m[0].length));
  });
}

describe("the CSS checker", () => {
  it("flags what would leak out of the wrapper", () => {
    expect(unscopedSelectors(":root{a:b}html,body{a:b}a{a:b}p,h1{a:b}main{a:b}*{a:b}.tool-pagex{a:b}")).toEqual([
      ":root",
      "html",
      "body",
      "a",
      "p",
      "h1",
      "main",
      "*",
      ".tool-pagex",
    ]);
    expect(unscopedSelectors("@media (x){.tool-page a,h2{a:b}}.tool-page body{a:b}")).toEqual(["h2", ".tool-page body"]);
    expect(unscopedSelectors(".tool-page{a:b}.tool-page *{a:b}@keyframes k{from{a:b}to{a:b}}")).toEqual([]);
  });
});

// ─── route patterns ────────────────────────────────────────────────────────

const toolSlugs = new Set(TOOLS.map((t) => t.slug));
const airportSlugs = new Set(productionAirports.map((a) => a.slug));

/** A site-relative href that matches a route that exists. */
function isKnownRoute(href: string): boolean {
  const p = href.replace(/[?#].*$/, "");
  if (p === "/" || p === "/tools") return true;
  const tool = /^\/tools\/([^/]+)$/.exec(p);
  if (tool) return toolSlugs.has(tool[1]);
  const airport = /^\/([^/]+)\/airport-parking$/.exec(p);
  if (airport) return airportSlugs.has(airport[1]);
  return false;
}

function hrefsIn(html: string): string[] {
  return [...html.matchAll(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => m[1] ?? m[2]);
}

/** Every string in a JSON value. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value && typeof value === "object") return Object.values(value).flatMap(stringsIn);
  return [];
}

/** Site paths a script writes as string literals or literal hrefs. */
function pathsInScript(js: string): string[] {
  const literals = [...js.matchAll(/(["'`])(\/(?:tools\b[^"'`]*|[^"'`\s/]+\/airport-parking[^"'`]*))\1/g)].map((m) => m[2]);
  const hrefs = [...js.matchAll(/href=\\?["'](\/[^"'\\$]*)/g)].map((m) => m[1]);
  return [...literals, ...hrefs];
}

describe("generated tool pages", () => {
  it("the registry, the loaders and the files on disk agree", () => {
    const slugs = TOOLS.map((t) => t.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(Object.keys(TOOL_LOADERS).sort()).toEqual([...slugs].sort());
    const files = fs
      .readdirSync(DATA_DIR)
      .filter((f) => f.endsWith(".ts") && f !== "index.ts" && f !== "hub.ts")
      .map((f) => f.replace(/\.ts$/, ""));
    expect(files.sort()).toEqual([...slugs].sort());
    expect(pages).toHaveLength(TOOLS.length);
  });

  it("every page has a title, a description and an h1, matching its summary", () => {
    for (const t of TOOLS) {
      const p = pages.find((x) => x.slug === t.slug);
      expect(p, t.slug).toBeDefined();
      expect(p).toMatchObject({ title: t.title, description: t.description, h1: t.h1, dateModified: t.dateModified });
      expect(t.title.trim(), t.slug).not.toBe("");
      expect(t.description.trim(), t.slug).not.toBe("");
      expect(t.h1.trim(), t.slug).not.toBe("");
      expect(p?.bodyHtml.match(/<h1\b/gi), t.slug).toHaveLength(1);
    }
  });

  it("no CSS selector reaches outside .tool-page, and no dark mode is left", () => {
    for (const p of pages) {
      expect(unscopedSelectors(p.css), p.slug).toEqual([]);
      expect(p.css, p.slug).not.toMatch(/prefers-color-scheme\s*:\s*dark|light-dark\(|<\/style/i);
    }
    expect(unscopedSelectors(TOOL_HUB.css)).toEqual([]);
    expect(TOOL_HUB.css).not.toMatch(/prefers-color-scheme\s*:\s*dark|light-dark\(|<\/style/i);
  });

  it('nothing that ends up inside a <script> contains "</script" or "<!--"', () => {
    for (const p of pages) {
      const texts = [p.script, ...p.data.map((d) => d.text), JSON.stringify(p.articleLd), JSON.stringify(p.faqLd)];
      for (const text of texts) expect(text, p.slug).not.toMatch(/<\/script|<!--/i);
    }
  });

  it("no absolute triplypro.com link is left in the HTML, data or script", () => {
    for (const p of pages) {
      for (const text of [p.bodyHtml, p.script, ...p.data.map((d) => d.text)]) {
        expect(text, p.slug).not.toMatch(/triplypro\.com/i);
      }
    }
    expect(TOOL_HUB.headerHtml).not.toMatch(/triplypro\.com/i);
  });

  it("every internal link points at a route that exists", () => {
    for (const p of pages) {
      const internal: string[] = [];
      for (const href of hrefsIn(p.bodyHtml)) {
        if (/^\/(?!\/)/.test(href)) internal.push(href);
        else expect(href, `${p.slug}: ${href}`).toMatch(/^(#|https:\/\/|mailto:|tel:)/);
      }
      for (const d of p.data) {
        for (const s of stringsIn(JSON.parse(d.text))) {
          if (/^\/(?!\/)/.test(s)) internal.push(s);
          internal.push(...hrefsIn(` ${s}`).filter((h) => h.startsWith("/")));
        }
      }
      internal.push(...pathsInScript(p.script));
      for (const href of internal) expect(isKnownRoute(href), `${p.slug}: ${href}`).toBe(true);
    }
  });

  it("the markup holds nothing that can run", () => {
    for (const html of [...pages.map((p) => p.bodyHtml), TOOL_HUB.headerHtml]) {
      expect(html).not.toMatch(/<\s*(?:script|style|svg|math|iframe|object|embed|textarea|template|base|link|meta)\b/i);
      for (const [tag] of html.matchAll(/<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi)) {
        const attrs = tag.replace(/"[^"]*"|'[^']*'/g, (v) => v.replace(/[\s=]/g, ""));
        const handlers = [...attrs.matchAll(/[\s/"'](on[a-z]+)\s*=\s*["']?([^"'>]*)/gi)].filter((m) => !/^returnfalse;?$/.test(m[2]));
        expect(handlers, tag).toEqual([]);
        expect(tag, tag).not.toMatch(/(?:javascript|vbscript|&#)/i);
      }
    }
  });

  it("no sentence lost its subject", () => {
    for (const p of pages) {
      expect(p.bodyHtml, p.slug).not.toMatch(/<(\w+)[^>]*\bdata-(?:stat|f)="[^"]+"[^>]*>\s*<\/\1>/);
      for (const text of stringsIn(p.faqLd)) expect(text, p.slug).not.toMatch(/ \.(?!\d)| ,|\b(?:at|for|are|says) \./);
    }
  });

  it("no page calls a price all-in or names a discount code", () => {
    for (const p of pages) expect(`${p.bodyHtml} ${p.script}`, p.slug).not.toMatch(/\ball-in\b|\$5 off/i);
  });

  it("every script compiles inside the runtime wrapper", () => {
    for (const p of pages) expect(() => new vm.Script(wrapToolScript(p.script)), p.slug).not.toThrow();
  });

  it("document and window listeners all go through __tp.listen", () => {
    for (const p of pages) {
      expect(p.script, p.slug).not.toMatch(/\b(?:document|window)\s*\.\s*addEventListener\s*\(/);
      expect(p.script, p.slug).not.toMatch(/(?<![.\w$])addEventListener\s*\(/);
    }
    // The two pages with a document-wide click handler (the "see it" links in their tables).
    for (const slug of ["airport-construction-2026", "airport-delays-by-season"]) {
      expect(pages.find((p) => p.slug === slug)?.script).toContain("__tp.listen(document, 'click'");
    }
  });

  it("the FAQ JSON-LD a script rewrites by id exists", () => {
    for (const p of pages) {
      if (/['"]faq-ld['"]/.test(p.script)) expect(p.faqLd, p.slug).not.toBeNull();
    }
  });
});
