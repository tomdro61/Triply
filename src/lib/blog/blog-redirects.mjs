// @ts-check
// Blog redirect map helpers (plan v3.2 W2, roadmap v3.4 B-3). Plain ESM so next.config.mjs
// and the TypeScript app can share one implementation. The map itself is
// src/config/blog-redirects.json: a flattened { oldSlug: newSlug } (no chains, no loops).

/**
 * Throws when the map breaks a rule. Every entry is a permanent (308) redirect, and search engines
 * treat a 308 as a permanent move (they drop the old URL and pass its standing to the target), so a bad
 * entry must never ship: next.config calls this so `next build` fails loudly instead. The redirects themselves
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
 * The slug a post now lives at: the survivor when `slug` was merged, otherwise `slug` itself.
 * For CMS fields that name another post (parentSlug, hubSlug), so breadcrumbs and guide links
 * point at a live page, not at a 308 (before the merged posts are drafted) or nothing (after).
 * @param {string} slug
 * @param {Record<string, string>} map
 * @returns {string}
 */
export function resolveBlogSlug(slug, map) {
  return blogRedirectTarget(slug, map) ?? slug;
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

// Groups: 1 prefix (origin + /blog/), 2 slug, 3 trailing slash, 4 query/#fragment. Numbered, not named:
// tsconfig targets ES2017, which has no named capture groups.
const BLOG_PATH = /^((?:https?:\/\/(?:www\.)?triplypro\.com)?\/blog\/)([a-z0-9]+(?:-[a-z0-9]+)*)(\/?)([?#].*)?$/i;

/**
 * Render-time link swap: a body link to a merged post points straight at its destination, so post
 * bodies never send readers or crawlers through a redirect (cards and related lists still do, until
 * the merged posts are drafted). Absolute (triplypro.com, with or
 * without www) and relative hrefs, trailing slash, query and #fragment are kept as written.
 * Anything that is not a /blog/<slug> link is returned unchanged.
 * @param {string | undefined} href
 * @param {Record<string, string>} map
 * @returns {string | undefined}
 */
export function resolveBlogHref(href, map) {
  if (!href) return href;
  const m = BLOG_PATH.exec(href);
  if (!m) return href;
  const [, prefix, slug, slash, rest] = m;
  const dest = blogRedirectTarget(slug, map);
  if (!dest) return href;
  return `${prefix}${dest}${slash}${rest ?? ""}`;
}

/**
 * A Lexical node as far as the link swap cares. The blog engine writes links as
 * `{ type: 'link', fields: { linkType: 'custom', url, newTab }, children }` with no top-level url
 * (html-to-lexical.ts, hub-index.ts, booking-links.ts); older or hand-made nodes may carry `url`.
 * @typedef {{ type?: unknown, url?: string, fields?: { url?: string } & Record<string, unknown>, children?: unknown[] } & Record<string, unknown>} LexicalNode
 */

/**
 * Server-side link swap over a Lexical document: returns a copy in which every link node's
 * fields.url (and top-level url, when present) that points at a merged post points at its survivor
 * instead. Runs on the server so the client never downloads the whole map (thousands of merges since
 * Dec 2026). Nodes without a changed link are returned as-is; the input is never mutated.
 * @template T
 * @param {T} content
 * @param {Record<string, string>} map
 * @returns {T}
 */
export function rewriteBlogLinks(content, map) {
  /** @param {unknown} value @returns {unknown} */
  const walk = (value) => {
    if (!value || typeof value !== "object") return value;
    const node = /** @type {LexicalNode} */ (value);
    /** @type {LexicalNode} */
    let out = node;
    if (node.type === "link" || node.type === "autolink") {
      const url = resolveBlogHref(node.url, map);
      const fields = node.fields;
      const fieldsUrl = fields ? resolveBlogHref(fields.url, map) : undefined;
      const urlChanged = url !== node.url;
      const fieldsChanged = !!fields && fieldsUrl !== fields.url;
      if (urlChanged || fieldsChanged) {
        out = { ...node };
        if (urlChanged) out.url = url;
        if (fields && fieldsChanged) out.fields = { ...fields, url: fieldsUrl };
      }
    }
    const children = node.children;
    if (Array.isArray(children)) {
      const kids = children.map(walk);
      if (kids.some((k, i) => k !== children[i])) out = { ...out, children: kids };
    }
    return out;
  };
  if (!content || typeof content !== "object" || !("root" in content)) return content;
  const doc = /** @type {{ root: unknown }} */ (content);
  const root = walk(doc.root);
  return root === doc.root ? content : /** @type {T} */ ({ ...doc, root });
}
