// Builds airport-construction-2026.html and airport-delays-by-season.html.
// Usage: node build/cw-build.js   (logic shared with the pages lives in cw-lib.js)
const fs = require('fs'), path = require('path');
const B = __dirname, OUT = path.join(B, '..');
const L = require('./cw-lib.js');
const extras = JSON.parse(fs.readFileSync(path.join(OUT, 'data', 'airport-extras-2.json'), 'utf8'));
const airports = JSON.parse(fs.readFileSync(path.join(OUT, 'data', 'airports.json'), 'utf8'));
const ref = fs.readFileSync(path.join(OUT, 'airport-parking-cost-calculator.html'), 'utf8');
const BASE_CSS = ref.match(/<style>([\s\S]*?)<\/style>/)[1];
const LIB_SRC = fs.readFileSync(path.join(B, 'cw-lib.js'), 'utf8');
const REBUILT = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'page-date.json'), 'utf8')).rebuilt;
const TODAY = new Date(REBUILT + 'T00:00:00Z');
const TODAY_TXT = TODAY.toLocaleDateString('en-GB', {day:'numeric', month:'long', year:'numeric', timeZone:'UTC'});
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

// ---------- text cleaning ----------
function unverify(s){
  const orig = s; let u = false; const hit = () => { u = true; return ''; };
  s = String(s == null ? '' : s)
    .replace(/\s*Current \d{4} status\s*[\u2014\u2013]\s*verify\.?/gi, () => hit())
    .replace(/\s*[\u2014\u2013]\s*verify on [^)]+(?=\))/gi, () => hit())
    .replace(/\s*[\u2014\u2013]\s*verify phase, cost and dates/gi, () => { u = true; return ', phase, cost and dates not confirmed'; })
    .replace(/\s*[\u2014\u2013]\s*verify\.?(?=\s*$|\))/gi, () => hit())
    .replace(/\s*\((?:Wikipedia)?\s*\)/g, '')
    .replace(/\s*\(verify\)/gi, () => hit())
    .replace(/\s*\(verify [^)]*\)/gi, () => hit())
    .replace(/^verify\s*[\u2014\u2013]\s*/i, () => hit())
    .replace(/^verify (.+)$/i, (m, r) => { u = true; return r + ' not confirmed'; })
    .replace(/\s*[\u2014\u2013]\s*verify (on |current )?/gi, (m, w) => '. Check ' + (w && /current/i.test(w) ? 'current ' : ''))
    .replace(/\btell readers to check\b/gi, 'check');
  s = s.trim(); if (u && /[.!?]\s*$/.test(String(orig)) && !/[.!?)]$/.test(s)) s += '.';
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return {s, u};
}
const CAPS = /\b(COMPLETED|COMPLETE|IN PROGRESS|UNDER CONSTRUCTION|APPROVED|PLANNED|OPENING SOON|OPENING|ANNOUNCED|CANCELLED|TEMPORARILY CLOSED|CLOSED|STUDY|NOT|ONLY|NO)\b/g;
function clean(s){
  s = String(s == null ? '' : s)
    .replace(/\s*\((?=[^)]*\$)(?=[^)]*\b(garage|surface|valet|economy)\b)[^)]*\)/gi, '')   // on-airport rate figures: prices come only from airports.json
    .replace(/\b(20\d\d)-(\d\d)-(\d\d)\b/g, (m, y, mo, d) => (+d) + ' ' + MON[+mo - 1] + ' ' + y)
    .replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1-$2').replace(/([A-Za-z])\u2013([A-Za-z])/g, '$1-$2').replace(/\s*[\u2013\u2014]\s*/g, ', ')
    .replace(CAPS, (m, w, i, str) => { const pre = str.slice(0, i); const start = !pre.trim() || /[.:;(!?]\s*$/.test(pre); const low = m.toLowerCase(); return start ? low.charAt(0).toUpperCase() + low.slice(1) : low; })
    .replace(/\bnavigating\b/g, 'getting around').replace(/\bnavigate\b/g, 'get around').replace(/\bseamlessly\b/g, 'directly').replace(/\bnavigational\b/g, 'navigation').replace(/\bseamless\b/g, 'smooth').replace(/\bhassle-free\b/gi, 'easy')
    .replace(/\s+/g, ' ').replace(/\s+([,.;)])/g, '$1').replace(/,\s*,/g, ',').replace(/\.\s*\./g, '.').trim();
  return s;
}
const dropRates = s => String(s == null ? '' : s).replace(/\s*\((?=[^)]*\$)(?=[^)]*\b(garage|surface|valet|economy)\b)[^)]*\)/gi, '');
const C = s => { const v = unverify(s); return {s:clean(v.s), u:v.u}; };
function label(k){
  const s = k.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([0-9])([A-Z][a-z])/g, '$1 $2').replace(/([0-9])([a-z]{2,})/g, '$1 $2').replace(/([a-z])([0-9])/g, '$1 $2').replace(/([0-9])([A-Z]{2,})/g, '$1 $2');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------- dates: end of the latest "end" date named in a text ----------
const MONTH = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const QUAL = '(early|mid|late|end of|spring|summer|fall|autumn|winter|Q[1-4]|first half|second half|H[12])';
const DATE_RE = new RegExp('(?:\\b' + QUAL + '(?:[\\s-]+(?:to[\\s-]+)?' + QUAL + ')?[\\s-]+(?:of\\s+)?)?(?:\\b' + MONTH + '\\.?\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?,?\\s+)?)?~?\\b((?:19|20)\\d\\d)\\b', 'gi');
const END_CUE = /(completion|completing|finish(?:ing|es)?|opening|opens|to open|reopening|reopens|through|thru|until|close-?out|operational by|wrap\w*|ends?|ending)\b/gi;
const START_CUE = /(as of|opened|reopened|begin\w*|began|start\w*|groundbreak\w*|broke ground|breaking ground|ground broken|effective|since|launched|demoli\w*|closed|closure|awarded|announced|approved|released)\b/gi;
function periodEnd(q1, q2, mon, day, year){
  const y = +year, q = (q2 || q1 || '').toLowerCase();
  if (mon){ const m = MON.indexOf(mon.slice(0, 3).replace(/^./, c => c.toUpperCase())); return day ? new Date(Date.UTC(y, m, +day)) : new Date(Date.UTC(y, m + 1, 0)); }
  const md = {early:[3,30], mid:[7,31], late:[11,31], 'end of':[11,31], spring:[4,31], summer:[7,31], fall:[10,30], autumn:[10,30], q1:[2,31], q2:[5,30], q3:[8,30], q4:[11,31], 'first half':[5,30], h1:[5,30], 'second half':[11,31], h2:[11,31]};
  if (q === 'winter') return new Date(Date.UTC(y + 1, 1, 28));
  const v = md[q] || [11, 31];
  return new Date(Date.UTC(y, v[0], v[1]));
}
function lastCue(s){
  let e = -1, st = -1, m;
  const er = new RegExp(END_CUE.source, 'gi'), sr = new RegExp(START_CUE.source, 'gi');
  while ((m = er.exec(s))) e = m.index;
  while ((m = sr.exec(s))) st = m.index;
  return e > st ? 'end' : st > e ? 'start' : '';
}
// returns the latest cued end date, or null
function endDate(text, nameText){
  let best = null; const re = new RegExp(DATE_RE.source, 'gi'); let m;
  const consider = d => { if (!best || d > best) best = d; };
  while ((m = re.exec(text))){
    const pre = text.slice(Math.max(0, m.index - 45), m.index).split(/[.;]\s/).pop();
    const ranged = /([-\u2013]|\bto|\bthrough|\bthru|\buntil)\s*(early|mid|late)?\s*$/i.test(pre);
    if (ranged || lastCue(pre) === 'end') consider(periodEnd(m[1], m[2], m[3], m[4], m[5]));
  }
  if (nameText){ const r2 = new RegExp(DATE_RE.source, 'gi'); while ((m = r2.exec(nameText))) if (lastCue(nameText.slice(0, m.index)) !== 'start') consider(periodEnd(m[1], m[2], m[3], m[4], m[5])); }
  return best;
}
const NOT_DONE = '(?!\\s+(rebuild|reconstruction|redevelopment|demolition|overhaul|renovation))';
const DONE_RE = new RegExp('\\bCOMPLETED?\\b|(^|\\(|[\\u2014\\u2013]\\s|\\.\\s)(Completed?|Opened|Reopened)\\b' + NOT_DONE + '|\\b(has|have) ended\\b');
function flagOf(raw, name){
  if (/\bCANCELL?ED\b/.test(raw)) return 'x';
  if (DONE_RE.test(raw) || new RegExp('\\b(Complete|Completed|completed)\\b' + NOT_DONE).test(name || '')) return 'd';
  const d = endDate(raw, name);
  return d && d < TODAY ? 'p' : '';
}

// ---------- projects ----------
function topLevel(s, sep){ let depth = 0; for (let i = 0; i < s.length; i++){ const c = s[i]; if (c === '(') depth++; else if (c === ')') depth = Math.max(0, depth - 1); else if (!depth && s.startsWith(sep, i)) return i; } return -1; }
function splitProject(raw){
  let i = raw.indexOf(' \u2014 ');
  if (i > 0 && i < 140) return [raw.slice(0, i), raw.slice(i + 3)];
  i = topLevel(raw, ': ');
  if (i > 2 && i <= 60) return [raw.slice(0, i), raw.slice(i + 2)];
  if (raw.length > 60){
    i = topLevel(raw, ' (');
    if (i >= 8){ const close = raw.indexOf(')', i); if (close > i){ const inner = raw.slice(i + 2, close), rest = raw.slice(close + 1).replace(/^[\s,.;]+/, ''); return [raw.slice(0, i), inner + (rest ? ', ' + rest : '')]; } }
    for (const sep of ['; ', '. ']){ i = topLevel(raw, sep); if (i >= 20) return [raw.slice(0, i), raw.slice(i + 2)]; }
  }
  return [raw, ''];
}
function project(p){
  if (typeof p === 'string'){
    const [t0, d0] = splitProject(dropRates(p)); const t = C(t0), d = C(d0);
    return {t:t.s.replace(/[.,;:]$/, ''), d:d.s, w:'', f:flagOf(p, t0), u:t.u || d.u};
  }
  const tl = p.timeline, lines = [], dateLines = [];
  if (typeof tl === 'string') { lines.push(tl); dateLines.push(tl); }
  else if (tl && typeof tl === 'object') Object.keys(tl).forEach(k => { const v = label(k).replace(/^(.)(.*)$/, (m, a, b) => a + b.toLowerCase()) + ': ' + tl[k]; lines.push(v); if (!/original|start|location|status/i.test(k)) dateLines.push(v); });
  const d = [p.scope, p.impact, p.travelerImpact].filter(Boolean).map(x => /[.!?]$/.test(x.trim()) ? x.trim() : x.trim() + '.').join(' ');
  const doneKey = tl && typeof tl === 'object' && Object.keys(tl).some(k => /^(completed|opened)$/i.test(k)) && !Object.keys(tl).some(k => /revised|target|reopening|fullCompletion/i.test(k));
  const t = C(p.name), dd = C(d), w = C(lines.join('; '));
  return {t:t.s, d:dd.s, w:w.s, f:doneKey ? 'd' : flagOf(dateLines.join('; ')), u:t.u || dd.u || w.u};
}

// ---------- data ----------
const byCode = Object.fromEntries(airports.map(a => [a.code, a]));
const cityOf = (url, code) => ((url || '').replace(/^https?:\/\/[^/]+/, '').split('/')[1] || '').replace(new RegExp('-' + code.toLowerCase() + '$'), '').split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') || code;
const head = e => { const a = byCode[e.code] || {}; return {c:e.code, n:clean(e.name), city:cityOf(a.url, e.code), url:a.url || '', lots:(a.lots || []).length > 0, ck:e.checked}; };

const CONS = extras.map(e => {
  const c = e.construction2026 || {}, st = C(c.status), ti = C(c.travelImpact || c.travelAdvice2026 || '');
  const x = [];
  if (c.travelImpact && c.travelAdvice2026) { const v = C(c.travelAdvice2026); x.push([v.s, flagOf(c.travelAdvice2026)]); }
  if (c.airTrainClosures2026) Object.keys(c.airTrainClosures2026).forEach(k => { const raw = c.airTrainClosures2026[k]; const v = C(raw); x.push([(/mitigation/i.test(k) ? 'During AirTrain closures: ' : 'AirTrain closure: ') + v.s, /mitigation/i.test(k) ? '' : flagOf(raw.replace(/:.*$/, ''))]); });
  const p = (c.projects || []).map(project);
  const tl = c.timeline && typeof c.timeline === 'object' ? Object.keys(c.timeline).map(k => { const raw = String(c.timeline[k]); const v = C(raw); return [label(k), v.s, /^(COMPLETED?|Completed?|Opened|Reopened)\b|\(COMPLETED?\)/.test(raw) || /completed/i.test(k) ? 'd' : flagOf(label(k) + ': ' + raw)]; }) : [];
  return Object.assign(head(e), {st:st.s, u:st.u || p.some(q => q.u) || tl.some(t => /verify/i.test(String(c.timeline[Object.keys(c.timeline).find(k => label(k) === t[0])]))), ti:ti.s, x, p, tl,
    done:(c.completedProjects || []).map(s => C(s).s), r:(e.roads || []).map(s => clean(s))});
});

// Airports whose construction plans the 11 Dec 2026 fact-check could not confirm on an official page:
// show no project claims for them, only a pointer to the airport's own site.
const FC_CONS = (() => { try { return JSON.parse(fs.readFileSync(path.join(OUT, 'data', 'construction-unconfirmed.json'), 'utf8')).airports; } catch (e) { throw new Error('data/construction-unconfirmed.json: ' + e.message); } })();
CONS.forEach(a => {
  const r = FC_CONS[a.c];
  if (!r || r.verdict !== 'unverified') return;
  const src = r.sources && r.sources.construction;
  let host = ''; try { host = new URL(src).hostname.replace(/^www\./, ''); } catch (e) {}
  Object.assign(a, {st:'We could not confirm ' + a.city + '\'s construction plans on the airport\'s own site when we checked on 11 December 2026' + (host ? ', so check ' + host + ' before you travel' : '') + '.',
    u:false, ti:'', x:[], p:[], tl:[], done:[]});
});

const WLABEL = {onTimeRate:'On-time rate', historicalReputation:'Delay record', delayRate:'Delay rate', holidayDelayRate:'Holiday delay rate', totalFlightsTracked:'Flights tracked',
  climate:'Climate', commonDisruptions:'Common disruptions', bestMonths:'Best months', worstMonths:'Worst months', note:'Good to know',
  winterNote:'Winter', winterWeather:'Winter weather', winterWeatherNote:'Winter weather', winterImpact:'Winter storms', iceStormNote:'Ice storms', blizzardNote:'Blizzards',
  lakeEffectSnow:'Lake-effect snow', polarVortex:'Polar vortex', extremeCold:'Extreme cold', norEastersNote:"Nor'easters", snowNote:'Snow', inversionNote:'Winter inversions', winterFog:'Winter fog',
  springStorms:'Spring storms', springFog:'Spring fog', tornadoNote:'Tornadoes', juneGloom:'June gloom', summerThunderstorms:'Summer thunderstorms', summerStorms:'Summer storms',
  thunderstormNote:'Thunderstorms', summerHeat:'Summer heat', extremeHeat:'Extreme heat', heatNote:'Heat', dustStorms:'Dust storms', monsoonSeason:'Monsoon season',
  hurricaneNote:'Hurricanes', fogNote:'Fog', fogImpact:'Fog', coastalFog:'Coastal fog', rainNote:'Rain', floodingNote:'Flooding', santaAnaWinds:'Santa Ana winds', altitudeNote:'Altitude',
  hubEffect:'Knock-on delays', cascadingEffect:'Knock-on delays', singleRunwayNote:'Runway limits', singleRunwayImpact:'Single runway', riverVisualApproach:'River approach',
  runwayClosureHistory:'Past runway closure', runwayIssue:'Runway', faaCapReduction:'FAA flight caps', earlyMorningTip:'Early flights'};
const WX = extras.map(e => {
  const w = e.weatherPatterns || {};
  const f = Object.keys(w).map(k => { let v = w[k]; v = Array.isArray(v) ? v.join(', ') : typeof v === 'number' ? v.toLocaleString('en-US') : v; return [k, WLABEL[k] || label(k), C(v).s]; }).filter(x => x[2]);
  return Object.assign(head(e), {f});
});

// ---------- page shell ----------
const EXTRA_CSS = `
[hidden]{display:none!important}
mark{background:rgba(238,93,80,.2);color:inherit;padding:0 2px;border-radius:3px}
.fig{color:var(--coral-ink);font-weight:600}
.sum{font-size:16px;margin:4px 0 8px}
.impact{background:var(--soft);border-radius:12px;padding:12px 14px;margin:14px 0}
.impact h3{margin:0 0 6px}
.impact p{margin:0 0 8px;overflow-wrap:anywhere}
.plist{list-style:none;padding:0;margin:8px 0 0}
.pitem{border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:10px}
.pitem.hit{border-left:4px solid var(--coral)}
.pitem.done .pname{color:var(--muted)}
.pname{font-weight:600;margin:0 0 4px;overflow-wrap:anywhere}
.pitem .meta{margin:0 0 4px}
.meta b{color:var(--ink);font-weight:600}
.tag{white-space:normal}
table.kd th{font-family:var(--body);font-weight:600;font-size:14px;width:42%;overflow-wrap:anywhere}
table.kd td{overflow-wrap:anywhere}
.roads{columns:2;column-gap:24px;padding-left:18px;font-size:15px;margin:6px 0 0}
@media (max-width:460px){.roads{columns:1}}
.donelist{margin-top:10px}
.donelist ul{font-size:15px;color:var(--muted);padding-left:18px}
.linkbtn{background:none;border:0;padding:0 6px 0 0;min-height:44px;min-width:44px;font:600 16px var(--head);color:var(--coral-ink);text-decoration:underline;cursor:pointer;text-align:left}
td small{display:block}
.mini{display:flex;align-items:center;gap:8px;width:100%}
.minibar{flex:1;height:8px;background:var(--soft);border-radius:5px;overflow:hidden;min-width:50px}
.minibar span{display:block;height:100%;background:var(--coral)}
.mutd{color:var(--muted)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr));gap:10px;margin:8px 0 6px}
.card{border:1px solid var(--line);border-radius:12px;padding:10px 12px;background:var(--card)}
.card h4{font:600 15px var(--head);margin:0 0 4px}
.card p{margin:0 0 4px;font-size:15px;overflow-wrap:anywhere}
.card .bigfig{font:700 30px/1.15 var(--head);color:var(--coral-ink);margin:0}
.card.good{border-left:4px solid var(--good)}
.card.bad{border-left:4px solid var(--coral)}
.card.muted{color:var(--muted)}
.mstrip{display:grid;grid-template-columns:repeat(12,1fr);gap:3px;margin:8px 0 6px}
.mc{display:flex;align-items:center;justify-content:center;height:34px;border-radius:6px;background:var(--soft);font:600 13px var(--body);color:var(--muted)}
.mc.best{background:var(--good);color:#fff}
.mc.worst{background:var(--coral);color:#fff}
.mc.both{background:repeating-linear-gradient(45deg,var(--good) 0 6px,var(--coral) 6px 12px);color:#fff}
@media (prefers-color-scheme: dark){.mc.best{color:#141622}}
.legend{font-size:14px;color:var(--muted);display:flex;gap:6px 10px;flex-wrap:wrap;align-items:center;margin:0 0 10px}
.key{display:inline-block;width:14px;height:14px;border-radius:3px;margin-right:4px;vertical-align:-2px}
.key.best{background:var(--good)}.key.worst{background:var(--coral)}.key.both{background:repeating-linear-gradient(45deg,var(--good) 0 4px,var(--coral) 4px 8px)}
.rank{list-style:none;padding:0}
.rank .fill{background:var(--coral)}
table.mt{table-layout:fixed;font-size:13px}
table.mt th,table.mt td{padding:0;border-bottom:0;text-align:center}
table.mt thead th{font:600 12px var(--body);color:var(--muted);padding:4px 0}
table.mt tbody th{width:60px;text-align:left}
table.mt td.mc{height:30px;border:2px solid var(--bg);border-radius:6px}
table.mt .linkbtn{font-size:15px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.advice{border-left:4px solid var(--coral);padding:4px 0 4px 14px;margin:14px 0}
.ctabox{margin-top:14px;padding-top:12px;border-top:1px solid var(--line)}
.ctabox h3{margin-top:0}
`;
const COMBO_JS = `
  const input = $('ap-input'), list = $('ap-list');
  let matches = [], active = -1;
  const label = a => a.c + ', ' + a.city + ' (' + a.n + ')';
  DATA.forEach(a => { a.search = (a.c + ' ' + a.city + ' ' + a.n).toLowerCase(); });
  function openList(q){
    q = (q || '').trim().toLowerCase();
    matches = DATA.filter(a => !q || a.search.includes(q));
    matches.sort((x, y) => (y.c.toLowerCase() === q) - (x.c.toLowerCase() === q) || x.c.localeCompare(y.c));
    list.textContent = ''; active = matches.length ? 0 : -1;
    if (!matches.length){ const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No airport matches. Try a code like ORD or a city like Chicago.'; list.appendChild(li); }
    matches.forEach(a => {
      const li = document.createElement('li'); li.id = 'ap-opt-' + a.c; li.setAttribute('role', 'option');
      const c = document.createElement('span'); c.className = 'c'; c.textContent = a.c;
      const n = document.createElement('span'); n.className = 'n'; n.textContent = a.city + ', ' + a.n;
      li.append(c, n);
      li.addEventListener('mousedown', e => { e.preventDefault(); choose(a); });
      list.appendChild(li);
    });
    list.hidden = false; input.setAttribute('aria-expanded', 'true'); mark();
  }
  function mark(){
    [...list.querySelectorAll('[role=option]')].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    const el = matches[active] && document.getElementById('ap-opt-' + matches[active].c);
    if (el){ input.setAttribute('aria-activedescendant', el.id); el.scrollIntoView({block:'nearest'}); } else input.removeAttribute('aria-activedescendant');
  }
  function closeList(){ list.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
  function choose(a){ state.code = a.c; save(); input.value = label(a); closeList(); render(); }
  input.addEventListener('focus', () => { input.select(); openList(''); });
  input.addEventListener('input', () => openList(input.value));
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown'){ e.preventDefault(); if (list.hidden) openList(''); else if (matches.length){ active = (active + 1) % matches.length; mark(); } }
    else if (e.key === 'ArrowUp'){ e.preventDefault(); if (matches.length){ active = (active - 1 + matches.length) % matches.length; mark(); } }
    else if (e.key === 'Enter'){ if (!list.hidden && matches[active]){ e.preventDefault(); choose(matches[active]); } }
    else if (e.key === 'Escape'){ closeList(); input.value = label(current()); }
  });
  input.addEventListener('blur', () => { closeList(); input.value = label(current()); });
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('.linkbtn[data-code]');
    if (!b) return;
    const a = DATA.find(x => x.c === b.dataset.code); if (!a) return;
    choose(a); const t = $('tool'); if (t && t.scrollIntoView) t.scrollIntoView({behavior:'smooth', block:'start'}); input.focus({preventScroll:true}); closeList();
  });
  function fillStats(S){
    document.querySelectorAll('[data-stat]').forEach(el => { if (S[el.dataset.stat] != null) el.textContent = S[el.dataset.stat]; });
    const ld = {'@context':'https://schema.org','@type':'FAQPage', mainEntity:[...document.querySelectorAll('#faq details')].map(d => ({'@type':'Question', name:d.querySelector('summary').textContent.trim(), acceptedAnswer:{'@type':'Answer', text:d.querySelector('p').textContent.trim()}}))};
    $('faq-ld').textContent = JSON.stringify(ld);
  }
`;
const COMBO_HTML = `<div class="field">
    <label class="label" for="ap-input" id="ap-label">Airport</label>
    <div class="combo">
      <input id="ap-input" type="text" role="combobox" autocomplete="off" spellcheck="false" aria-autocomplete="list" aria-expanded="false" aria-controls="ap-list" placeholder="Type a code or city, e.g. ORD or Chicago" value="__LABEL__">
      <ul id="ap-list" role="listbox" aria-labelledby="ap-label" hidden></ul>
    </div>
  </div>`;
const esc = L.esc;
// replace <span data-stat="k">...</span> contents with computed values (static copy for crawlers)
function fillStatic(html, S){ return html.replace(/(<span data-stat="(\w+)">)[^<]*(<\/span>)/g, (m, a, k, b) => S[k] != null ? a + esc(S[k]) + b : m); }
function faqLd(html){
  const qs = [...html.match(/<div id="faq">([\s\S]*?)<\/div>/)[1].matchAll(/<summary>([\s\S]*?)<\/summary><p>([\s\S]*?)<\/p>/g)];
  const txt = s => s.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
  return JSON.stringify({'@context':'https://schema.org','@type':'FAQPage', mainEntity:qs.map(q => ({'@type':'Question', name:txt(q[1]), acceptedAnswer:{'@type':'Answer', text:txt(q[2])}}))}, null, 1);
}
function page(o){
  const body = fillStatic(o.body, o.stats);
  const article = {'@context':'https://schema.org','@type':'Article', headline:o.h1, description:o.desc, dateModified:REBUILT, datePublished:REBUILT, author:{'@type':'Organization', name:'Triply'}, publisher:{'@type':'Organization', name:'Triply', url:'https://www.triplypro.com'}};
  const data = JSON.stringify(o.data).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(o.title)}</title>
<meta name="claude:search" content="${esc(o.search)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${esc(o.desc)}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Poppins:wght@600;700&display=swap" rel="stylesheet">
<script type="application/ld+json">
${JSON.stringify(article, null, 1)}
</script>
<script type="application/ld+json" id="faq-ld">
${faqLd(body)}
</script>
<style>${BASE_CSS}${EXTRA_CSS}</style>
</head>
<body>
<main>
<article>
${body}
</article>
</main>
<script type="application/json" id="cw-data">${data}</script>
<script>
{
${LIB_SRC}
  const DATA = JSON.parse(document.getElementById('cw-data').textContent);
  const $ = id => document.getElementById(id);
${o.js}
}
</script>
</body>
</html>
`;
}
const ctaHtml = (a, lead) => a.lots
  ? '<div class="ctabox">' + lead + '<div class="actions"><a class="btn" href="' + esc(a.url) + '">See today\'s prices at ' + esc(a.c) + ' on Triply</a></div></div>'
  : '<div class="ctabox">' + lead + '<p class="meta">Triply doesn\'t list an off-airport lot at ' + esc(a.c) + ' yet.</p></div>';

// ================= page 1: construction =================
{
  const D = CONS, S = L.consStats(D), def = D.find(a => a.c === 'EWR');
  const LEAD1 = '<p class="meta">Triply sells off-airport lots, outside the airport\'s own garages. Check each lot\'s shuttle details when you book.</p>';
  const body = `<h1>Airport construction in 2026: what it means for parking and drop-off</h1>
<p class="dek">Pick an airport to see every project our guide lists for 2026, with anything touching parking, roads, drop-off or shuttles picked out.</p>
<div class="answer"><p>Our airport guide lists <span data-stat="nP">0</span> construction projects at <span data-stat="nWith">0</span> of <span data-stat="nA">0</span> US airports for 2026, <span data-stat="nActive">0</span> of them not yet marked finished, and <span data-stat="nYes">0</span> airports have work or travel notes that mention parking, roads, drop-off or shuttles. The most unfinished projects are at <span data-stat="top3a">-</span>; check your airport below and allow extra time where roads or curbs are affected.</p></div>

<section class="tool" id="tool" aria-labelledby="tool-h">
  <h2 id="tool-h" style="margin-top:0;font-size:20px">Is there construction at your airport?</h2>
  ${COMBO_HTML.replace('__LABEL__', esc(def.c + ', ' + def.city + ' (' + def.n + ')'))}
  <div class="field">
    <label class="check" for="only"><input type="checkbox" id="only"> Show only parking, road, drop-off and shuttle items</label>
  </div>
  <div class="result" aria-live="polite">
    <div id="out">${L.renderConstruction(def, false)}</div>
    <div id="cta">${ctaHtml(def, LEAD1)}</div>
  </div>
  <noscript><p>Picking another airport needs JavaScript. The table below lists every airport.</p></noscript>
</section>

<h2>Which airports have the most construction in 2026</h2>
<p>Every airport in our guide, sorted by how many projects it lists. "Mentioned" means a project or travel note talks about parking, garages, lots, roads, curbs, drop-off, shuttles or AirTrain. "None expected" means the guide's only mention is that no parking closures are expected. Tap a code to open it in the tool.</p>
<table class="stack" id="cons-table">
  <thead><tr><th scope="col">Airport</th><th scope="col">Projects listed</th><th scope="col">Parking, roads or shuttles</th><th scope="col" class="num">Past end dates</th></tr></thead>
  <tbody id="cons-body">${L.renderConsTable(D)}</tbody>
</table>
<p class="fine">From our airport guide, checked <span data-stat="dates">-</span>. "Past end dates" counts projects, key dates and closures whose stated end date is before ${TODAY_TXT}: they may be finished, so check the airport.</p>

<h2>How it works: our guide's project list, with parking and roads picked out</h2>
<p>For each airport, the tool shows the guide's one-line status, then every listed project split into its name and details. Any project whose text mentions parking, a garage, a lot, roads, curbs, drop-off, shuttles or AirTrain gets a coral edge and a "Parking, roads or drop-off" label, and those words are highlighted. Tick the box to hide everything else.</p>
<p>Where a project, a key date or a closure has an end date before ${TODAY_TXT} and isn't marked finished, it is labelled "May be finished, check the airport". Projects the guide marks complete are labelled "Finished".</p>

<h2>What it means for your trip: allow extra time, and think about where you park</h2>
<h3>Allow extra time when roads or curbs are being rebuilt</h3>
<p>Terminal work rarely changes your flight, but road and curb work changes how long it takes to reach the door. <span data-stat="nExtra">0</span> airports' travel notes in our guide tell you to allow extra time. Where the tool shows lane closures, detours or a moved pick-up point, add that time to your drive, and check the airport's own site the week you fly.</p>
<h3>Why an off-airport lot can sidestep garage closures</h3>
<p>When an airport closes part of a garage or a surface lot, the cars that would have parked there move into the airport's other lots, which can fill up sooner. An off-airport lot sits outside the airport's own parking, so those closures don't change where you park, and its shuttle takes you to the terminal curb. The shuttle still uses the airport's roads, so road and curb work can slow it down too: check the lot's shuttle details and leave a margin.</p>
<h3>Drop-off and pick-up points can move</h3>
<p>Several airports in our guide have moved rental car shuttles, cell phone lots or AirTrain service during works. If someone is dropping you off or collecting you, check the airport's current pick-up instructions before you set off.</p>

<h2>Questions people ask</h2>
<div id="faq">
<details><summary>Which US airports have the most construction in 2026?</summary><p>Counting projects our airport guide doesn't mark as finished, the most are at <span data-stat="top3a">-</span>. Counting every listed project, finished ones included, the most are at <span data-stat="top3">-</span>. Across <span data-stat="nA">0</span> airports the guide lists <span data-stat="nP">0</span> projects, from new terminals and concourses to roadway and garage work.</p></details>
<details><summary>Will airport construction affect parking?</summary><p>At <span data-stat="nYes">0</span> of <span data-stat="nA">0</span> airports, a project or travel note in our guide mentions parking, garages, lots, roads, curbs, drop-off, shuttles or AirTrain: <span data-stat="yesList">-</span>. At <span data-stat="nNone">0</span> more, the only mention is that no parking closures are expected. Pick your airport in the tool to see the exact wording.</p></details>
<details><summary>Are there road closures at the airport?</summary><p>Our guide mentions road or lane closures, or detours on airport roads, at <span data-stat="nRoad">0</span> airports: <span data-stat="roadList">-</span>. Closures are often overnight or phased, so check the airport's traffic alerts before you drive.</p></details>
<details><summary>How much extra time should I allow?</summary><p>Our guide doesn't give one number for every airport. <span data-stat="nExtra">0</span> airports' travel notes say to allow extra time, and a few name specific changes, such as JFK's note that airlines recommend arriving 2 to 3 hours before departure. Where roads or curbs are under construction, add a margin to your drive.</p></details>
<details><summary>Does parking off-airport avoid construction?</summary><p>It avoids on-airport garage and lot closures, because an off-airport lot is not part of the airport's own parking, and its shuttle drops you at the terminal. It does not avoid road or curb work at the terminal, which the shuttle drives through too.</p></details>
<details><summary>What does "May be finished, check the airport" mean?</summary><p>The project, key date or closure has a stated end date before ${TODAY_TXT} and our guide doesn't mark it finished. It may have finished on time or slipped, so check the airport's own site. Our guide has <span data-stat="nPast">0</span> of these in all.</p></details>
<details><summary>How current is this?</summary><p>Each airport's entry was checked on <span data-stat="dates">-</span>. Construction plans change often, so check the airport's own site the week you travel.</p></details>
</div>

<h2>Sources and method</h2>
<ul class="sources">
  <li>Data: Triply's airport guide, checked <span data-stat="dates">-</span>. Each airport's status line, project list, travel notes, key dates and main roads come from the guide; the airports' operators (for example the Port Authority of New York and New Jersey for EWR, JFK and LGA, the Chicago Department of Aviation for ORD, Denver International Airport for DEN and Miami-Dade Aviation for MIA) publish the official notices.</li>
  <li>Projects are split into a name and details at the guide's own separator; long dashes in the guide's text are shown as commas. Notes the guide marks as unconfirmed are labelled "Not confirmed in our guide". On-airport parking rates in the guide's notes are left out: Triply's prices come from its own lot listings.</li>
  <li>Keyword match: parking, garage, lot, road, roadway, curb, curbside, drop-off, shuttle, AirTrain, plus closure for highlighting. "Aircraft parking" is not counted. A sentence that says there are no closures, or that parking remains open, counts as "none expected", not as an impact.</li>
  <li>End dates: the latest date in a project's text that follows a word like completion, opening, through or until, or ends a date range. "Early" counts as the end of April, "mid" as the end of August, "fall" as the end of November, and a bare year as 31 December. Anything before ${TODAY_TXT} and not marked finished is flagged.</li>
</ul>`;
  const js = `
  const KEY = 'triply-airport-construction';
  let state = {code:'EWR', only:false};
  try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s && DATA.some(a => a.c === s.code)) state.code = s.code; if (s && s.only === true) state.only = true; } catch (e) {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} };
  const current = () => DATA.find(a => a.c === state.code) || DATA[0];
  const LEAD = ${JSON.stringify(LEAD1)};
  const cta = a => a.lots
    ? '<div class="ctabox">' + LEAD + '<div class="actions"><a class="btn" href="' + CWLIB.esc(a.url) + '">See today\\'s prices at ' + CWLIB.esc(a.c) + ' on Triply</a></div></div>'
    : '<div class="ctabox">' + LEAD + '<p class="meta">Triply doesn\\'t list an off-airport lot at ' + CWLIB.esc(a.c) + ' yet.</p></div>';
  function render(){
    const a = current();
    $('only').checked = state.only;
    $('out').innerHTML = CWLIB.renderConstruction(a, state.only);
    $('cta').innerHTML = cta(a);
  }
  $('only').addEventListener('change', e => { state.only = e.target.checked; save(); render(); });
${COMBO_JS}
  input.value = label(current());
  render();
  $('cons-body').innerHTML = CWLIB.renderConsTable(DATA);
  fillStats(CWLIB.consStats(DATA));`;
  const html = page({title:'Airport construction 2026', h1:'Airport construction in 2026: what it means for parking and drop-off',
    desc:'Is there construction at your airport in 2026? See every project our guide lists at 44 US airports, with parking, road, drop-off and shuttle changes picked out.',
    search:'An article with a tool that shows 2026 construction at 44 US airports from Triply\'s airport guide. Pick an airport to see its status, every listed project, and anything that touches parking, roads, drop-off or shuttles, with past end dates flagged. A table ranks airports by number of projects and says whether parking or roads are mentioned.',
    body, stats:S, data:D, js});
  fs.writeFileSync(path.join(OUT, 'airport-construction-2026.html'), html);
  console.log('construction:', html.length, 'bytes', JSON.stringify(S));
}

// ================= page 2: delays by season =================
{
  const D = WX.filter(a => a.f.length), S = L.delayStats(D, WX), def = WX.find(a => a.c === 'EWR');
  const LEAD2 = '<h3>If your flight home runs late</h3><p>A delayed or cancelled flight home means your car stays parked longer. Lots charge by the day, so a trip that runs long usually costs more, and each lot sets its own rules for late pick-ups. Check the lot\'s policy on your booking before you fly.</p>';
  const body = `<h1>When flights run late at each airport</h1>
<p class="dek">Pick an airport to see its on-time record and the seasons and weather that cause delays there, month by month.</p>
<div class="answer"><p>Winter and midsummer storms cause most delays: of the <span data-stat="nMonths">0</span> airports in our guide with a worst-months note, <span data-stat="winterWorst">0</span> name a month from December to February and <span data-stat="summerWorst">0</span> name a month from June to August. <span data-stat="best1">-</span> and <span data-stat="best2">-</span> are the months most often listed as best for flying (<span data-stat="best1n">0</span> and <span data-stat="best2n">0</span> airports).</p></div>

<section class="tool" id="tool" aria-labelledby="tool-h">
  <h2 id="tool-h" style="margin-top:0;font-size:20px">Delays and weather at your airport</h2>
  ${COMBO_HTML.replace('__LABEL__', esc(def.c + ', ' + def.city + ' (' + def.n + ')'))}
  <div class="result" aria-live="polite">
    <div id="out">${L.renderDelays(def)}</div>
    <div id="cta">${ctaHtml(def, LEAD2)}</div>
  </div>
  <noscript><p>Picking another airport needs JavaScript. The tables below list every airport.</p></noscript>
</section>

<h2>On-time rates we can compare</h2>
<p>Only <span data-stat="nRanked">0</span> airports in our guide give an on-time percentage. They are ranked below with the guide's own words beside each number; the figures come from different years and measures, so treat the gaps as rough. Airports whose notes have no number are listed, not ranked.</p>
<div id="compare">${L.renderCompare(D, WX)}</div>

<h2>Best and worst months at every airport</h2>
<p>Green months are the ones our guide lists as best for flying at that airport; coral months are listed as worst for delays. Blank months aren't named either way. Tap a code to open it in the tool.</p>
<p class="legend"><span class="key best"></span>Fewer disruptions <span class="key worst"></span>More disruptions <span class="key both"></span>Listed as both</p>
<table class="mt" id="month-table">
  <thead><tr><th scope="col">Airport</th>${['J','F','M','A','M','J','J','A','S','O','N','D'].map((m, i) => '<th scope="col"><abbr title="' + ['January','February','March','April','May','June','July','August','September','October','November','December'][i] + '">' + m + '</abbr></th>').join('')}</tr></thead>
  <tbody id="month-body">${L.renderMonthTable(D)}</tbody>
</table>
<p class="fine">From our airport guide, checked <span data-stat="dates">-</span>. LAX and SFO have no weather notes in our guide yet.</p>

<h2>How it works: our guide's weather notes, sorted by season</h2>
<p>For the airport you pick, the tool shows the on-time figure if our guide has one, then the guide's best and worst months as a 12-month strip, then each weather note on its own card under winter, spring, summer, hurricane season, or year-round. The wording on every card is the guide's own; long dashes are shown as commas.</p>
<p>The month strip reads the month names in the best and worst notes. A range such as "December through March" fills every month in it. Text in brackets and sentences that hedge ("pleasant but busy") are not counted.</p>

<h2>What the numbers mean: patterns, not a forecast</h2>
<h3>On-time rate</h3>
<p>An on-time rate is the share of flights that arrived or left within about 15 minutes of schedule over a period. Our guide gives one for <span data-stat="nRanked">0</span> airports: <span data-stat="ranked">-</span>.</p>
<h3>Best and worst months</h3>
<p>These describe weather risk, not crowds or fares. A "worst" month means storms there tend to cause delays and cancellations then, not that your flight will be late.</p>
<h3>Time of day</h3>
<p><span data-stat="nMorning">0</span> airports' notes in our guide say morning flights are the most reliable, because afternoon thunderstorms and the day's knock-on delays build up later.</p>

<h2>Questions people ask</h2>
<div id="faq">
<details><summary>When are flight delays worst?</summary><p>In winter and midsummer. Of the <span data-stat="nMonths">0</span> airports in our guide with a worst-months note, <span data-stat="winterWorst">0</span> name a month from December to February (snow, ice and nor'easters) and <span data-stat="summerWorst">0</span> name a month from June to August (afternoon thunderstorms, heat and the start of hurricane season).</p></details>
<details><summary>What is the best time of year to fly?</summary><p>At most airports in our guide, spring and fall. <span data-stat="best1">-</span> and <span data-stat="best2">-</span> are the months listed as best most often (<span data-stat="best1n">0</span> and <span data-stat="best2n">0</span> airports). Florida airports and Phoenix are the exception: their best months run through the winter.</p></details>
<details><summary>Are morning flights less likely to be delayed?</summary><p>Usually. <span data-stat="nMorning">0</span> airports' notes in our guide say morning flights are the most reliable, mostly because thunderstorms build in the afternoon and delays stack up through the day.</p></details>
<details><summary>What happens to my airport parking if my flight home is delayed?</summary><p>Your car stays parked until you get back. Lots charge by the day, so a trip that runs long usually costs more, and each lot sets its own rules for late pick-ups. Check the lot's policy on your booking before you fly.</p></details>
<details><summary>Where does this come from?</summary><p>Triply's airport guide, checked <span data-stat="dates">-</span>. It summarises each airport's typical weather and delay patterns; it is not a live delay feed, so check your airline and the FAA's airport status page on the day.</p></details>
</div>

<h2>Sources and method</h2>
<ul class="sources">
  <li>Data: Triply's airport guide, checked <span data-stat="dates">-</span>. <span data-stat="nW">0</span> of <span data-stat="nAll">0</span> airports have weather notes; LAX and SFO do not yet.</li>
  <li>On-time figures appear only where the guide's text has a percentage. Where it gives several, the tool uses the overall figure, then the arrivals figure, then the first one, and shows the guide's sentence beside it. A delay rate (share of flights late) is shown separately and not ranked against on-time rates. For live and official numbers, see the US Department of Transportation's Air Travel Consumer Report and the FAA's airport status page.</li>
  <li>Season cards group the guide's notes by their subject: winter (snow, ice, blizzards, fog in winter), spring (spring storms, tornadoes, June gloom), summer (thunderstorms, heat, dust storms), summer and fall (hurricanes), and everything else.</li>
</ul>`;
  const js = `
  const KEY = 'triply-delays-by-season';
  let state = {code:'EWR'};
  try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s && DATA.some(a => a.c === s.code)) state.code = s.code; } catch (e) {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} };
  const current = () => DATA.find(a => a.c === state.code) || DATA[0];
  const LEAD = ${JSON.stringify(LEAD2)};
  const cta = a => a.lots
    ? '<div class="ctabox">' + LEAD + '<div class="actions"><a class="btn" href="' + CWLIB.esc(a.url) + '">See today\\'s prices at ' + CWLIB.esc(a.c) + ' on Triply</a></div></div>'
    : '<div class="ctabox">' + LEAD + '<p class="meta">Triply doesn\\'t list an off-airport lot at ' + CWLIB.esc(a.c) + ' yet.</p></div>';
  function render(){
    const a = current();
    $('out').innerHTML = a.f.length ? CWLIB.renderDelays(a) : '<p class="fine">From our airport guide, checked ' + CWLIB.esc(CWLIB.fmtDate(a.ck)) + '.</p><p>Our guide has no weather or delay notes for ' + CWLIB.esc(a.c) + ' yet.</p>';
    $('cta').innerHTML = cta(a);
  }
${COMBO_JS}
  input.value = label(current());
  render();
  const W = DATA.filter(a => a.f.length);
  $('compare').innerHTML = CWLIB.renderCompare(W, DATA);
  $('month-body').innerHTML = CWLIB.renderMonthTable(W);
  fillStats(CWLIB.delayStats(W, DATA));`;
  const html = page({title:'Airport delays by season', h1:'When flights run late at each airport',
    desc:'Best and worst months to fly at 42 US airports, on-time rates where we have them, and the winter and summer weather that delays flights at each one.',
    search:'An article with a tool that shows when flights run late at 42 US airports, from Triply\'s airport guide. Pick an airport to see its on-time rate where known, its best and worst months as a 12-month strip, and its winter, summer and hurricane-season notes as cards. It also compares the few on-time percentages the guide has and shows best and worst months for every airport.',
    body, stats:S, data:WX, js});
  fs.writeFileSync(path.join(OUT, 'airport-delays-by-season.html'), html);
  console.log('delays:', html.length, 'bytes', JSON.stringify(S));
}
module.exports = {CONS, WX, endDate, flagOf, clean, unverify};
