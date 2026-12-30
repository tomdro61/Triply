// Quality gate for every tool page: node build/check.js [--live]
// Checks: JSON-LD parses, inline scripts compile, banned phrases, em dashes in visible text,
// local links resolve, and (with --live) every external URL answers 200.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const live = process.argv.includes('--live');
const BANNED = [/full refund/i, /nothing added at checkout/i, /\bveterans?\b/i, /\bmilitary\b/i, /no hidden fees/i, /guarantee[ds]? (the )?(lowest|best|price|a spot|your spot)/i, /lorem/i, /\bTODO\b/, /\bundefined\b/, /\bNaN\b/];
const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html'));
const urls = new Map();
let problems = 0;
const bad = (f, msg) => { problems++; console.log(`FAIL ${f}: ${msg}`); };
for (const f of pages) {
  const html = fs.readFileSync(path.join(ROOT, f), 'utf8');
  for (const m of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try { JSON.parse(m[1]); } catch (e) { bad(f, 'JSON-LD does not parse: ' + e.message); }
  }
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    try { new Function(m[1]); } catch (e) { bad(f, 'inline script does not compile: ' + e.message); }
  }
  // visible text = html minus scripts, styles and tags
  const text = html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ');
  const ld = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join(' ');
  for (const re of BANNED) { const m = re.exec(text) || re.exec(ld); if (m) bad(f, `banned phrase "${m[0]}" near: ${(text.slice(Math.max(0, m.index - 60), m.index + 60)).replace(/\s+/g, ' ')}`); }
  if (/\u2014/.test(text)) bad(f, 'em dash in visible text');
  // a figure that came out empty leaves "At  it says" or " ." behind
  for (const m of html.matchAll(/<(\w+)[^>]*\bdata-(?:stat|f)="([^"]+)"[^>]*>\s*<\/\1>/g)) bad(f, 'empty figure ' + m[2]);
  for (const m of ld.matchAll(/[^".]{0,50}(?: \.(?!\d)| ,|\bat \.|\bfor \.|\bare \.)/g)) bad(f, 'broken sentence in the FAQ data: ' + m[0]);
  if (/\ball-in\b|takes \$5 off/i.test(html)) bad(f, 'says "all-in" (prices are before taxes) or names a $5 code');
  if (!/<title>[^<]{10,}<\/title>/.test(html)) bad(f, 'missing title');
  if (!/<meta name="description" content="[^"]{50,}"/.test(html)) bad(f, 'missing or short meta description');
  if (!/<meta name="viewport"/.test(html)) bad(f, 'missing viewport');
  if ((html.match(/<h1[\s>]/g) || []).length !== 1) bad(f, 'needs exactly one h1');
  for (const m of html.matchAll(/href="([^"#]+)"/g)) {
    const u = m[1];
    if (/^https?:/.test(u)) { if (!/fonts\.(googleapis|gstatic)\.com/.test(u)) urls.set(u, (urls.get(u) || new Set()).add(f)); }
    else if (!/^(mailto|tel):/.test(u) && !u.includes('${') && !u.includes("' +") && !fs.existsSync(path.join(ROOT, u.split('?')[0]))) bad(f, 'broken local link ' + u);
  }
  // URLs inside embedded data (booking links)
  for (const m of html.matchAll(/"(https:\/\/www\.triplypro\.com\/[^"\\]+)"/g)) urls.set(m[1], (urls.get(m[1]) || new Set()).add(f));
}
console.log(`${pages.length} pages, ${urls.size} external URLs, ${problems} problems`);
if (live) {
  (async () => {
    let dead = 0;
    for (const [u, fs_] of urls) {
      let status = 0;
      try { const r = await fetch(u, { method: 'GET', redirect: 'manual' }); status = r.status; } catch (e) { status = 'ERR ' + e.message; }
      if (status !== 200) { dead++; console.log(`URL ${status} ${u} (in ${[...fs_].join(', ')})`); }
    }
    console.log(`live check: ${urls.size - dead} ok, ${dead} not 200`);
    process.exit(problems || dead ? 1 : 0);
  })();
} else process.exit(problems ? 1 : 0);
