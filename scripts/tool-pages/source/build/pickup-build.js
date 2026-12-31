// Builds airport-cell-phone-lot-pickup.html from data/pickup.json + data/airports.json + build/pickup.tpl.html
// Run: node build/pickup-build.js   (logic shared with the page lives in pickup-lib.js)
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const L = require('./pickup-lib.js');
const LIB_SRC = fs.readFileSync(path.join(__dirname, 'pickup-lib.js'), 'utf8').replace(/\nif \(typeof module[^\n]*\n?$/, '\n');
const pickup = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/pickup.json'), 'utf8'));
const airports = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/airports.json'), 'utf8'));

// ---- text clean-up for display: em dashes as commas, no shouting, "verify" notes made plain
const SHOUT = { FREE: 'free', TEMPORARILY: 'temporarily', CLOSED: 'closed', NOT: 'not', UPPER: 'upper', ALL: 'all', NO: 'no', AFTER: 'after', BLACK: 'Black', BLUE: 'Blue', GREEN: 'Green', ORANGE: 'Orange', SERVICES: 'Services' };
function tidy(raw) {
  if (raw == null) return '';
  let s = String(raw).replace(/\s+/g, ' ').trim();
  let nc = false;
  s = s.replace(/\(verify on arrival\)/gi, '(check on arrival)');
  if (/not verified on|\b404\b/i.test(s)) { s = s.split(/(?<=\.)\s+/).filter(x => !/not verified on|\b404\b/i.test(x)).join(' '); nc = true; }
  s = s.replace(/\s*[—–]\s*verify before quoting\.?/gi, () => { nc = true; return ''; });
  s = s.replace(/\s*[—–]\s*verify\)/gi, ', not confirmed)');
  const sayNot = /not (stated|published|confirmed)/i.test(s);
  s = s.replace(/\s*\(verify\)/gi, () => sayNot ? '' : ' (not confirmed)');
  s = s.replace(/^verify\s*[—–]\s*/i, () => { nc = true; return ''; });
  if (/^verify\.?$/i.test(s)) return '';
  s = s.replace(/(\d)[–—](\d)/g, '$1-$2').replace(/\s*[–—]\s*/g, ', ');
  s = s.replace(/\b[A-Z]{2,}\b/g, w => SHOUT[w] || w);
  s = s.replace(/~\s?(?=\d)/g, 'about ');
  s = s.charAt(0).toUpperCase() + s.slice(1);
  if (nc) s = 'Not confirmed: ' + s.charAt(0).toLowerCase() + s.slice(1);
  return s.replace(/\s+([.,;])/g, '$1').trim();
}
const arr = v => v == null ? [] : Array.isArray(v) ? v : [v];
const human = k => { const s = k.replace(/^pickup/, '').replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/(\d)([A-Za-z])/g, '$1 $2').split(' ').map(w => w.length > 1 ? w.toLowerCase() : w).join(' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const isUrl = s => /^https?:\/\//.test(s || '');
// official pages: use the final address where the listed one redirects; skip ones that refuse automated checks
const URL_FIX = {
  'https://parking.buffaloairport.com/services/': 'https://parking.buffaloairport.com/services',
  'https://www.flykc.com/parking': 'https://flykc.com/parking',
  'https://flyrichmond.com/airport-parking': 'https://www.flyrichmond.com/airport-parking',
  'https://bradleyairport.com/directions-parking/cell-phone-lot/': null,
};

function cityOf(a) {
  const slug = (a.url || '').replace(/^https?:\/\/[^/]+/, '').split('/')[1] || '';
  return slug.replace(new RegExp('-' + a.code.toLowerCase() + '$'), '').split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
// same free-airport-transport rule as the parking cost calculator
const cleanDash = s => String(s == null ? '' : s).replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2').replace(/\s*[–—]\s*/g, ', ');
const NO_SHUTTLE = [/^\s*no\b[^.;:]{0,20}shuttle/i, /suspended/i, /not free/i, /\bfees?\b/i, /not included/i, /not an airp/i];
const FREE_RIDE = s => /\b(valet|driver)s?\b[^.]*\b(terminal|airport)\b/i.test(s) && !/\$\s?\d|\bfees?\b|not free|\bcharge/i.test(s);
function freeTransport(raw, susp) {
  const s = cleanDash(raw).replace(/\s+/g, ' ').trim();
  if (!s || susp) return false;
  return !NO_SHUTTLE.some(re => re.test(s)) || FREE_RIDE(s);
}

function lotOf(c) {
  if (!c) return null;
  const l = {};
  const count = typeof c.count === 'number' ? c.count : 0;
  l.name = tidy(c.name).replace(/\s*\(free\)$/i, '') || (count > 1 ? 'Cell phone lots (' + count + ')' : 'Cell phone lot');
  l.cost = tidy(c.cost);
  if (c.status) l.status = tidy(c.status).replace(/\.$/, '');
  if (c.alternative) l.alt = tidy(c.alternative).replace(/\.$/, '');
  if (c.hours) l.hours = tidy(c.hours);
  const lim = c.timeLimit || c.maxStay || c.maxWait; if (lim) l.limit = tidy(lim);
  if (c.capacity != null) l.capText = typeof c.capacity === 'number' ? c.capacity + ' spaces' : tidy(c.capacity);
  l.where = [...arr(c.address), ...arr(c.location), ...arr(c.locations), ...arr(c.lots)].map(tidy).filter(Boolean);
  if (!l.where.length && count) l.where = [count + ' lots; our data does not say where, so follow the airport\'s signs'];
  const dir = [...arr(c.directions), ...arr(c.access), ...arr(c.driveToTerminal).map(x => x + ' (drive)')].map(tidy).filter(Boolean);
  if (dir.length) l.dir = dir;
  const rules = tidy(c.rules); if (rules) l.rules = rules;
  const has = [...arr(c.amenities), ...arr(c.features)].map(tidy).filter(Boolean); if (has.length) l.has = has;
  if (c.evCharging) l.ev = tidy(c.evCharging);
  const tip = [tidy(c.note), c.flightStatus ? 'Flight status: ' + tidy(c.flightStatus).replace(/^./, x => x.toLowerCase()) : '', c.phone ? 'Lot phone: ' + tidy(c.phone) : ''].filter(Boolean);
  if (tip.length) l.tip = tip;
  if (isUrl(c.source)) { const u = c.source in URL_FIX ? URL_FIX[c.source] : c.source; if (u) l.src = u; }
  else if (c.source) l.srcNote = tidy(c.source);
  return l;
}

// rideshare: pickup spots and the note sentences about pickup (not fares)
const PICK = /\b(pick ?-?ups?|curbs?|zones?|doors?|levels?|signs?|garages?|walk(ing)?|app confirms|in the app|plaza|carousel|baggage|car and driver|wait times?|arrivals)\b/i;
const FARE = /\$|cheaper|surge|\bfares?\b|pric(e|es|ing)\b|flat-rate|\brates?\b|surcharge|\bfees?\b/i;
function rideOf(r) {
  if (!r) return null;
  const out = { prov: arr(r.providers).map(x => String(x).trim()).filter(Boolean), pick: [], extra: [], notes: [] };
  const add = (k, v) => {
    if (v == null) return;
    if (typeof v === 'string') { const t = tidy(v); if (t && !/^not confirmed/i.test(t)) out.pick.push(k ? human(k) + ': ' + t : t); }
    else if (Array.isArray(v)) v.forEach(x => add('', x));
    else Object.entries(v).forEach(([kk, vv]) => add(kk, vv));
  };
  add('', r.pickupLocation); add('', r.pickupLocations); add('', r.pickup);
  for (const k of Object.keys(r)) if (/^pickupTerminal/.test(k)) add(k, r[k]);
  if (r.pickupZones) out.pick.push(tidy(r.pickupZones));
  if (r.premiumPickup) out.pick.push(tidy(r.premiumPickup));
  if (r.waitTime || r.waitTimes) out.extra.push('Wait for a car: ' + tidy(r.waitTime || r.waitTimes).replace(/^typical:\s*/i, '').replace(/^./, x => x.toLowerCase()));
  if (r.pinVerification) out.extra.push(tidy(r.pinVerification));
  if (r.driverRequirement) out.extra.push(tidy(r.driverRequirement));
  for (const n of [r.note, r.notes, r.tip].filter(x => typeof x === 'string')) {
    tidy(n).split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/).forEach(s => { if (PICK.test(s) && !FARE.test(s) && !/not confirmed/i.test(s)) out.notes.push(s); });
  }
  return out;
}

const byCode = Object.fromEntries(airports.map(a => [a.code, a]));
const DATA = pickup.filter(p => p.code !== 'POE').map(p => {
  const a = byCode[p.code] || {};
  const lots = (a.lots || []).filter(l => typeof l.dailyRate === 'number');
  return {
    c: p.code, city: cityOf(a), name: tidy(p.name), d: p.checked, u: a.url || '',
    t: lots.filter(l => freeTransport(l.shuttle, l.shuttleSuspended)).length, nl: lots.length,
    l: lotOf(p.cellPhoneLot),
    curb: [tidy(p.curbside), tidy(p.freePickupDropoff)].filter(Boolean),
    rs: rideOf(p.rideshare),
  };
}).sort((x, y) => x.city.localeCompare(y.city) || x.c.localeCompare(y.c));
for (const a of DATA) { if (!a.u) throw new Error('no Triply url for ' + a.c); if (!a.city) throw new Error('no city for ' + a.c); }

// ---- static render (same functions the page runs on load)
const S = L.stats(DATA);
const FAQ = L.faq(S);
const DEF = DATA.find(a => a.c === 'EWR');
const DEF_LAND = 18 * 60 + 15, DEF_BAGS = true, DEF_INTL = false;
const ctaLine = a => a.t
  ? 'Parking for a trip of your own instead? Triply lots with free airport transport are an option at ' + L.esc(a.c) + ': <a id="cta" href="' + L.esc(a.u) + '">See today\'s prices at ' + L.esc(a.c) + ' on Triply</a>.'
  : a.nl ? 'Parking for a trip of your own instead? <a id="cta" href="' + L.esc(a.u) + '">See today\'s prices at ' + L.esc(a.c) + ' on Triply</a>.'
  : 'Parking for a trip of your own instead? Triply doesn\'t list an off-airport lot at ' + L.esc(a.c) + ' yet.';
const dates = Object.keys(S.dates).sort((x, y) => S.dates[y].length - S.dates[x].length);
const DATE_NOTE = 'Checked ' + L.dateText(dates[0]) + (dates.length > 1 ? ', except ' + L.listJoin(dates.slice(1).map(d => S.dates[d].map(L.label).join(', ') + ' on ' + L.dateText(d))) : '') + '.';
const srcList = DATA.filter(a => a.l && a.l.src).map(a => '<a href="' + L.esc(a.l.src) + '">' + L.esc(a.c) + '</a>');

const STATIC = {
  N_AIR: String(S.nAir), N_LOT: String(S.nLot),
  ANSWER: L.esc(L.answer(S)),
  OPTIONS: DATA.map(a => '<option value="' + L.esc(a.c) + '"' + (a === DEF ? ' selected' : '') + '>' + L.esc(L.label(a)) + '</option>').join(''),
  LAND: String(Math.floor(DEF_LAND / 60)).padStart(2, '0') + ':' + String(DEF_LAND % 60).padStart(2, '0'),
  LOT: L.renderLot(DEF), CURB: L.renderCurb(DEF), RIDE: L.renderRide(DEF),
  PLAN_OUT: L.renderPlan(DEF, L.plan(DEF, DEF_LAND, DEF_BAGS, DEF_INTL)),
  CTA_LINE: ctaLine(DEF),
  TABLE: L.renderTable(DATA),
  FAQ_HTML: FAQ.map((x, i) => '<details><summary>' + L.esc(x.q) + '</summary><p id="faq' + i + '">' + L.esc(x.a) + '</p></details>').join('\n'),
  FAQ_LD: L.faqLd(FAQ),
  DATE_NOTE: L.esc(DATE_NOTE),
  SRC_LIST: L.listJoin(srcList),
  GATE: String(L.PLAN.gate), BAGS: String(L.PLAN.bags), CUSTOMS: String(L.PLAN.customs), DRIVE: String(L.PLAN.drive),
};

let html = fs.readFileSync(path.join(__dirname, 'pickup.tpl.html'), 'utf8');
html = html.replace('{{DATA}}', () => JSON.stringify(DATA).replace(/</g, '\\u003c'));
html = html.replace('{{LIB}}', () => LIB_SRC);
html = html.replace('{{CTA_JS}}', () => ctaLine.toString());
for (const [k, v] of Object.entries(STATIC)) html = html.split('{{' + k + '}}').join(v);
if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error('unfilled placeholder: ' + html.match(/\{\{[A-Z_]+\}\}/)[0]);
for (const m of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) JSON.parse(m[1]);
fs.writeFileSync(path.join(ROOT, 'airport-cell-phone-lot-pickup.html'), html);
console.log('wrote', html.length, 'bytes;', DATA.length, 'airports,', S.nLot, 'with a lot; data', JSON.stringify(DATA).length, 'bytes');
if (process.argv.includes('--dump')) for (const a of DATA) console.log(a.c, JSON.stringify({ free: L.free(a.l), hours: L.hours(a.l), limit: L.limit(a.l), t: a.t, nl: a.nl }), '\n ', JSON.stringify(a.l), '\n  CURB', JSON.stringify(a.curb), '\n  RS', JSON.stringify(a.rs));
if (process.argv.includes('--faq')) { console.log(L.answer(S)); FAQ.forEach(x => console.log('Q', x.q, '\nA', x.a)); console.log(DATE_NOTE); }
