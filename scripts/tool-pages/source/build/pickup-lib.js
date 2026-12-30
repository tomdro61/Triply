// Shared logic for airport-cell-phone-lot-pickup.html. Inlined into the page and required by
// pickup-build.js / pickup-test.js. Pure functions; every data string goes through esc().
const PKLIB = (function(){
  const LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const dateText = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? (+m[3]) + ' ' + LONG[+m[2] - 1] + ' ' + m[1] : ''; };
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const listJoin = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
  const label = a => a.city + ' (' + a.c + ')';

  // minutes from midnight -> "6:15 p.m."; wraps past midnight with a note
  function clock(mins){
    let tag = '';
    if (mins < 0) { mins += 1440; tag = ' the day before'; }
    else if (mins >= 1440) { mins -= 1440; tag = ' the next day'; }
    mins = Math.round(mins) % 1440;
    const h = Math.floor(mins / 60), m = mins % 60;
    return ((h % 12) || 12) + ':' + String(m).padStart(2, '0') + ' ' + (h < 12 ? 'a.m.' : 'p.m.') + tag;
  }
  const hm = (h, m, ap) => { h = +h % 12; if (/p/i.test(ap)) h += 12; return h * 60 + (+m || 0); };
  const short = mins => { const h = Math.floor(mins / 60) % 24, m = mins % 60; return ((h % 12) || 12) + (m ? ':' + String(m).padStart(2, '0') : '') + ' ' + (h < 12 ? 'a.m.' : 'p.m.'); };
  const dur = n => n < 60 ? n + ' minutes' : n % 60 ? n + ' minutes' : (n / 60) + (n === 60 ? ' hour' : ' hours');
  const adj = n => n < 60 || n % 60 ? n + '-minute' : (n / 60) + '-hour';
  const toMin = (n, unit) => /^h/i.test(unit) ? +n * 60 : +n;

  // ---- hours: {all:true} | {open, close, text} | null
  function hours(l){
    if (!l) return null;
    const src = [l.hours, l.cost, l.rules].filter(Boolean).join(' | ');
    if (/24\/7|\b24 hours\b/i.test(src)) return { all: true, text: '24 hours' };
    const t = [...String(l.hours || '').matchAll(/(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/gi)];
    if (t.length >= 2) {
      let open = hm(t[0][1], t[0][2], t[0][3]), close = hm(t[1][1], t[1][2], t[1][3]);
      // "Closed 1:00 a.m. to 5:00 a.m." gives the hours it is shut (SFO)
      if (/^\s*closed\b/i.test(l.hours)) [open, close] = [close, open];
      return { open, close, text: short(open) + ' to ' + short(close) + (/daily/i.test(l.hours) ? ' daily' : '') };
    }
    return null;
  }
  function isOpen(h, t){
    if (!h || h.all) return true;
    t = ((t % 1440) + 1440) % 1440;
    return h.close > h.open ? (t >= h.open && t < h.close) : (t >= h.open || t < h.close);
  }

  // ---- time limit in minutes, or 0 when not published / not in the data
  const LIMIT_RES = [
    /(\d+)[- ](minutes?|hours?)\s+(?:maximum|max|limit)/i,
    /(?:maximum|max\.?)\s+(\d+)\s+(minutes?|hours?)/i,
    /wait up to (\d+)\s+(minutes?|hours?)/i,
    /waits? should be (\d+)\s+(minutes?|hours?) or less/i,
  ];
  function limit(l){
    if (!l) return { min: 0, text: '' };
    const field = l.limit;
    if (field) { const m = /(\d+)[- ]?(minutes?|hours?)/i.exec(field); if (m) { const n = toMin(m[1], m[2]); return { min: n, text: dur(n) }; } }
    const r = l.rules || '';
    for (const re of LIMIT_RES) { const m = re.exec(r); if (m) { const n = toMin(m[1], m[2]); return { min: n, text: dur(n) }; } }
    if (/time limits? not (published|stated)/i.test(r)) return { min: 0, text: 'Not published' };
    return { min: 0, text: '' };
  }

  // ---- "Free?" column: only "Yes" when the cost text plainly says free
  function freeWindow(t){
    t = String(t || '').trim();
    if (/^free\.?$/i.test(t)) return 'yes';
    let m;
    if ((m = /first (\d+)\s*(minutes?|hours?)/i.exec(t))) return 'first ' + dur(toMin(m[1], m[2]));
    if ((m = /up to (\d+)\s*(minutes?|hours?)/i.exec(t))) return 'up to ' + dur(toMin(m[1], m[2]));
    if ((m = /(\d+)\s*(minutes?|hours?) or less/i.exec(t))) return 'up to ' + dur(toMin(m[1], m[2]));
    if ((m = /under (\d+)\s*(minutes?|hours?)/i.exec(t))) return 'under ' + dur(toMin(m[1], m[2]));
    return '';
  }
  function free(l){
    if (!l) return { kind: 'none', text: 'No lot in our data' };
    if (l.status) return { kind: 'closed', text: 'Closed for now' };
    const c = String(l.cost || '').trim();
    if (/not confirmed/i.test(c)) {
      const w = freeWindow(c.replace(/\s*\(?not confirmed\)?/i, ''));
      return w && w !== 'yes' ? { kind: 'part', text: cap(w) } : { kind: 'unconf', text: 'Not confirmed' };
    }
    if (/^free(,\s*24 hours)?\.?$/i.test(c)) return { kind: 'yes', text: 'Yes' };
    if (c.includes('|')) {
      const parts = c.split('|').map(p => { const m = /^\s*(.+?)\s+lots?:\s*(.+)$/i.exec(p); if (!m) return freeWindow(p); const w = freeWindow(m[2]); return m[1].trim() + ' lot ' + (w === 'yes' ? 'free' : w || 'see details'); });
      return { kind: 'part', text: parts.join(', ') };
    }
    const w = freeWindow(c);
    if (w === 'yes') return { kind: 'yes', text: 'Yes' };
    return w ? { kind: 'part', text: cap(w) } : { kind: 'other', text: 'See details' };
  }

  const EV_NO = /not available/i;
  const hasEV = l => !!l && ((l.ev && !EV_NO.test(l.ev)) || /\bEV\b/.test([].concat(l.has || []).join(' ')));
  const STAY = /(remain|stay)s?\s+(with|in)\s+(the |their |your )?(vehicles?|cars?)|left unattended|unattended vehicles/i;
  const NOCURB = /\b(no|not)\b[^.;,]*\b(wait(ing)?|park(ing)?|stopped|remain)\b[^.;]*\b(curbs?|arrivals)\b|\bno curb waiting\b/i;

  // ---- figures for the intro, FAQ and table
  function stats(DATA){
    const withLot = DATA.filter(a => a.l);
    const fr = withLot.map(a => ({ a, f: free(a.l) }));
    const yes = fr.filter(x => x.f.kind === 'yes');
    const part = fr.filter(x => x.f.kind === 'part');
    const lim = withLot.map(a => ({ a, L: limit(a.l) })).filter(x => x.L.min > 0).sort((x, y) => x.L.min - y.L.min || x.a.city.localeCompare(y.a.city));
    const lo = lim.length ? lim[0].L.min : 0, hi = lim.length ? lim[lim.length - 1].L.min : 0;
    const counts = {}; lim.forEach(x => counts[x.L.min] = (counts[x.L.min] || 0) + 1);
    const common = Object.entries(counts).sort((x, y) => y[1] - x[1] || x[0] - y[0])[0] || [0, 0];
    return {
      nAir: DATA.length, nLot: withLot.length, noLot: DATA.filter(a => !a.l).map(a => a.c),
      nYes: yes.length, part, closed: fr.filter(x => x.f.kind === 'closed').map(x => x.a), unconf: fr.filter(x => x.f.kind === 'unconf').map(x => x.a),
      nLim: lim.length, lo, hi, loA: lim.filter(x => x.L.min === lo).map(x => x.a), hiA: lim.filter(x => x.L.min === hi).map(x => x.a),
      common: +common[0], nCommon: common[1],
      ev: withLot.filter(a => hasEV(a.l)), evNo: withLot.filter(a => a.l.ev && EV_NO.test(a.l.ev)),
      stay: withLot.filter(a => STAY.test([a.l.rules, a.l.has].flat().join(' '))).length,
      noCurb: DATA.filter(a => NOCURB.test([a.l && a.l.rules, ...(a.curb || [])].filter(Boolean).join(' . '))),
      dates: DATA.reduce((m, a) => { (m[a.d] = m[a.d] || []).push(a); return m; }, {}),
    };
  }

  function answer(S){
    return 'A cell phone lot is a free or low-cost waiting area a few minutes from the terminal: you wait in your car until your passenger calls from the curb, then drive over. '
      + 'Of the ' + S.nLot + ' airports in our data with a cell phone lot listed, ' + S.nYes + ' list it as free with no time-based charge'
      + (S.part.length ? ' and ' + S.part.length + ' more are free for a set time' : '')
      + '; where a time limit is published it runs from ' + dur(S.lo) + ' (' + listJoin(S.loA.map(a => a.c)) + ') to ' + dur(S.hi) + ' (' + listJoin(S.hiA.map(a => a.c)) + ').';
  }

  const PLAN = { gate: 15, bags: 25, customs: 45, drive: 5 };

  function faq(S){
    const partTxt = S.part.map(x => label(x.a) + ': ' + x.f.text.replace(/^(First|Up|Under)\b/, w => w.toLowerCase())).join('; ');
    const date = Object.keys(S.dates).sort((x, y) => S.dates[y].length - S.dates[x].length)[0];
    const others = Object.keys(S.dates).filter(d => d !== date).map(d => listJoin(S.dates[d].map(label)) + ' on ' + dateText(d));
    return [
      ['What is an airport cell phone lot?',
        'A parking area near the airport where drivers wait, for free at most airports, until the person they are picking up calls to say they are outside. You then drive the few minutes to the arrivals curb, load up and go. It keeps cars from circling or stopping at the terminal.'],
      ['Is the airport cell phone lot free?',
        'At ' + S.nYes + ' of the ' + S.nLot + ' airports in our data with a cell phone lot, it is listed as free with no time-based charge. '
        + (S.part.length ? S.part.length + ' more are free for a set time (' + partTxt + '). ' : '')
        + (S.unconf.length ? 'At ' + listJoin(S.unconf.map(label)) + ' the airport has not confirmed it. ' : '')
        + (S.closed.length ? listJoin(S.closed.map(label)) + ' ' + (S.closed.length > 1 ? 'have' : 'has') + ' a lot that is closed for now. ' : '')
        + 'Pick your airport above for its exact wording.'],
      ['How long can you wait in a cell phone lot?',
        'Where our data lists a limit (' + S.nLim + ' airports), it runs from ' + dur(S.lo) + ' at ' + listJoin(S.loA.map(label)) + ' to ' + dur(S.hi) + ' at ' + listJoin(S.hiA.map(label)) + '. '
        + 'The most common is ' + dur(S.common) + ' (' + S.nCommon + ' airports). The rest do not publish one in our data, so check the signs at the lot.'],
      ['Can I wait at the arrivals curb instead?',
        'Usually not. Curbs at the arrivals level are for loading only, and cars that sit there get waved on, ticketed or towed. '
        + listJoin(S.noCurb.map(label)) + ' say so directly in our data. Wait in the cell phone lot and pull up once your passenger is outside.'],
      ['When should I leave the cell phone lot?',
        'When your passenger calls to say they are at the curb. As rough guidance (our assumptions, not airport data): about ' + (PLAN.gate - PLAN.drive) + ' minutes after landing with carry-on bags only, about ' + (PLAN.gate + PLAN.bags - PLAN.drive)
        + ' minutes with checked bags, and about ' + (PLAN.gate + PLAN.bags + PLAN.customs - PLAN.drive) + ' minutes for an international arrival with checked bags. The pickup plan above works it out for your flight.'],
      ['Do I have to stay with my car in the cell phone lot?',
        'Yes. ' + S.stay + ' of the ' + S.nLot + ' lots in our data say in their rules that drivers must stay with the vehicle, and several warn that unattended cars are ticketed or towed. They are waiting areas, not parking.'],
      ['Is there EV charging at the cell phone lot?',
        'At ' + S.ev.length + ' airports in our data: ' + listJoin(S.ev.map(label)) + '. '
        + (S.evNo.length ? listJoin(S.evNo.map(label)) + ' says there is none at its lot. ' : '')
        + 'Elsewhere our data does not mention chargers at the lot.'],
    ].map(([q, a]) => ({ q, a: a.replace(/\s+/g, ' ').trim() }));
  }
  function faqLd(items){
    return JSON.stringify({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: items.map(x => ({ '@type': 'Question', name: x.q, acceptedAnswer: { '@type': 'Answer', text: x.a } })) });
  }

  // ---- tool cards (HTML strings)
  function row(k, v, cls){ return v ? '<div class="fact' + (cls ? ' ' + cls : '') + '"><dt>' + esc(k) + '</dt><dd>' + v + '</dd></div>' : ''; }
  const many = xs => xs.length > 1 ? '<ul>' + xs.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' : esc(xs[0] || '');
  const notListed = '<span class="muted">Not listed in our data</span>';

  function renderLot(a){
    if (!a.l) {
      return '<h3>Where to wait at ' + esc(label(a)) + '</h3>'
        + '<p class="alert">Our data has no cell phone lot for ' + esc(a.name) + '. Ask your passenger to call once they are at the curb with their bags, and follow the airport\'s signs for a waiting area. Do not wait at the arrivals curb.</p>';
    }
    const l = a.l, H = hours(l), L = limit(l);
    let h = '<h3>' + esc(l.name) + ' at ' + esc(label(a)) + '</h3>';
    if (l.status) h += '<p class="alert"><b>' + esc(l.status) + '.</b>' + (l.alt ? ' ' + esc(l.alt) + '.' : '') + '</p>';
    h += '<dl class="facts">'
      + row('Cost', esc(String(l.cost || '').replace(/\s*\|\s*/g, '; ')))
      + row('Hours', H ? esc(H.text) : notListed)
      + row('Time limit', L.text ? esc(L.text) : notListed)
      + row('Spaces', esc(l.capText || ''))
      + row('Where it is', l.where && l.where.length ? many(l.where) : '<span class="muted">Our data does not say where; follow the airport\'s signs</span>')
      + row('Getting there', l.dir ? many(l.dir) : '')
      + row('Rules', esc(l.rules || ''))
      + row('On site', esc([].concat(l.has || []).join(', ')))
      + row('EV charging', esc(l.ev || ''))
      + row('Good to know', l.tip ? many(l.tip) : '')
      + '</dl>';
    const src = l.src ? ' <a href="' + esc(l.src) + '">' + esc(a.c) + ' airport page</a>.' : l.srcNote ? ' ' + esc(cap(l.srcNote)) + '.' : '';
    h += '<p class="note">From our airport data, checked ' + esc(dateText(a.d)) + '. Rules change: follow the signs at the airport.' + src + '</p>';
    return h;
  }
  function renderCurb(a){
    const xs = a.curb || [];
    return '<h3>Curbside rules</h3>' + (xs.length ? xs.map(x => '<p>' + esc(x) + '</p>').join('')
      : '<p class="muted">Our data has no separate curbside rules for ' + esc(a.c) + (a.l ? '; the lot rules above apply.' : '.') + '</p>');
  }
  function renderRide(a){
    const r = a.rs;
    if (!r || !(r.pick.length || r.extra.length || r.notes.length)) return '<h3>If they take a ride app</h3><p class="muted">Our data has no rideshare pickup details for ' + esc(a.c) + '.</p>';
    return '<h3>If they take a ride app</h3>'
      + (r.prov.length ? '<p>' + esc(listJoin(r.prov)) + ' pick up at ' + esc(a.c) + '.</p>' : '')
      + '<ul class="ride">' + [...r.pick, ...r.extra, ...r.notes].map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>';
  }

  // ---- pickup plan (rough guidance, not airport data)
  function plan(a, land, bags, intl){
    const steps = [['Plane lands', land]];
    let t = land + PLAN.gate; steps.push(['+' + PLAN.gate + ' min to reach the gate and get off', t]);
    if (bags) { t += PLAN.bags; steps.push(['+' + PLAN.bags + ' min for checked bags', t]); }
    if (intl) { t += PLAN.customs; steps.push(['+' + PLAN.customs + ' min for passport control and customs', t]); }
    const curb = t, leave = curb - PLAN.drive;
    const out = { curb, leave, wait: leave - land, steps, notes: [] };
    const l = a.l;
    if (!l) { out.notes.push('Our data has no cell phone lot at ' + a.c + ', so plan on the curb time and ask your passenger to call when they are outside.'); return out; }
    if (l.status) out.notes.push(a.c + '\'s cell phone lot is ' + l.status.charAt(0).toLowerCase() + l.status.slice(1) + (l.alt ? '. Our data says: ' + l.alt.charAt(0).toLowerCase() + l.alt.slice(1) : '') + '.');
    const L = limit(l), H = hours(l);
    if (!l.status) {
      if (L.min && out.wait > L.min) out.notes.push('If you get to the lot as the plane lands, that is a ' + out.wait + '-minute wait, longer than the ' + adj(L.min) + ' limit at ' + a.c + '. Get to the lot no earlier than ' + clock(leave - L.min) + '.');
      else if (out.wait > 0) out.notes.push('Get to the lot as the plane lands and you would wait about ' + out.wait + ' minutes' + (L.min ? ', inside the ' + adj(L.min) + ' limit.' : '.'));
      if (H && !H.all && (!isOpen(H, land) || !isOpen(H, leave))) out.notes.push('The lot is listed as open ' + H.text + ', so it may be closed at that time. Check the airport\'s signs.');
    }
    return out;
  }
  function renderPlan(a, p){
    const hasLot = a.l && !a.l.status;
    return '<div class="planout">'
      + '<div class="pcell"><div class="note">' + (hasLot ? 'Leave the cell phone lot at about' : a.l ? 'Leave your waiting spot at about' : 'Be at the arrivals curb at about') + '</div>'
      + '<div class="big">' + esc(clock(a.l ? p.leave : p.curb)) + '</div></div>'
      + (a.l ? '<div class="pcell"><div class="note">Passenger at the curb about</div><div class="big2">' + esc(clock(p.curb)) + '</div></div>' : '') + '</div>'
      + '<ol class="steps">' + p.steps.map(s => '<li><span>' + esc(s[0]) + '</span><b>' + esc(clock(s[1])) + '</b></li>').join('')
      + (a.l ? '<li><span>-' + PLAN.drive + ' min drive from the lot to the curb</span><b>' + esc(clock(p.leave)) + '</b></li>' : '') + '</ol>'
      + p.notes.map(n => '<p class="pnote">' + esc(n) + '</p>').join('')
      + '<p class="note"><b>Rough guidance, not airport data.</b> The times are our assumptions (see how the plan works below). Your passenger\'s call from the curb beats any estimate.</p>';
  }

  // ---- cross-airport table
  function renderTable(DATA){
    return DATA.map(a => {
      const F = free(a.l), H = hours(a.l), L = limit(a.l);
      const nl = '<span class="muted">Not listed</span>';
      return '<tr><td><a href="#' + esc(a.c) + '">' + esc(label(a)) + '</a></td>'
        + '<td class="f-' + F.kind + '">' + esc(F.text) + '</td>'
        + '<td>' + (a.l ? (H ? esc(H.text.replace(/ daily$/, '')) : nl) : '') + '</td>'
        + '<td>' + (a.l ? (L.text ? esc(L.text) : nl) : '') + '</td></tr>';
    }).join('');
  }

  return { esc, dateText, clock, hours, isOpen, limit, free, stats, answer, faq, faqLd, renderLot, renderCurb, renderRide, plan, renderPlan, renderTable, PLAN, label, listJoin };
})();
if (typeof module !== 'undefined') module.exports = PKLIB;
