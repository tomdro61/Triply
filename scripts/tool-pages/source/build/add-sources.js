// Add (or refresh) an "Official sources by airport" list on every tool page: for each airport,
// the official page behind each fact the page uses, with the date it was checked. Reads the
// `sources` field that make-data.js copies from each master airport file (sourcesChecked).
// Idempotent: the block sits between <!--official-sources--> markers and is replaced each run.
// Usage: node build/add-sources.js   (run last in rebuild-all.sh, before check.js)
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const A = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'airports.json'), 'utf8'));

const RATES = /rate|parking|onairport/i, TRANSIT = /transit|train|bus|rail/i, RIDE = /rideshare|taxi|uber|lyft/i;
const PAGES = {
  'airport-parking-cost-calculator.html': [RATES],
  'long-term-airport-parking-cost.html': [RATES],
  '24-hour-airport-shuttle-parking.html': [RATES],
  'compare-nearby-airports-parking.html': [RATES],
  'airport-parking-lot-finder.html': [RATES],
  'hotel-night-before-flight.html': [RATES, /park.?sleep|hotel|security|peak|arrival/i],
  'airport-trip-cost-calculator.html': [RATES, TRANSIT, RIDE, /toll/i],
  'train-bus-or-park-at-the-airport.html': [RATES, TRANSIT],
  'park-or-rideshare-to-the-airport.html': [RATES, RIDE, TRANSIT],
  'when-to-leave-for-the-airport.html': [/security|tsa|peak|arrival|checkpoint/i],
  'which-terminal-is-my-airline.html': [/terminal|airline/i],
  'busiest-days-to-fly.html': [/peak|busiest|security/i],
  'airport-tipping-calculator.html': [/tip/i],
  'airport-ev-charging-parking.html': [/\bev\b|charg/i],
  'airport-construction-2026.html': [/construct|project/i],
  'airport-delays-by-season.html': [/weather|delay|construct/i],
  'how-far-is-the-airport.html': [TRANSIT, RIDE, /distance|road|toll/i],
  'airport-amenities-guide.html': [/amenit|wifi|wi-fi|lounge|luggage|pet/i],
  'airport-cell-phone-lot-pickup.html': [/cell|pickup|curb/i, RIDE],
  'airport-parking-checklist.html': [RATES],
};
const LABEL = { onAirportRates: 'parking rates', ev: 'EV charging', evCharging: 'EV charging', wifi: 'wifi' };
const label = k => LABEL[k] || k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; } };
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const M = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const day = d => { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d || ''); return m ? `${Number(m[3])} ${M[Number(m[2]) - 1]} ${m[1]}` : null; };
const city = a => ((a.url || '').replace(/^https?:\/\/[^/]+/, '').split('/')[1] || '').replace(new RegExp('-' + a.code.toLowerCase() + '$'), '')
  .split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') || a.name;

// Dates written into the text itself, so no page can claim an older or newer check than its data has.
const REBUILT = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'page-date.json'), 'utf8')).rebuilt;
const counts = {}; A.forEach(a => { counts[a.checked] = (counts[a.checked] || 0) + 1; });
const main = Object.keys(counts).sort((x, y) => counts[y] - counts[x])[0];
const others = A.filter(a => a.checked !== main).map(a => `${city(a)} (${a.code}) on ${day(a.checked)}`);
const ALL_CHECKED = day(main) + (others.length ? ', except ' + others.join(' and ') : '');
const DATE = '\\d{1,2} [A-Z][a-z]+ 2026';
const CHECKED_RE = new RegExp(`(checked )${DATE}(?:, except [A-Z][A-Za-z ]+ \\([A-Z]{3}\\) on ${DATE}(?: and [A-Z][A-Za-z ]+ \\([A-Z]{3}\\) on ${DATE})*)?`, 'g');
// Pages whose own text names the check date (the others compute it from the data). The nearby-airports page
// lists its airports, none of which is an exception.
const STATIC_DATES = { 'airport-parking-lot-finder.html': day(main), 'park-or-rideshare-to-the-airport.html': ALL_CHECKED, 'when-to-leave-for-the-airport.html': ALL_CHECKED, 'compare-nearby-airports-parking.html': day(main) };
function stamp(file, html) {
  html = html.replace(/("date(?:Modified|Published)": ?")\d{4}-\d\d-\d\d(")/g, (m, a, b) => a + REBUILT + b)
    .replace(new RegExp(`((?:Written by Triply, |Last updated ))${DATE}`, 'g'), (m, a) => a + day(REBUILT));
  // Fallback text of a date the page script fills in, for readers without JavaScript.
  html = html.replace(new RegExp(`(<span data-stat="dates">)${DATE}(</span>)`, 'g'), (m, a, b) => a + ALL_CHECKED + b);
  if (STATIC_DATES[file]) {
    // the computed FAQ answers (ids faq-*) and scripts read the data themselves
    html = html.split(/(<script(?! type="application\/ld)[\s\S]*?<\/script>)/).map((part, i) => (i % 2 ? part : part.replace(CHECKED_RE, (m, a) => a + STATIC_DATES[file]))).join('');
    if (/\b7 Dec(ember)? 2026/.test(html)) throw new Error(file + ': an old check date is left in the text');
  }
  return html;
}

let pages = 0, links = 0;
for (const [file, wants] of Object.entries(PAGES)) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) { console.log('missing page', file); process.exitCode = 1; continue; }
  const rows = [];
  for (const a of [...A].sort((x, y) => city(x).localeCompare(city(y)))) {
    const s = a.sources || {};
    const items = Object.entries(s).filter(([k, v]) => v && host(v.url) && wants.some(re => re.test(k)));
    if (!items.length) continue;
    const latest = items.map(([, v]) => v.checkedOn).sort().pop();
    rows.push(`<li><b>${esc(city(a))} (${a.code})</b>: ` + items.map(([k, v]) =>
      `<a href="${esc(v.url)}" rel="noopener">${esc(host(v.url))}</a> (${esc(label(k))})`).join(', ') + (day(latest) ? `; checked ${day(latest)}` : '') + '.</li>');
    links += items.length;
  }
  let html = fs.readFileSync(p, 'utf8');
  html = html.replace(/(?:\r?\n)?<!--official-sources-->[\s\S]*?<!--\/official-sources-->/, ''); // \r?: a Windows checkout has CRLF
  html = stamp(file, html);
  if (rows.length) {
    const block = `\n<!--official-sources--><details class="official-sources"><summary>Official sources by airport (${rows.length})</summary>` +
      `<ul class="sources">${rows.join('')}</ul></details><!--/official-sources-->`;
    // the heading text can also appear inside a page script; use the first one outside any <script>
    const scripts = [...html.matchAll(/<script[\s\S]*?<\/script>/g)].map(m => [m.index, m.index + m[0].length]);
    const inScript = i => scripts.some(([a, b]) => i >= a && i < b);
    let h = -1; for (let i = html.indexOf('<h2>Sources and method</h2>'); i >= 0; i = html.indexOf('<h2>Sources and method</h2>', i + 1)) if (!inScript(i)) { h = i; break; }
    let at = h >= 0 ? html.indexOf('</ul>', h) + 5 : html.lastIndexOf('</main>');
    if (inScript(at - 1)) at = html.lastIndexOf('</main>');
    if (at < 5) { console.log('no place to insert in', file); process.exitCode = 1; continue; }
    html = html.slice(0, at) + block + html.slice(at);
  }
  fs.writeFileSync(p, html);
  pages++;
  console.log(`${file}: ${rows.length} airports cited`);
}
console.log(`${pages} pages, ${links} source links`);
