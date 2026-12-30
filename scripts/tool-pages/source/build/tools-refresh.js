// Refreshes the 8 hand-built tool pages from data/airports.json:
//   1. swaps the embedded airport data for the current data/airports.json
//   2. loads each page once in headless Chrome and writes the JS-computed intro, FAQ answers and FAQ JSON-LD
//      back into the static HTML, so the page without JS says what the JS computes.
// The page files themselves are the templates (no separate .tpl). Exits non-zero on the first problem.
// Usage (from tool-pages): node build/tools-refresh.js [page.html]
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const ROOT = path.join(__dirname, '..');
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
// What each page computes on load: elements by attribute or id (plain-text content) and whether it rebuilds the FAQ JSON-LD (#faq-ld).
const PAGES = {
  'airport-parking-cost-calculator.html': {attrs: ['data-stat'], ids: [], ld: true},
  'long-term-airport-parking-cost.html': {attrs: ['data-faq'], ids: ['answer', 'src-date'], ld: true},
  '24-hour-airport-shuttle-parking.html': {attrs: ['data-faq'], ids: ['answer', 'src-date'], ld: true},
  'airport-trip-cost-calculator.html': {attrs: ['data-f'], ids: [], ld: true},
  'train-bus-or-park-at-the-airport.html': {attrs: ['data-f'], ids: [], ld: true},
  'compare-nearby-airports-parking.html': {attrs: [], ids: ['answer-figures', 'faq-ny', 'faq-dc'], ld: true},
  'park-or-rideshare-to-the-airport.html': {attrs: [], ids: ['answer-figures'], ld: false},
  'when-to-leave-for-the-airport.html': {attrs: [], ids: [], ld: false, noPrerender: true},
};
const DATA_RE = /(<script (?:type="application\/json" id="airport-data"|id="airports" type="application\/json")>)[\s\S]*?(<\/script>)/;
const dec = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, '\u00a0').replace(/&hellip;/g, '…').replace(/&amp;/g, '&');
const enc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const die = msg => { console.error('tools-refresh FAILED: ' + msg); process.exit(1); };

const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'airports.json'), 'utf8'));
if (!Array.isArray(data) || !data.length) die('data/airports.json is empty');
const blob = JSON.stringify(data).replace(/<\//g, '<\\/');
if (!fs.existsSync(CHROME)) die('Chrome not found at ' + CHROME + ' (set CHROME=...)');

function dump(file){
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-refresh-'));
  const r = cp.spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--user-data-dir=' + prof, '--virtual-time-budget=5000', '--dump-dom', 'file:///' + path.join(ROOT, file).replace(/\\/g, '/')],
    {encoding: 'utf8', maxBuffer: 1 << 26, timeout: 180000});
  if (r.error || !r.stdout || !/<\/html>/i.test(r.stdout)) die(file + ': headless Chrome returned no page' + (r.error ? ' (' + r.error.message + ')' : ''));
  return r.stdout;
}

const only = process.argv[2];
for (const [file, cfg] of Object.entries(PAGES)){
  if (only && file !== only) continue;
  const fp = path.join(ROOT, file);
  let src = fs.readFileSync(fp, 'utf8');
  if (!DATA_RE.test(src)) die(file + ': no embedded airport data block');
  src = src.replace(DATA_RE, (m, a, b) => a + blob + b);
  fs.writeFileSync(fp, src);
  if (cfg.noPrerender){ console.log('  ' + file + ': data refreshed (no computed intro or FAQ on this page)'); continue; }

  const dom = dump(file);
  const changes = [];
  const sels = cfg.attrs.map(a => [a, '[^"]+']).concat(cfg.ids.map(i => ['id', i]));
  for (const [attr, val] of sels){
    const re = new RegExp('(<([a-z]+)\\b[^>]*\\b' + attr + '="(' + val + ')"[^>]*>)([^<]*)(</\\2>)', 'g');
    const got = {}; let m;
    const domRe = new RegExp(re.source, 'g');
    while ((m = domRe.exec(dom))) (got[m[3]] = got[m[3]] || []).push(dec(m[4]));
    const seen = {};
    src = src.replace(re, (all, open, tag, v, inner, close) => {
      const k = (seen[v] = (seen[v] || 0) + 1) - 1;
      const nv = got[v] && got[v][k];
      if (nv == null) die(file + ': page did not render ' + attr + '="' + v + '"');
      if (!nv.trim() && inner.trim()) die(file + ': ' + attr + '="' + v + '" rendered empty');
      if (dec(inner) !== nv) changes.push(attr + '=' + v);
      return open + enc(nv) + close;
    });
    if (!Object.keys(seen).length) die(file + ': nothing in the page matched ' + attr + '=' + val);
  }
  if (cfg.ld){
    const m = dom.match(/<script type="application\/ld\+json" id="faq-ld">([\s\S]*?)<\/script>/);
    if (!m) die(file + ': no #faq-ld in rendered page');
    let obj; try { obj = JSON.parse(m[1]); } catch (e) { die(file + ': rendered FAQ JSON-LD does not parse: ' + e.message); }
    if (!obj.mainEntity || !obj.mainEntity.length) die(file + ': rendered FAQ JSON-LD has no questions');
    const old = src.match(/<script type="application\/ld\+json" id="faq-ld">([\s\S]*?)<\/script>/);
    if (!old) die(file + ': no #faq-ld in source');
    if (old[1].trim() !== JSON.stringify(obj, null, 1).replace(/<\//g, '<\\/').trim().replace(/\n/g, old[1].includes('\r\n') ? '\r\n' : '\n')) changes.push('faq-ld');
    const eol = src.includes('\r\n') ? '\r\n' : '\n';
    const txt = JSON.stringify(obj, null, 1).replace(/<\//g, '<\\/').replace(/\n/g, eol);
    src = src.replace(/(<script type="application\/ld\+json" id="faq-ld">)[\s\S]*?(<\/script>)/, (a, o, c) => o + eol + txt + eol + c);
  }
  fs.writeFileSync(fp, src);
  console.log('  ' + file + ': data refreshed, prerendered' + (changes.length ? ' (changed: ' + changes.join(', ') + ')' : ' (no text changes)'));
}
