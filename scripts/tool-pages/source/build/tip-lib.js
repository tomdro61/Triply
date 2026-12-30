const TIPLIB = (function(){
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const fmtDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + MONTHS[+p[1] - 1] + ' ' + p[0] : ''; };
  const longDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + LONG[+p[1] - 1] + ' ' + p[0] : ''; };
  const clean = s => String(s == null ? '' : s).replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1-$2').replace(/\s*[\u2013\u2014]\s*/g, ', ').replace(/\s+/g, ' ').trim();
  const money = n => '$' + Math.round(n).toLocaleString('en-US');
  const listJoin = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
  const N = '(\\d+(?:\\.\\d+)?)';
  const R = '\\$' + N + '(?:-\\$?' + N + ')?';
  // a trailing "(...)" is kept as a note; any other leftover text means the string is not parsed
  function tail(rest){
    rest = rest.trim();
    if (!rest) return {ok:true, note:''};
    const m = rest.match(/^\((.+)\)$/);
    return m ? {ok:true, note:m[1]} : {ok:false};
  }
  // returns null when the string can't be read as a figure
  function parse(raw){
    const s = clean(raw); let m, t;
    if ((m = s.match(new RegExp('^' + R + ' per (person|bag)\\b(.*)$', 'i'))) && (t = tail(m[4])).ok)
      return {unit:m[3].toLowerCase(), lo:+m[1], hi:+(m[2] || m[1]), note:t.note};
    if ((m = s.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)% of (?:the )?fare(.*)$/i)) && (t = tail(m[3])).ok)
      return {unit:'pct', lo:+m[1], hi:+m[2], note:t.note};
    if ((m = s.match(new RegExp('^' + R + ' at drop-off, ' + R + ' at pick-?up$', 'i'))))
      return {unit:'flat', lo:+m[1] + +m[3], hi:+(m[2] || m[1]) + +(m[4] || m[3]), times:2, note:''};
    if ((m = s.match(/^In-app(?: tipping)?, typically (?:\$(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?) or )?(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)%$/i)))
      return {unit:'app', flo:m[1] ? +m[1] : null, fhi:m[2] ? +m[2] : null, lo:+m[3], hi:+m[4], note:''};
    if ((m = s.match(new RegExp('^' + R + '(.*)$'))) && (t = tail(m[3])).ok)
      return {unit:'flat', lo:+m[1], hi:+(m[2] || m[1]), times:1, note:t.note};
    return null;
  }
  const MAIN = ['shuttleDriver', 'valet', 'skycap', 'taxi', 'rideshare'];
  const LABEL = {shuttleDriver:'Parking shuttle driver', valet:'Valet', valetParking:'Valet parking', skycap:'Skycap (curbside bag check)', taxi:'Taxi', rideshare:'Rideshare', waterTaxi:'Water taxi', hotelBellman:'Hotel bellman', skiShuttleDriver:'Ski shuttle driver', note:'Note'};
  const labelOf = k => LABEL[k] || k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
  const valetKey = t => t.valetParking != null ? 'valetParking' : (t.valet != null ? 'valet' : null);

  // the most common string per field across airports: the "general" profile
  function general(DATA){
    const g = {};
    MAIN.forEach(k => {
      const c = {};
      DATA.forEach(a => { const v = a.t[k] != null ? a.t[k] : (k === 'valet' ? a.t.valetParking : null); if (v != null && parse(v)) c[clean(v)] = (c[clean(v)] || 0) + 1; });
      const best = Object.keys(c).sort((x, y) => c[y] - c[x])[0];
      if (best) g[k] = best;
    });
    return g;
  }

  // one tip plan: lines with low/high, and totals of the lines that could be worked out
  function plan(t, inp){
    const lines = [];
    const P = Math.max(1, inp.people | 0), rideN = inp.rides | 0, shN = inp.shuttle | 0, sky = Math.max(0, inp.skycap | 0), fare = +inp.fare || 0;
    const add = (key, label, raw, lo, hi, calc, why) => lines.push({key, label, raw:raw == null ? '' : clean(raw), lo, hi, calc, counted:why == null, why:why || ''});
    const ride = n => n === 1 ? '1 ride' : n + ' rides';
    if (shN > 0){
      const raw = t.shuttleDriver, p = raw != null ? parse(raw) : null;
      if (raw == null) add('shuttleDriver', LABEL.shuttleDriver, null, 0, 0, '', 'Our guide has no figure for this airport.');
      else if (p && p.unit === 'person') add('shuttleDriver', LABEL.shuttleDriver, raw, p.lo * P * shN, p.hi * P * shN, rng(p.lo, p.hi) + ' x ' + P + (P === 1 ? ' person' : ' people') + ' x ' + ride(shN));
      else if (p && p.unit === 'bag'){
        // a per-bag shuttle tip: count the bags the user entered, else one bag per person
        const bags = inp.bags != null ? Math.max(0, inp.bags | 0) : (sky || P);
        add('shuttleDriver', LABEL.shuttleDriver, raw, p.lo * bags * shN, p.hi * bags * shN, rng(p.lo, p.hi) + ' x ' + bags + (bags === 1 ? ' bag' : ' bags') + ' x ' + ride(shN) + (inp.bags == null && !sky ? ' (one bag each assumed)' : ''));
      }
      else add('shuttleDriver', LABEL.shuttleDriver, raw, 0, 0, '', 'Shown as written; not added to the total.');
    }
    if (inp.valet){
      const k = valetKey(t), raw = k ? t[k] : null, p = raw != null ? parse(raw) : null;
      if (raw == null) add('valet', LABEL.valet, null, 0, 0, '', 'Our guide has no valet figure for this airport.');
      else if (p && p.unit === 'flat') add(k, LABEL[k], raw, p.lo, p.hi, p.times === 2 ? rng(p.lo, p.hi) + ' (drop-off and pickup)' : rng(p.lo, p.hi) + ', one figure in the guide');
      else add(k, LABEL[k], raw, 0, 0, '', 'Shown as written; not added to the total.');
    }
    if (sky > 0){
      const raw = t.skycap, p = raw != null ? parse(raw) : null;
      if (raw == null) add('skycap', LABEL.skycap, null, 0, 0, '', 'Our guide has no figure for this airport.');
      else if (p && p.unit === 'bag') add('skycap', LABEL.skycap, raw, p.lo * sky, p.hi * sky, rng(p.lo, p.hi) + ' x ' + sky + (sky === 1 ? ' bag' : ' bags'));
      else add('skycap', LABEL.skycap, raw, 0, 0, '', 'Shown as written; not added to the total.');
    }
    if (rideN > 0 && (inp.ride === 'taxi' || inp.ride === 'rideshare')){
      const k = inp.ride, raw = t[k], p = raw != null ? parse(raw) : null;
      if (raw == null) add(k, LABEL[k], null, 0, 0, '', 'Our guide has no figure for this airport.');
      else if (!p || (p.unit !== 'pct' && p.unit !== 'app')) add(k, LABEL[k], raw, 0, 0, '', 'Shown as written; not added to the total.');
      else if (!(fare > 0)) add(k, LABEL[k], raw, 0, 0, '', 'Type your fare to work this out.');
      else {
        let lo = p.lo / 100 * fare, hi = p.hi / 100 * fare, calc = p.lo + '-' + p.hi + '% of ' + money2(fare);
        if (p.unit === 'app' && p.flo != null){ lo = Math.min(lo, p.flo); hi = Math.max(hi, p.fhi); calc = rng(p.flo, p.fhi) + ' or ' + calc + ', whichever range is wider'; }
        add(k, LABEL[k], raw, lo * rideN, hi * rideN, calc + ' x ' + ride(rideN));
      }
    }
    const c = lines.filter(l => l.counted);
    return {lines, lo:c.reduce((s, l) => s + l.lo, 0), hi:c.reduce((s, l) => s + l.hi, 0)};
  }
  function rng(lo, hi){ return lo === hi ? money2(lo) : money2(lo) + '-' + money2(hi).slice(1); }
  function money2(n){ return '$' + (Number.isInteger(n) ? n : n.toFixed(2)); }
  const range = (lo, hi) => Math.round(lo) === Math.round(hi) ? money(lo) : money(lo) + ' to ' + money(hi);

  // survey of every field: parsed cleanly, parsed with a note, or not parsed
  function survey(DATA){
    const out = {objects:DATA.length, cleanObjects:0, fields:0, clean:0, withNote:0, unparsed:[], notes:[], extras:[]};
    DATA.forEach(a => {
      let ok = true;
      Object.keys(a.t).forEach(k => {
        if (k === 'note'){ out.extras.push(a.c + ' note'); return; }
        if (!MAIN.includes(k) && k !== 'valetParking'){ out.extras.push(a.c + ' ' + k); }
        out.fields++;
        const p = parse(a.t[k]);
        if (!p){ out.unparsed.push(a.c + ' ' + k + ': ' + clean(a.t[k])); ok = false; }
        else if (p.note){ out.withNote++; out.notes.push(a.c + ' ' + k); ok = false; }
        else out.clean++;
      });
      if (ok) out.cleanObjects++;
    });
    return out;
  }

  // figures for the short answer, FAQ and the "where airports differ" table
  function stats(DATA){
    const G = general(DATA);
    const core = s => { const p = s == null ? null : parse(s); return p ? [p.unit, p.lo, p.hi, p.times || 0].join() : 'x'; };
    const has = (k, v) => DATA.filter(a => a.t[k] != null && core(a.t[k]) === core(v));
    const vk = a => valetKey(a.t);
    const same = k => has(k, G[k]).length;
    const ex = plan(G, {people:2, shuttle:2, valet:false, skycap:2, rides:0});
    const sh = plan(G, {people:2, shuttle:2});
    const nm = a => a.city + ' (' + a.c + ')';
    const splitA = DATA.filter(a => { const k = vk(a); const p = k ? parse(a.t[k]) : null; return p && p.times === 2; });
    const noValet = DATA.filter(a => { const k = vk(a); return !k || !parse(a.t[k]); }).sort((x, y) => x.c.localeCompare(y.c));
    const flatToo = DATA.filter(a => { const p = a.t.rideshare != null ? parse(a.t.rideshare) : null; return p && p.unit === 'app' && p.flo != null; });
    // one sentence per different note, not one per airport
    const notes = k => {
      const by = new Map();
      DATA.forEach(a => { const p = a.t[k] != null ? parse(a.t[k]) : null; if (p && p.note) by.set(p.note, [...(by.get(p.note) || []), a]); });
      return [...by].map(([note, as]) => 'At ' + (as.length > 3 ? as.length + ' airports' : listJoin(as.map(nm))) + ' the guide adds: "' + note.charAt(0).toUpperCase() + note.slice(1) + '."').join(' ');
    };
    const shNote = notes('shuttleDriver'), taxiNote = notes('taxi');
    const phrase = (c, n) => c === n ? 'all ' + n + ' airports' : c + ' of ' + n + ' airports';
    const sk2 = plan(G, {skycap:2});
    const tx50 = plan(G, {ride:'taxi', rides:1, fare:50});
    const counts = {};
    DATA.forEach(a => { counts[a.d] = (counts[a.d] || 0) + 1; });
    const main = Object.keys(counts).sort((x, y) => counts[y] - counts[x])[0];
    const others = DATA.filter(a => a.d !== main).map(a => a.city + ' (' + a.c + ') on ' + longDate(a.d));
    return {
      n:String(DATA.length), gShuttle:G.shuttleDriver, gSkycap:G.skycap, gValet:G.valet, gTaxi:G.taxi, gRide:G.rideshare,
      exRange:range(ex.lo, ex.hi), shRange:range(sh.lo, sh.hi),
      shPhrase:phrase(same('shuttleDriver'), DATA.length), skPhrase:phrase(same('skycap'), DATA.length), txPhrase:phrase(same('taxi'), DATA.length),
      valetNote:[splitA.length ? 'At ' + listJoin(splitA.map(nm)) + ' it says ' + clean(splitA[0].t[vk(splitA[0])]).replace(', $', ' and $') + '.' : '',
        noValet.length ? 'It has no valet tip figure for ' + listJoin(noValet.map(nm)) + '.' : ''].filter(Boolean).join(' ') || 'Tip less if the service was slow.',
      rideNote:flatToo.length ? 'At ' + (flatToo.length > 3 ? flatToo.length + ' airports' : listJoin(flatToo.map(nm))) + ' it gives a dollar figure as well, and the calculator uses the wider of the two ranges.' : 'The calculator uses that range.',
      shNote, taxiNote, skTwo:range(sk2.lo, sk2.hi), taxi50:range(tx50.lo, tx50.hi),
      dates:longDate(main) + (others.length ? ', except ' + listJoin(others) : ''), mainDate:main
    };
  }

  // rows for the "where airports differ from the common figure" table
  function diffs(DATA){
    const G = general(DATA), rows = [];
    DATA.forEach(a => {
      const items = [];
      Object.keys(a.t).forEach(k => {
        const v = clean(a.t[k]);
        const base = k === 'valetParking' ? G.valet : G[k];
        const sig = s => { const p = parse(s); return p ? JSON.stringify(p) : clean(s); };
        if (base == null || sig(v) !== sig(base)) items.push({k, label:labelOf(k), v, parsed:k !== 'note' && !!parse(a.t[k])});
      });
      if (!valetKey(a.t)) items.push({k:'valet', label:'Valet', v:'No valet figure in our guide', parsed:false, missing:true});
      if (items.length) rows.push({a, items});
    });
    return rows;
  }

  return {clean, parse, plan, general, survey, stats, diffs, labelOf, money, range, fmtDate, longDate, listJoin, MAIN, valetKey};
})();
