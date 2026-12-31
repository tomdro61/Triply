// Builds airport-tipping-calculator.html and airport-ev-charging-parking.html from the templates in this folder.
// Usage: node build/build-tip-ev.js
const fs = require('fs'), path = require('path');
const B = __dirname, OUT = path.join(B, '..');
const extras = JSON.parse(fs.readFileSync(path.join(OUT, 'data', 'airport-extras.json'), 'utf8'));
const airports = JSON.parse(fs.readFileSync(path.join(OUT, 'data', 'airports.json'), 'utf8'));
const ref = fs.readFileSync(path.join(OUT, 'airport-parking-cost-calculator.html'), 'utf8');
const style = ref.match(/<style>[\s\S]*?<\/style>/)[0];
const EXTRA = `
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}
@media (max-width:420px){.grid2{grid-template-columns:1fr}}
.stepper{display:flex;align-items:stretch;max-width:220px}
.stepper input{flex:1;width:100%;min-height:48px;text-align:center;font:600 18px var(--body);color:var(--ink);background:var(--bg);border:1.5px solid var(--line);border-left:0;border-right:0;-moz-appearance:textfield;appearance:textfield}
.stepper input::-webkit-outer-spin-button,.stepper input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
.step{min-width:48px;min-height:48px;font:600 20px var(--body);color:var(--ink);background:var(--soft);border:1.5px solid var(--line);cursor:pointer}
.step:first-child{border-radius:10px 0 0 10px}.step:last-child{border-radius:0 10px 10px 0}
.money-in{display:flex;align-items:center;gap:8px;max-width:220px}
.money-in span{font-weight:600;font-size:18px}
.money-in input{flex:1;width:100%;min-height:48px;font:16px var(--body);color:var(--ink);background:var(--bg);border:1.5px solid var(--line);border-radius:10px;padding:10px 12px}
.stepper input:focus,.money-in input:focus{border-color:var(--coral);outline:none;box-shadow:0 0 0 3px rgba(238,93,80,.25)}
.ride-box{margin-top:10px}
.ride-box[hidden]{display:none}
.diff-item{margin-bottom:4px;overflow-wrap:anywhere}
.bar-total.small{font-size:14px;white-space:normal;text-align:right;max-width:45%}
.meta b{color:var(--ink);font-weight:600}
.plain{list-style:none;padding:0;margin:10px 0 0;font-size:14px;color:var(--muted)}
.plain li{margin-bottom:4px;overflow-wrap:anywhere}
.caveat{font-weight:500}
[hidden]{display:none!important}
td,th{overflow-wrap:anywhere}
`;
const CSS = style.replace('</style>', EXTRA + '</style>');

// helpers shared with the other tool pages
const clean = s => String(s == null ? '' : s).replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2').replace(/\s*[–—]\s*/g, ', ');
function cityOf(a){ const slug = (a.url || '').replace(/^https?:\/\/[^/]+/, '').split('/')[1] || ''; return slug.replace(new RegExp('-' + a.code.toLowerCase() + '$'), '').split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '); }
function shortShuttle(s){ if (!s) return ''; s = clean(s).replace(/\b([a-z]{2,})([A-Z][a-z]+)/g, '$1. $2').replace(/\s+/g, ' ').trim(); if (s.length <= 90) return s; const cut = s.slice(0, 88); return cut.slice(0, cut.lastIndexOf(' ')).replace(/[,.;:]$/, '') + '…'; }
function distText(d){ if (!d) return ''; d = clean(d).replace(/\s*\(.*?\)\s*/g, '').trim(); return /from/i.test(d) ? d : d + ' from the airport'; }
const NO_SHUTTLE = [/^\s*no\b[^.;:]{0,20}shuttle/i, /suspended/i, /not free/i, /\bfees?\b/i, /not included/i, /not an airp/i];
const FREE_RIDE = s => /\b(valet|driver)s?\b[^.]*\b(terminal|airport)\b/i.test(s) && !/\$\s?\d|\bfees?\b|not free|\bcharge/i.test(s);
function shuttleWarning(raw, suspended){
  const s = clean(raw).replace(/\s+/g, ' ').trim();
  if (suspended && !/suspended/i.test(s)) return 'Shuttle suspended';
  if (!s) return 'No shuttle details listed';
  if (!NO_SHUTTLE.some(re => re.test(s)) || FREE_RIDE(s)) return '';
  const parts = s.split(/(?<=[.;!])\s+/);
  let w = parts.find(p => NO_SHUTTLE.some(re => re.test(p))) || parts[0];
  w = w.replace(/[.;!]+$/, '');
  if (w.length > 80){ const c = w.slice(0, 78); w = c.slice(0, c.lastIndexOf(' ')).replace(/[,.;:]$/, '') + '…'; }
  return w;
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const load = f => { const src = fs.readFileSync(path.join(B, f), 'utf8'); return {src, lib:new Function(src + '; return ' + src.match(/^const (\w+)/)[1] + ';')()}; };
const {normalize} = require('./ev-norm.js');

const byCode = Object.fromEntries(airports.map(a => [a.code, a]));
const base = extras.map(e => { const a = byCode[e.code] || {}; return {e, a, c:e.code, city:cityOf({url:a.url, code:e.code}) || e.code, name:clean(e.name || a.name).replace(/\s+/g, ' ').trim(), url:a.url || ''}; });

function fill(tpl, S, blocks){
  let html = tpl;
  Object.keys(blocks).forEach(k => { html = html.split('{{' + k + '}}').join(blocks[k]); });
  html = html.replace(/\{\{(\w+)\}\}/g, (m, k) => { if (S[k] == null){ if (['FAQLD', 'CSS', 'DATA', 'LIB'].includes(k)) return m; throw new Error('missing stat ' + k); } return esc(S[k]); });
  // FAQ JSON-LD from the filled FAQ text, so crawlers see the same figures
  const faq = html.match(/<div id="faq">([\s\S]*?)<\/div>/)[1];
  const un = s => s.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const items = [...faq.matchAll(/<summary>([\s\S]*?)<\/summary><p>([\s\S]*?)<\/p>/g)].map(m => ({'@type':'Question', name:un(m[1]), acceptedAnswer:{'@type':'Answer', text:un(m[2])}}));
  const ld = JSON.stringify({'@context':'https://schema.org', '@type':'FAQPage', mainEntity:items}, null, 1).replace(/</g, '\\u003c');
  html = html.replace('{{FAQLD}}', ld).replace('{{CSS}}', blocks.CSS || CSS);
  if (/\{\{\w+\}\}/.test(html)) throw new Error('unfilled ' + html.match(/\{\{\w+\}\}/)[0]);
  return html;
}
const blob = d => JSON.stringify(d).replace(/<\//g, '<\\/').replace(/[\u2028\u2029]/g, ' ');

// ---------- tipping page ----------
{
  const {src, lib:L} = load('tip-lib.js');
  const DATA = base.map(b => ({c:b.c, city:b.city, name:b.name, url:b.url, d:b.e.checked, lots:!!(b.a.lots && b.a.lots.length), t:Object.fromEntries(Object.entries(b.e.tippingGuide || {}).map(([k, v]) => [k, clean(v)]))}));
  const S = L.stats(DATA);
  const rows = L.diffs(DATA).map(r => '<tr><td data-label="Airport"><div><span>' + esc(r.a.c) + '</span><small>' + esc(r.a.city) + '</small></div></td><td data-label="What the guide says"><div>' +
    r.items.map(i => '<div class="diff-item"><b>' + esc(i.label) + ': </b>' + esc(i.v) + '</div>').join('') + '</div></td></tr>').join('\n');
  const tpl = fs.readFileSync(path.join(B, 'tip.tpl.html'), 'utf8');
  const html = fill(tpl, S, {DIFFROWS:rows, DATA:blob(DATA), LIB:src, CSS});
  fs.writeFileSync(path.join(OUT, 'airport-tipping-calculator.html'), html, {encoding:'utf8'});
  console.log('wrote airport-tipping-calculator.html', html.length, 'bytes');
  console.log('TIP SURVEY', JSON.stringify(L.survey(DATA)));
  console.log('TIP STATS', JSON.stringify(S, null, 1));
}

// ---------- EV page ----------
{
  const {src, lib:L} = load('ev-lib.js');
  const DATA = base.map(b => {
    const lots = (b.a.lots || []).filter(l => typeof l.dailyRate === 'number' && (l.amenities || []).some(m => /\bEV charging\b/i.test(m))).map(l => {
      const warn = shuttleWarning(l.shuttle, l.shuttleSuspended);
      return {n:clean(l.name), r:l.dailyRate, min:l.minStay && l.minStay > 1 ? l.minStay : 0, ev:clean(l.amenities.find(m => /\bEV charging\b/i.test(m))), warn, dist:distText(l.distance), sh:warn ? '' : shortShuttle(l.shuttle)};
    });
    return {c:b.c, city:b.city, name:b.name, url:b.url, d:b.e.checked, pd:b.a.checked || '', hasLots:!!(b.a.lots && b.a.lots.length), nLots:(b.a.lots || []).length, ev:normalize(b.e.evCharging), lots};
  });
  const S = L.stats(DATA);
  const freeRows = L.freeRows(DATA).map(r => '<tr><td data-label="Airport"><div><span>' + esc(r.a.c) + '</span><small>' + esc(r.a.city) + '</small></div></td><td data-label="Where charging is free"><div><span>' + esc(r.where.join('; ')) + '</span></div></td><td data-label="Total listed"><div><span>' + esc(r.total || 'Not given') + '</span></div></td></tr>').join('\n');
  const lotRows = L.lotRows(DATA).map(r => '<tr><td data-label="Airport"><div><span>' + esc(r.a.c) + '</span><small>' + esc(r.a.city) + '</small></div></td><td data-label="Lot"><div><span>' + esc(r.l.n) + '</span><small>Listing says: ' + esc(r.l.ev) + '</small><small><a href="' + esc(r.a.url) + '">See ' + esc(r.a.c) + ' on Triply</a></small></div></td><td data-label="Daily rate" class="num"><div><span>' + esc(L.rate(r.l.r)) + '</span>' + (r.l.min ? '<small>' + r.l.min + '-day minimum</small>' : '') + '</div></td></tr>').join('\n');
  const sources = base.filter(b => b.e.evCharging && /^https:\/\/[^\s"]+$/.test(b.e.evCharging.source || '')).map(b => '<a href="' + esc(b.e.evCharging.source) + '">' + esc(b.city + ' (' + b.c + ')') + '</a>');
  const SOURCES = sources.length < 2 ? sources.join('') : sources.slice(0, -1).join(', ') + ' and ' + sources[sources.length - 1];
  const tpl = fs.readFileSync(path.join(B, 'ev.tpl.html'), 'utf8');
  const html = fill(tpl, S, {FREEROWS:freeRows, LOTROWS:lotRows, SOURCES, DATA:blob(DATA), LIB:src, CSS});
  fs.writeFileSync(path.join(OUT, 'airport-ev-charging-parking.html'), html, {encoding:'utf8'});
  console.log('wrote airport-ev-charging-parking.html', html.length, 'bytes');
  console.log('EV STATS', JSON.stringify(S, null, 1));
}
