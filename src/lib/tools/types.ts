/**
 * Shapes of the generated tool modules in src/data/tools/ (written by
 * scripts/tool-pages/convert.mjs, never by hand).
 */

/** A JSON-LD object as it goes into <script type="application/ld+json">. */
export type JsonLdObject = Record<string, unknown>;

/** An embedded data block the page script reads with getElementById(id).textContent. */
export interface ToolDataBlock {
  id: string;
  type: "application/json";
  text: string;
}

/** One tool page: everything /tools/<slug> renders. */
export interface ToolPage {
  slug: string;
  /** The page title without the "| Triply" suffix (the layout template adds it). */
  title: string;
  description: string;
  h1: string;
  /** YYYY-MM-DD from the Article JSON-LD, or null when the page has none. */
  dateModified: string | null;
  articleLd: JsonLdObject | null;
  faqLd: JsonLdObject | null;
  /** The page CSS, every selector scoped under `.tool-page`. */
  css: string;
  /** The article markup, without its scripts and styles. */
  bodyHtml: string;
  /** The page script, run by the ToolRunner (src/lib/tools/runtime.ts). */
  script: string;
  data: readonly ToolDataBlock[];
}

/** The light entry the registry keeps for every tool (no HTML, CSS or script). */
export interface ToolSummary {
  slug: string;
  title: string;
  description: string;
  h1: string;
  /** The name and blurb the /tools hub shows. */
  name: string;
  blurb: string;
  dateModified: string | null;
}

/** The /tools hub page. */
export interface ToolHub {
  title: string;
  description: string;
  css: string;
  /** The hub's title block (<header> with the h1 and intro). */
  headerHtml: string;
}
