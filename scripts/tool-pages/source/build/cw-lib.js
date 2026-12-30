// Shared logic for airport-construction-2026.html and airport-delays-by-season.html.
// Inlined into both pages and required by cw-build.js / cw-test.js. Pure functions, HTML strings escaped.
const CWLIB = (function(){
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const fmtDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + MONTHS[+p[1] - 1] + ' ' + p[0] : ''; };
  const longDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + LONG[+p[1] - 1] + ' ' + p[0] : ''; };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const listJoin = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
  const plural = (n, w, ws) => n + ' ' + (n === 1 ? w : (ws || w + 's'));

  // parking / road / drop-off keywords. HL marks them in text; IMPACT (no "closure") decides the "mentioned" flag.
  const HL = /\b(parking|garages?|lots?|roads?|roadways?|curbs?|curbside|drop-?offs?|shuttles?|airtrain|closures?)\b/gi;
  const IMPACT = /\b(parking|garages?|lots?|roads?|roadways?|curbs?|curbside|drop-?offs?|shuttles?|airtrain)\b/i;
  const isAircraft = (text, i) => /aircraft\s+$/i.test(text.slice(Math.max(0, i - 10), i));
  function hasImpact(s){
    const re = new RegExp(IMPACT.source, 'gi'); let m;
    while ((m = re.exec(s))) if (!isAircraft(s, m.index)) return true;
    return false;
  }
  // escape text and wrap keyword hits in <mark>
  function hl(text){
    text = String(text == null ? '' : text);
    const re = new RegExp(HL.source, 'gi'); let out = '', last = 0, m;
    while ((m = re.exec(text))){
      if (isAircraft(text, m.index)) continue;
      out += esc(text.slice(last, m.index)) + '<mark>' + esc(m[0]) + '</mark>';
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  }
  const sentences = s => String(s || '').split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
  const NEG = /^\s*no\b|\bremains?\s+(fully\s+)?(operational|normal|open)\b|\bdoes not (affect|impact)\b|\bunaffected\b/i;
  // 'yes' = a sentence mentions parking/roads/shuttles without saying "no ..."; 'none' = only "no closures" style lines; '' = not mentioned
  function impactOf(texts){
    let yes = false, none = false;
    texts.forEach(t => sentences(t).forEach(s => { if (hasImpact(s)){ if (NEG.test(s)) none = true; else yes = true; } }));
    return yes ? 'yes' : none ? 'none' : '';
  }
  const projText = p => [p.t, p.d, p.w].filter(Boolean).join('. ');

  // ---------- construction page ----------
  function consSummary(a){
    const impactItems = a.p.filter(p => impactOf([projText(p)]) === 'yes').length;
    const flag = impactOf([a.st, a.ti].concat(a.x.map(x => x[0]), a.p.map(projText)));
    const past = a.p.filter(p => p.f === 'p').length + a.tl.filter(t => t[2] === 'p').length + a.x.filter(x => x[1] === 'p').length;
    const fin = a.p.filter(p => p.f === 'd' || p.f === 'x').length;
    return {n:a.p.length, impactItems, flag, past, fin};
  }
  const FLAG_TEXT = {d:'Finished', x:'Cancelled', p:'May be finished, check the airport'};
  function chip(cls, t){ return '<span class="tag ' + cls + '">' + esc(t) + '</span>'; }
  function renderConstruction(a, onlyImpact){
    const s = consSummary(a);
    let h = '<p class="headline">' + esc(a.c) + ': ' + hl(a.st) + '</p>';
    h += '<p class="fine">From our airport guide, checked ' + esc(fmtDate(a.ck)) + '. Plans change, so check the airport\'s own site before you travel.</p>';
    h += '<p class="sum"><span class="fig">' + esc(plural(s.n, 'project')) + '</span> listed, <span class="fig">' + esc(String(s.impactItems)) + '</span> touching parking, roads, drop-off or shuttles' +
      (s.past ? '. ' + esc(plural(s.past, 'item has', 'items have')) + ' an end date that has passed' : '') + '.</p>';
    if (a.u) h += '<p class="warn">Our guide marks parts of ' + esc(a.c) + '\'s plans as not yet confirmed.</p>';
    const impactBits = [a.ti].concat(a.x.map(x => x[0])).filter(Boolean);
    if (impactBits.length){
      h += '<div class="impact"><h3>What it means for travelers</h3>';
      if (a.ti) h += '<p>' + hl(a.ti) + '</p>';
      a.x.forEach(x => { h += '<p>' + hl(x[0]) + (x[1] === 'p' ? ' ' + chip('min', 'Dates have passed, check the airport') : '') + '</p>'; });
      h += '</div>';
    }
    const items = a.p.filter(p => !onlyImpact || impactOf([projText(p)]) === 'yes');
    h += '<h3>' + (onlyImpact ? 'Projects touching parking, roads, drop-off or shuttles' : 'Every project listed') + '</h3>';
    if (!items.length) h += '<p class="meta">None of ' + esc(a.c) + '\'s listed projects mention parking, roads, drop-off or shuttles. Untick the box to see all ' + esc(String(a.p.length)) + '.</p>';
    h += '<ul class="plist">' + items.map(p => {
      const imp = impactOf([projText(p)]);
      let li = '<li class="pitem' + (imp === 'yes' ? ' hit' : '') + (p.f === 'd' || p.f === 'x' ? ' done' : '') + '"><p class="pname">' + hl(p.t);
      if (imp === 'yes') li += chip('lot', 'Parking, roads or drop-off');
      if (FLAG_TEXT[p.f]) li += chip(p.f === 'p' ? 'min' : '', FLAG_TEXT[p.f]);
      if (p.u) li += chip('', 'Not confirmed in our guide');
      li += '</p>';
      if (p.d) li += '<p class="meta">' + hl(p.d) + '</p>';
      if (p.w) li += '<p class="meta"><b>Dates:</b> ' + hl(p.w) + '</p>';
      return li + '</li>';
    }).join('') + '</ul>';
    if (a.tl.length){
      h += '<h3>Key dates</h3><table class="kd"><tbody>' + a.tl.map(t => '<tr><th scope="row">' + esc(t[0]) + '</th><td>' + hl(t[1]) + (FLAG_TEXT[t[2]] ? ' ' + chip(t[2] === 'p' ? 'min' : '', FLAG_TEXT[t[2]]) : '') + '</td></tr>').join('') + '</tbody></table>';
    }
    if (a.done.length) h += '<details class="donelist"><summary>' + esc(plural(a.done.length, 'finished project')) + ' also in our guide</summary><ul>' + a.done.map(d => '<li>' + hl(d) + '</li>').join('') + '</ul></details>';
    if (a.r.length) h += '<h3>Main roads to ' + esc(a.c) + '</h3><p class="meta">From our guide. Roadwork alerts on these come from your state\'s transport department and the airport.</p><ul class="roads">' + a.r.map(r => '<li>' + esc(r) + '</li>').join('') + '</ul>';
    return h;
  }
  function consRows(D){
    return D.map(a => ({a, s:consSummary(a)})).sort((x, y) => y.s.n - x.s.n || (y.s.flag === 'yes') - (x.s.flag === 'yes') || x.a.c.localeCompare(y.a.c));
  }
  function renderConsTable(D){
    const rows = consRows(D), max = Math.max.apply(null, rows.map(r => r.s.n).concat([1]));
    return rows.map(r => {
      const f = r.s.flag === 'yes' ? '<b>Mentioned</b>' + (r.s.impactItems ? '<small>' + esc(plural(r.s.impactItems, 'project')) + '</small>' : '<small>in the travel notes</small>') : r.s.flag === 'none' ? 'None expected<small>guide says no closures</small>' : 'Not mentioned';
      return '<tr><td data-label="Airport"><button type="button" class="linkbtn" data-code="' + esc(r.a.c) + '">' + esc(r.a.c) + '</button><small>' + esc(r.a.city) + '</small></td>' +
        '<td data-label="Projects listed"><div class="mini"><span class="minibar"><span style="width:' + Math.max(4, r.s.n / max * 100).toFixed(1) + '%"></span></span><b>' + r.s.n + '</b></div>' + (r.s.fin ? '<small>' + r.s.fin + ' finished or cancelled</small>' : '') + '</td>' +
        '<td data-label="Parking, roads or shuttles">' + f + '</td>' +
        '<td data-label="Past end dates" class="num">' + (r.s.past ? r.s.past : '<span class="mutd">0</span>') + '</td></tr>';
    }).join('');
  }
  function consStats(D){
    const rows = consRows(D);
    const yes = rows.filter(r => r.s.flag === 'yes'), none = rows.filter(r => r.s.flag === 'none');
    const total = rows.reduce((t, r) => t + r.s.n, 0);
    const top = rows.slice(0, 3).map(r => r.a.city + ' (' + r.a.c + ', ' + r.s.n + ')');
    const act = rows.map(r => ({r, n:r.s.n - r.s.fin})).sort((x, y) => y.n - x.n || x.r.a.c.localeCompare(y.r.a.c));
    const top3a = act.slice(0, 3).map(x => x.r.a.city + ' (' + x.r.a.c + ', ' + x.n + ')');
    const nActive = act.reduce((t, x) => t + x.n, 0);
    const roadClos = rows.filter(r => [r.a.st, r.a.ti].concat(r.a.x.map(x => x[0]), r.a.p.map(projText)).some(t => sentences(t).some(s => /\b(roads?|roadways?|lanes?|ramps?|exits?|drive|pike)\b/i.test(s) && /\b(closures?|closed|detours?|delays)\b/i.test(s) && !NEG.test(s)))).map(r => r.a.c);
    const extra = rows.filter(r => /extra (time|minutes)/i.test([r.a.ti].concat(r.a.x.map(x => x[0])).join(' '))).length;
    const past = rows.reduce((t, r) => t + r.s.past, 0);
    const counts = {}; D.forEach(a => { counts[a.ck] = (counts[a.ck] || 0) + 1; });
    const main = Object.keys(counts).sort((x, y) => counts[y] - counts[x])[0];
    const others = D.filter(a => a.ck !== main).map(a => a.city + ' (' + a.c + ') on ' + longDate(a.ck));
    return {
      nA: String(D.length), nWith: String(rows.filter(r => r.s.n > 0).length), nP: String(total), nActive: String(nActive), top3a: listJoin(top3a), nYes: String(yes.length), nNone: String(none.length), top3: listJoin(top),
      yesList: listJoin(yes.map(r => r.a.c)), roadList: listJoin(roadClos), nRoad: String(roadClos.length), nExtra: String(extra), nPast: String(past),
      dates: longDate(main) + (others.length ? ', except ' + listJoin(others) : '')
    };
  }

  // ---------- delays page ----------
  const MONTH_RE = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/g;
  const monthIdx = w => MONTHS.indexOf(w.slice(0, 3));
  // months named in a best/worst text: parentheses dropped, hedged sentences ("... but ...") skipped, "A-B", "A through B", "A to B" expanded
  function monthsIn(text){
    const set = new Set();
    String(text || '').replace(/\([^)]*\)/g, ' ').split(/(?<=[.!?])\s+/).forEach(s => {
      if (/\bbut\b|\bhowever\b/i.test(s)) return;
      const toks = []; let m; const re = new RegExp(MONTH_RE.source, 'g');
      while ((m = re.exec(s))) toks.push({i:monthIdx(m[1]), start:m.index, end:m.index + m[0].length});
      toks.forEach((t, k) => {
        set.add(t.i);
        const nx = toks[k + 1];
        if (nx && /^\s*(-|\u2013|through|thru|to)\s*(early|mid|late)?\s*$/i.test(s.slice(t.end, nx.start))){
          for (let j = t.i; j !== nx.i; j = (j + 1) % 12) set.add(j);
        }
      });
    });
    return [...set].sort((x, y) => x - y);
  }
  // on-time percentage: prefer "overall", then arrivals, then the first figure; null when there's no number
  function onTime(text){
    if (!text) return null;
    const re = /(~)?(\d{1,3}(?:\.\d+)?)\s?%/g; let m; const hits = [];
    while ((m = re.exec(text))){
      const before = text.slice(0, m.index), after = text.slice(m.index);
      const clause = (before.split(/[,;(]|\s[\u2014-]\s/).pop() + after.split(/[,;)]|\s[\u2014-]\s/)[0]).toLowerCase();
      const basis = /overall/.test(clause) ? 'overall' : /arriv/.test(clause) ? 'arrivals' : /depart/.test(clause) ? 'departures' : 'flights';
      hits.push({v:+m[2], approx:!!m[1], basis});
    }
    if (!hits.length) return null;
    const pick = hits.find(h => h.basis === 'overall') || hits.find(h => h.basis === 'arrivals') || hits[0];
    const yr = (text.match(/\b(?:19|20)\d\d\b/) || [''])[0];
    return {v:pick.v, approx:pick.approx, basis:pick.basis, year:yr};
  }
  const KEYGROUP = [
    ['Winter', /winter|ice|blizzard|lakeEffect|polarVortex|extremeCold|norEaster|snow|inversion/i],
    ['Spring', /spring|tornado|juneGloom/i],
    ['Summer', /summer|thunderstorm|heat|dust|monsoon/i],
    ['Summer and fall', /hurricane/i]
  ];
  const TOP_KEYS = ['onTimeRate', 'delayRate', 'holidayDelayRate', 'historicalReputation', 'totalFlightsTracked'];
  const groupOf = k => { if (TOP_KEYS.includes(k) || k === 'bestMonths' || k === 'worstMonths') return ''; const g = KEYGROUP.find(g => g[1].test(k)); return g ? g[0] : 'Year-round and other notes'; };
  function monthStrip(best, worst, small){
    return '<div class="mstrip' + (small ? ' small' : '') + '" role="img" aria-label="' + esc(
      (best.length ? 'Fewer disruptions: ' + best.map(i => LONG[i]).join(', ') + '. ' : '') + (worst.length ? 'More disruptions: ' + worst.map(i => LONG[i]).join(', ') + '.' : '')) + '">' +
      MONTHS.map((m, i) => { const b = best.includes(i), w = worst.includes(i); return '<span class="mc' + (b && w ? ' both' : b ? ' best' : w ? ' worst' : '') + '">' + (small ? '' : esc(m.charAt(0))) + '</span>'; }).join('') + '</div>';
  }
  function renderDelays(a){
    const F = {}; a.f.forEach(x => { F[x[0]] = x; });
    let h = '<p class="fine">From our airport guide, checked ' + esc(fmtDate(a.ck)) + '. Our guide describes patterns, not a forecast for your flight.</p>';
    const ot = F.onTimeRate ? onTime(F.onTimeRate[2]) : null;
    h += '<div class="cards top">';
    if (F.onTimeRate) h += '<div class="card big"><h4>On-time rate</h4>' + (ot ? '<p class="bigfig">' + (ot.approx ? 'About ' : '') + esc(String(ot.v)) + '%</p><p class="meta">' + esc(ot.basis === 'flights' ? 'of flights' : ot.basis) + ' on time' + (ot.year ? ', ' + esc(ot.year) : '') + '</p>' : '') + '<p>' + esc(F.onTimeRate[2]) + '</p></div>';
    else h += '<div class="card big muted"><h4>On-time rate</h4><p>Our guide has no on-time percentage for ' + esc(a.c) + '. The notes below describe when delays happen.</p></div>';
    ['delayRate', 'holidayDelayRate', 'historicalReputation', 'totalFlightsTracked'].forEach(k => { if (F[k]) h += '<div class="card big"><h4>' + esc(F[k][1]) + '</h4><p>' + esc(F[k][2]) + '</p></div>'; });
    h += '</div>';
    const best = F.bestMonths ? monthsIn(F.bestMonths[2]) : [], worst = F.worstMonths ? monthsIn(F.worstMonths[2]) : [];
    if (best.length || worst.length){
      h += '<h3>Month by month</h3>' + monthStrip(best, worst) + '<p class="legend"><span class="key best"></span>Fewer disruptions <span class="key worst"></span>More disruptions' + (best.some(i => worst.includes(i)) ? ' <span class="key both"></span>Listed as both' : '') + '</p>';
    }
    if (F.bestMonths || F.worstMonths){
      h += '<div class="cards">';
      if (F.bestMonths) h += '<div class="card good"><h4>Best months</h4><p>' + esc(F.bestMonths[2]) + '</p></div>';
      if (F.worstMonths) h += '<div class="card bad"><h4>Worst months</h4><p>' + esc(F.worstMonths[2]) + '</p></div>';
      h += '</div>';
    }
    ['Winter', 'Spring', 'Summer', 'Summer and fall', 'Year-round and other notes'].forEach(g => {
      const xs = a.f.filter(x => groupOf(x[0]) === g);
      if (!xs.length) return;
      h += '<h3>' + esc(g) + '</h3><div class="cards">' + xs.map(x => '<div class="card"><h4>' + esc(x[1]) + '</h4><p>' + esc(x[2]) + '</p></div>').join('') + '</div>';
    });
    return h;
  }
  function delayRows(D){
    const withNum = [], other = [], none = [];
    D.forEach(a => {
      const F = {}; a.f.forEach(x => { F[x[0]] = x; });
      const ot = F.onTimeRate ? onTime(F.onTimeRate[2]) : null;
      if (ot) withNum.push({a, ot, src:F.onTimeRate[2]});
      else if (F.delayRate) other.push({a, src:F.delayRate[2] + (F.holidayDelayRate ? '; holidays: ' + F.holidayDelayRate[2] : '')});
      else none.push(a);
    });
    withNum.sort((x, y) => y.ot.v - x.ot.v);
    return {withNum, other, none};
  }
  function renderCompare(D, all){
    const R = delayRows(D);
    let h = '<ol class="bars rank">' + R.withNum.map(r => '<li class="bar"><div class="bar-top"><span class="bar-name"><button type="button" class="linkbtn" data-code="' + esc(r.a.c) + '">' + esc(r.a.c) + '</button> ' + esc(r.a.city) +
      '</span><span class="bar-total">' + (r.ot.approx ? '~' : '') + esc(String(r.ot.v)) + '%</span></div><div class="track"><div class="fill" style="width:' + r.ot.v.toFixed(1) + '%"></div></div>' +
      '<div class="meta">' + esc(r.ot.basis === 'flights' ? 'Flights' : r.ot.basis.charAt(0).toUpperCase() + r.ot.basis.slice(1)) + ' on time' + (r.ot.year ? ', ' + esc(r.ot.year) : '') + '. Our guide says: "' + esc(r.src) + '"</div></li>').join('') + '</ol>';
    if (R.other.length) h += '<p class="meta"><b>Delay rate given instead, not ranked:</b> ' + R.other.map(r => esc(r.a.c) + ', "' + esc(r.src) + '"').join('; ') + '.</p>';
    const missing = all.filter(a => !D.includes(a)).map(a => a.c);
    h += '<p class="meta"><b>No on-time percentage in our guide (' + (R.none.length + missing.length) + ' airports):</b> ' + esc(R.none.map(a => a.c).concat(missing).sort().join(', ')) + '.</p>';
    return h;
  }
  function renderMonthTable(D){
    return D.map(a => {
      const F = {}; a.f.forEach(x => { F[x[0]] = x; });
      const best = F.bestMonths ? monthsIn(F.bestMonths[2]) : [], worst = F.worstMonths ? monthsIn(F.worstMonths[2]) : [];
      return '<tr><th scope="row"><button type="button" class="linkbtn" data-code="' + esc(a.c) + '">' + esc(a.c) + '</button></th>' + MONTHS.map((m, i) => { const b = best.includes(i), w = worst.includes(i); return '<td class="mc' + (b && w ? ' both' : b ? ' best' : w ? ' worst' : '') + '"><span class="sr">' + (b && w ? 'both' : b ? 'fewer' : w ? 'more' : '') + '</span></td>'; }).join('') + '</tr>';
    }).join('');
  }
  function delayStats(D, all){
    const R = delayRows(D);
    const cnt = (key, months) => D.filter(a => { const x = a.f.find(f => f[0] === key); return x && monthsIn(x[2]).some(i => months.includes(i)); }).length;
    const bestCount = MONTHS.map((m, i) => D.filter(a => { const x = a.f.find(f => f[0] === 'bestMonths'); return x && monthsIn(x[2]).includes(i); }).length);
    const topBest = bestCount.map((n, i) => [n, i]).sort((x, y) => y[0] - x[0] || x[1] - y[1]).slice(0, 2);
    const morning = D.filter(a => a.f.some(x => /morning (flights|departures)[^.]{0,60}(most reliable|more reliable|best on-time|avoid|tend to be more reliable)/i.test(x[2]))).length;
    const hasMonths = D.filter(a => a.f.some(x => x[0] === 'worstMonths')).length;
    const ranked = R.withNum.map(r => r.a.city + ' (' + r.a.c + ', ' + (r.ot.approx ? 'about ' : '') + r.ot.v + '% of ' + (r.ot.basis === 'overall' ? 'all flights' : r.ot.basis) + (r.ot.year ? ', ' + r.ot.year : '') + ')');
    const counts = {}; all.forEach(a => { counts[a.ck] = (counts[a.ck] || 0) + 1; });
    const main = Object.keys(counts).sort((x, y) => counts[y] - counts[x])[0];
    const others = all.filter(a => a.ck !== main).map(a => a.city + ' (' + a.c + ') on ' + longDate(a.ck));
    return {
      nW: String(D.length), nAll: String(all.length), nMonths: String(hasMonths),
      winterWorst: String(cnt('worstMonths', [11, 0, 1])), summerWorst: String(cnt('worstMonths', [5, 6, 7])),
      best1: LONG[topBest[0][1]], best1n: String(topBest[0][0]), best2: LONG[topBest[1][1]], best2n: String(topBest[1][0]),
      nRanked: String(R.withNum.length), ranked: listJoin(ranked), nMorning: String(morning),
      top1: R.withNum[0] ? R.withNum[0].a.city + ' (' + R.withNum[0].a.c + ')' : '',
      dates: longDate(main) + (others.length ? ', except ' + listJoin(others) : '')
    };
  }
  return {fmtDate, longDate, esc, hl, impactOf, consSummary, renderConstruction, renderConsTable, consStats, monthsIn, onTime, renderDelays, renderCompare, renderMonthTable, delayStats, delayRows, groupOf};
})();
if (typeof module !== 'undefined') module.exports = CWLIB;
