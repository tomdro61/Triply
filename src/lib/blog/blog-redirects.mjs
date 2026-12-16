// Blog redirect map helpers (plan v3.2 W2, roadmap v3.4 B-3). Plain ESM so next.config.mjs
// and the TypeScript app can share one implementation. The map itself is
// src/config/blog-redirects.json: a flattened { oldSlug: newSlug } (no chains, no loops).

/**
 * Throws when the map breaks a rule. A bad entry is a permanent (308) redirect browsers cache:
 * next.config calls this so `next build` fails loudly rather than ship it. The redirects themselves
 * are answered by the blog post page (blogRedirectTarget).
 * @param {unknown} map
 */
export function assertBlogRedirectMap(map) {
  const problems = validateBlogRedirectMap(map);
  if (problems.length) throw new Error(`src/config/blog-redirects.json: ${problems.join('; ')}`);
}

/**
 * Where a merged post now lives: the survivor's slug, or undefined when `slug` is not merged.
 * The blog post page answers a merged slug with a 308 to the survivor. That serves the map from
 * the page instead of next.config `redirects()`, so the map can hold thousands of merges
 * (Dec 2026 consolidation) without hitting Vercel's per-deployment route limit.
 * @param {string} slug
 * @param {Record<string, string>} map
 * @returns {string | undefined}
 */
export function blogRedirectTarget(slug, map) {
  if (!slug) return undefined;
  const key = slug.toLowerCase();
  return Object.hasOwn(map, key) ? map[key] : undefined; // never a prototype member ("constructor")
}

/**
 * A Next.js page's searchParams as "?a=1&b=2" ("" when empty), so a redirect keeps the query
 * (utm tags on old links). Repeated keys stay repeated; undefined values are dropped.
 * @param {Record<string, string | string[] | undefined> | undefined} searchParams
 * @returns {string}
 */
export function queryString(searchParams) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(searchParams ?? {})) {
    for (const one of Array.isArray(v) ? v : [v]) if (one !== undefined) qs.append(k, one);
  }
  const out = qs.toString();
  return out ? `?${out}` : "";
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The map's rules, checked at build time (the vitest file alone is not a gate without CI):
 * a flat object, slug -> slug, no self-redirect, no chain (a key that is also a destination).
 * @param {unknown} map
 * @returns {string[]} problems, empty when the map is sound
 */
export function validateBlogRedirectMap(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return ["must be a flat { oldSlug: newSlug } object"];
  const problems = [];
  const entries = Object.entries(map);
  const destinations = new Set(entries.map(([, to]) => to));
  for (const [from, to] of entries) {
    if (!SLUG.test(from)) problems.push(`key "${from}" is not a slug`);
    if (typeof to !== "string" || !SLUG.test(to)) problems.push(`value for "${from}" is not a slug`);
    if (from === to) problems.push(`"${from}" redirects to itself`);
    if (destinations.has(from)) problems.push(`"${from}" is both a source and a destination (chain) — flatten it`);
  }
  return problems;
}

const BLOG_PATH = /^(?<prefix>(?:https?:\/\/(?:www\.)?triplypro\.com)?\/blog\/)(?<slug>[a-z0-9]+(?:-[a-z0-9]+)*)(?<slash>\/?)(?<rest>[?#].*)?$/i;

/**
 * Render-time link swap: a link to a merged post points straight at its destination, so the
 * page never sends readers or crawlers through a redirect. Absolute (triplypro.com, with or
 * without www) and relative hrefs, trailing slash, query and #fragment are kept as written.
 * Anything that is not a /blog/<slug> link is returned unchanged.
 * @param {string | undefined} href
 * @param {Record<string, string>} map
 * @returns {string | undefined}
 */
export function resolveBlogHref(href, map) {
  if (!href) return href;
  const m = BLOG_PATH.exec(href);
  if (!m || !m.groups) return href;
  const key = m.groups.slug.toLowerCase();
  const dest = Object.hasOwn(map, key) ? map[key] : undefined; // never a prototype member ("constructor")
  if (!dest) return href;
  return `${m.groups.prefix}${dest}${m.groups.slash}${m.groups.rest ?? ""}`;
}

/**
 * Server-side link swap over a Lexical document: returns a copy in which every link node's url
 * (and fields.url) that points at a merged post points at its survivor instead. Runs on the
 * server so the client never downloads the whole map (thousands of merges since Dec 2026).
 * Nodes without a changed link are returned as-is; the input is never mutated.
 * @template T
 * @param {T} content
 * @param {Record<string, string>} map
 * @returns {T}
 */
export function rewriteBlogLinks(content, map) {
  const walk = (node) => {
    if (!node || typeof node !== "object") return node;
    let out = node;
    if (node.type === "link" || node.type === "autolink") {
      const url = resolveBlogHref(node.url, map);
      const fieldsUrl = node.fields ? resolveBlogHref(node.fields.url, map) : undefined;
      if (url !== node.url || (node.fields && fieldsUrl !== node.fields.url)) {
        out = { ...node, url, ...(node.fields ? { fields: { ...node.fields, url: fieldsUrl } } : {}) };
      }
    }
    if (Array.isArray(node.children)) {
      const kids = node.children.map(walk);
      if (kids.some((k, i) => k !== node.children[i])) out = { ...out, children: kids };
    }
    return out;
  };
  if (!content || typeof content !== "object" || !content.root) return content;
  const root = walk(content.root);
  return root === content.root ? content : { ...content, root };
}
