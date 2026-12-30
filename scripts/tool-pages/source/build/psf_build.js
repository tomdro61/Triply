// Builds hotel-night-before-flight.html from data/airports.json + data/psf.json + build/psf.tpl.html
// Run: node build/psf_build.js   (from the tool-pages folder)
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const airports = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/airports.json'), 'utf8'));
const psf = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/psf.json'), 'utf8'));

const clean = s => String(s == null ? '' : s).replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2').replace(/\s*[–—]\s*/g, ', ');
// same free-airport-transport rule as the parking cost calculator
const NO_SHUTTLE = [/^\s*no\b[^.;:]{0,20}shuttle/i, /suspended/i, /not free/i, /\bfees?\b/i, /not included/i, /not an airp/i];
const FREE_RIDE = s => /\b(valet|driver)s?\b[^.]*\b(terminal|airport)\b/i.test(s) && !/\$\s?\d|\bfees?\b|not free|\bcharge/i.test(s);
function freeTransport(raw, susp) {
  const s = clean(raw).replace(/\s+/g, ' ').trim();
  if (!s || susp) return false;
  return !NO_SHUTTLE.some(re => re.test(s)) || FREE_RIDE(s);
}
const HOTEL = /\b(hotel|inn|suites?|marriott|hilton|hyatt|sheraton|hampton|holiday|embassy|courtyard|doubletree|ramada|wyndham|crowne|radisson|best western|comfort|quality|super 8|days inn|la quinta|renaissance|westin|four points|springhill|fairfield|residence|towneplace|aloft|element|sonesta|travelodge|motel|red roof|sleep inn|candlewood|staybridge|homewood|home2|tru by|avid|clarion|econo|baymont|microtel|wingate|drury|extended stay)\b/i;

function cityOf(a) {
  const slug = (a.url || '').replace(/^https?:\/\/[^/]+/, '').split('/')[1] || '';
  return slug.replace(new RegExp('-' + a.code.toLowerCase() + '$'), '').split('-')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
// "From ~$105/night (1-night stay + up to 7-14 days parking + shuttle)" -> {from:105, days:7}
function parsePkg(t) {
  if (!t) return null;
  const m = /^From ~\$(\d+(?:\.\d+)?)\/night/i.exec(t);
  if (!m) return null;
  let days = null;
  const d = /up to (\d+)(?:-(\d+))? days/i.exec(t);
  if (d) days = Number(d[1]);           // the lower end, to be safe
  else if (/for trip duration/i.test(t)) days = 99;
  return { from: Number(m[1]), days };
}
// "2 hours before departure (2.5 hours ...)" -> 120; "90 minutes off-peak; 2 hours at peak" -> 120 (the larger)
function parseArrival(t) {
  if (!t) return 120;
  const mins = [];
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(hours?|minutes?)/gi)) mins.push(/^h/i.test(m[2]) ? Number(m[1]) * 60 : Number(m[1]));
  return mins.length ? Math.max(...mins.slice(0, 2)) : 120;
}

const DATA = [];
for (const a of airports) {
  if (a.code === 'POE' || !a.url) continue;
  const p = psf[a.code] || {};
  const lots = (a.lots || []).filter(l => typeof l.dailyRate === 'number').map(l => ({
    n: clean(l.name), r: l.dailyRate, m: l.minStay || 0,
    f: freeTransport(l.shuttle, l.shuttleSuspended) ? 1 : 0,
    h: HOTEL.test(l.name) ? 1 : 0,
  }));
  if (!lots.some(l => l.f)) continue;
  DATA.push({
    c: a.code, city: cityOf(a), name: clean(a.name), u: a.url, d: a.checked,
    pkg: parsePkg(p.priceRange), arr: parseArrival(p.arrival), arrText: clean(p.arrival || ''),
    lots,
  });
}
DATA.sort((x, y) => x.city.localeCompare(y.city) || x.c.localeCompare(y.c));

// static figures (same maths the page runs on load)
function cheapest(a, days) {
  const ok = a.lots.filter(l => l.f && !(l.m > days)).sort((x, y) => x.r - y.r);
  return ok[0] || null;
}
const withPkg = DATA.filter(a => a.pkg);
const rows = withPkg.map(a => { const l = cheapest(a, 7); return { a, park: l ? Math.round(l.r * 7) : null, extra: l ? Math.round(a.pkg.from - l.r * 7) : null }; }).filter(r => r.park != null);
const med = arr => { const s = [...arr].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : Math.round((s[n / 2 - 1] + s[n / 2]) / 2); };
const fromMed = med(withPkg.map(a => a.pkg.from));
const extraMed = med(rows.map(r => r.extra));
const fromMin = Math.min(...withPkg.map(a => a.pkg.from)), fromMax = Math.max(...withPkg.map(a => a.pkg.from));
const hotelLots = DATA.reduce((n, a) => n + a.lots.filter(l => l.h).length, 0);
const STATIC = {
  N_PKG: String(withPkg.length), N_AIR: String(DATA.length),
  FROM_MIN: '$' + fromMin, FROM_MAX: '$' + fromMax, FROM_MED: '$' + fromMed,
  EXTRA_MED: '$' + extraMed, N_HOTEL: String(hotelLots),
  N_CHEAPER: String(rows.filter(r => r.extra < 0).length),
  TABLE: [...rows].sort((x, y) => x.extra - y.extra).map(r => `<tr><td><a href="${r.a.u}">${r.a.city} (${r.a.c})</a></td><td class="num">$${r.a.pkg.from}</td><td class="num">$${r.park}</td><td class="num">${r.extra >= 0 ? '+$' + r.extra : '-$' + (-r.extra)}</td></tr>`).join(''),
};

let html = fs.readFileSync(path.join(__dirname, 'psf.tpl.html'), 'utf8');
html = html.replace('{{DATA}}', JSON.stringify(DATA).replace(/</g, '\\u003c'));
for (const [k, v] of Object.entries(STATIC)) html = html.split('{{' + k + '}}').join(v);
if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error('unfilled placeholder: ' + html.match(/\{\{[A-Z_]+\}\}/)[0]);
for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(m[1]);
fs.writeFileSync(path.join(ROOT, 'hotel-night-before-flight.html'), html);
console.log('wrote', html.length, STATIC);
console.log(rows.map(r => `${r.a.c} pkg ${r.a.pkg.from}/${r.a.pkg.days}d park7 ${r.park} extra ${r.extra}`).join('\n'));
