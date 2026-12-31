  // ---- shared helpers (also run at build time in Node to write the static figures) ----
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const money = n => '$' + Math.round(n).toLocaleString('en-US');
  const rate = n => '$' + (Number.isInteger(n) ? n : n.toFixed(2));
  const dayWord = d => d + (d === 1 ? ' day' : ' days');
  const fmtDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + MONTHS[+p[1] - 1] + ' ' + p[0] : ''; };
  const longDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + LONG[+p[1] - 1] + ' ' + p[0] : ''; };
  const median = arr => { const s = arr.slice().sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };
  const listJoin = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
  const num = x => { x = String(x); if (x.includes('/')){ const p = x.split('/'); return +p[0] / +p[1]; } return +x; };
  const fmtNum = n => String(Math.round(n * 10) / 10);

  // data text: em dashes read as commas, a few words we never use, shouting caps
  const clean = s => String(s == null ? '' : s)
    .replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2').replace(/\s*[–—]\s*/g, ', ')
    .replace(/\b(FREE|ONLY|NO|NOT|ALL|WIDELY)\b/g, w => w.toLowerCase()).replace(/(^|[.!?]\s+)(free|only|no|not|all)\b/g, (m, a, b) => a + b.charAt(0).toUpperCase() + b.slice(1)).replace(/\bseamless\b/gi, 'smooth').replace(/\bhassle-free\b/gi, 'easy')
    .replace(/\s+/g, ' ').trim();

  // drops our research notes ("verify ...") and anything about military perks; flags text that was marked unconfirmed
  const MIL = /\bUSO\b|military|armed forces/i;
  const INTERNAL = /do not state|do not name|before quoting|before citing|pages read|not confirmed from|^not verified/i;
  function tidy(raw){
    if (raw == null) return null;
    if (typeof raw === 'number') return {t:String(raw), flag:false};
    if (typeof raw !== 'string') return null;
    let flag = false;
    const out = [];
    const s = clean(raw).replace(/tell readers to check/gi, 'check');
    s.split(/(?<!\b(?:St|Mt|Dr|Ave|approx|vs))(?<=[.!?])\s+(?=[A-Z(])/).forEach(sen => {
      if (MIL.test(sen)) return;
      if (/^(verify|not verified)\b/i.test(sen)){
        flag = true;
        sen = sen.replace(/^(verify|not verified)\b[\s,;:.]*/i, '');
        if (!sen || /^(on|at|the|before|any)\b|^\(/i.test(sen) || sen.split(/\s+/).length < 4) return;
        sen = sen.charAt(0).toUpperCase() + sen.slice(1);
      }
      if (INTERNAL.test(sen)){ flag = true; return; }
      const before = sen;
      sen = sen.replace(/\s*\([^()]*\bverify\b[^()]*\)/gi, '').replace(/\s*[,;]?\s*\bverify\b[^.;()]*/gi, '')
        .replace(/\s+([.,;:])/g, '$1').replace(/[,;:]\s*$/, '').replace(/\.\./g, '.').trim();
      if (sen !== before) flag = true;
      if (sen) out.push(sen);
    });
    return {t: out.join(' ').trim(), flag};
  }

  // "toMidtownManhattan" -> "Midtown Manhattan"
  const SPECIAL = {NYC:'New York City', TMobileArena:'T-Mobile Arena', MiamiViaBrightline:'Miami by Brightline', FortLauderdaleViaBrightline:'Fort Lauderdale by Brightline', TriplyLots:'Triply lots', ColiseumBart:'Coliseum BART', tbit:'Tom Bradley International Terminal', DowntownSF:'Downtown San Francisco', DowntownLA:'Downtown Los Angeles', DowntownSLC:'Downtown Salt Lake City', DowntownDC:'Downtown Washington, DC', DoubleTree:'DoubleTree'};
  const STATES = /\s(MA|ME|CT|KY|OH|ON|WA|WI|IN|DE|NJ|SC|MD|KS|NY)$/;
  function keyLabel(k, st){
    let s = String(k).replace(/^to(?=[A-Z0-9])/, '');
    if (SPECIAL[s]) return SPECIAL[s];
    s = s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([A-Za-z])(\d)/g, '$1 $2').replace(/(\d)([A-Z])/g, '$1 $2')
      .replace(/\bMc (?=[A-Z])/g, 'Mc').replace(/\bLo Do\b/g, 'LoDo').replace(/\bNo Da\b/g, 'NoDa')
      .replace(/\s(And|Via|Of)\s/g, m => m.toLowerCase()).replace(/\bSt (?=[A-Z])/g, 'St. ').replace(/\s+/g, ' ').trim();
    if (st) s = s.replace(STATES, ', $1');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  const cityOf = a => ((a.url || '').replace(/^https?:\/\/[^/]+/, '').split('/')[1] || '').replace(new RegExp('-' + a.code.toLowerCase() + '$'), '').split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

  // ---- trip text parser: "16 miles, 30-60 min by car, ~23 min by NJ Transit train + AirTrain" ----
  const TRANSIT = /\b(MARTA|MARC|Amtrak|Acela|Metro|Metrorail|METRO|TRAX|MAX|SEPTA|BART|Caltrain|PATH|NJ Transit|LIRR|Brightline|FlyAway|Sprinter|TEXRail|DART|RTA|TANK|MetroLink|FrontRunner|Tri-Rail|AirTrain|AirRide|GRTC|VTA|MCTS|AC Transit|JET|RTD|CTA|HART|Lynx|WeGo|CATS|RideKC|Groome|Mears|SuperStar|CTtransit|GreenLine)\b|\b([Bb]us|[Ss]huttle|[Tt]rain|[Rr]ail|Line|[Tt]ransit|[Cc]onnector)\b|\bby Route \d+/;
  const TIME = /(?:~|about\s+|roughly\s+)?(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?\s*(min(?:ute)?s?'?|hours?|hrs?)\b|(\d+)h\s?(\d+)m\b/i;
  const MILES = /^(~|about\s+|approx\.?\s+|roughly\s+)?(\d+(?:\.\d+)?|\d+\/\d+)(?:\s*-\s*(\d+(?:\.\d+)?))?(\+)?\s*(?:road\s+)?(?:miles?|mi)\b\.?/i;
  function minutes(seg){
    const m = TIME.exec(seg); if (!m) return null;
    if (m[4]) { const v = +m[4] * 60 + +m[5]; return {lo:v, hi:v}; }
    const f = /^h/i.test(m[3]) ? 60 : 1;
    return {lo:+m[1] * f, hi:(m[2] ? +m[2] : +m[1]) * f};
  }
  function parseTrip(raw){
    const t = tidy(raw);
    if (!t || !t.t) return null;
    const r = {text:t.t, flag:t.flag, miles:null, drive:[], transit:[], fares:[], notes:[], driveMin:null, transitMin:null};
    const segs = t.t.split(/[,;](?![^()]*\))\s*|(?<!\b(?:St|Mt|Dr|Ave|approx|vs))\.\s+(?=[A-Z0-9$~(])/).map(x => x.trim().replace(/\.$/, '')).filter(Boolean);
    segs.forEach((seg, i) => {
      if (i === 0){
        const m = MILES.exec(seg);
        if (m){
          const lo = num(m[2]), hi = m[3] ? +m[3] : lo;
          r.miles = {lo, hi, mid:(lo + hi) / 2, txt:(m[1] ? 'about ' : '') + (m[2].includes('/') ? m[2] : fmtNum(lo)) + (m[3] ? '-' + fmtNum(hi) : '') + (m[4] ? '+' : '') + (lo === 1 && !m[3] ? ' mile' : ' miles')};
          const rest = seg.slice(m[0].length).trim();
          if (rest && !/^by (car|road)$/i.test(rest)) r.notes.push(rest);
          return;
        }
      }
      const tm = minutes(seg);
      if (/\bTriply\b/.test(seg)) r.notes.push(seg);
      else if (/\b(rideshare|taxi|Taxi|cab)\b/.test(seg) && /\$/.test(seg) || /flat[- ]rate|taxi flat|flat fare/i.test(seg)) r.fares.push(seg);
      else if (TRANSIT.test(seg)){ r.transit.push(seg); if (tm && !r.transitMin) r.transitMin = tm; }
      else if (tm){ r.drive.push(seg); if (!r.driveMin) r.driveMin = tm; }
      else r.notes.push(seg);
    });
    return r;
  }

  // every keyDistances entry as a row (research notes with no usable text are skipped)
  function places(a){
    const kd = a.keyDistances || {};
    const rows = [];
    Object.keys(kd).forEach(k => {
      if (k === 'competitiveAdvantage') return;
      const p = parseTrip(kd[k]);
      if (!p) return;
      p.key = k; p.place = keyLabel(k, true);
      rows.push(p);
    });
    return rows;
  }
  const CITY_KEYS = [/^toDowntown/, /^toMidtown/, /^toCenterCity/, /^toUptown/];
  function cityRow(a){
    const rows = places(a);
    const r = rows.find(x => CITY_KEYS.some(re => re.test(x.key)));
    if (r) return r;
    const p = parseTrip(a.distanceFromCity);
    if (!p) return null;
    const m = /\b(?:of|from)\s+((?:downtown\s+)?[A-Z][^,.;(]*?)(?=\s*(?:[,.;(]|\bvia\b|\bacross\b|\bat\b|$))/.exec(p.text);
    p.key = 'city'; p.place = m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) : 'City center';
    return p;
  }

  // ---- Triply lots: free airport transport rule, same as the parking cost calculator ----
  const NO_SHUTTLE = [/^\s*no\b[^.;:]{0,20}shuttle/i, /suspended/i, /not free/i, /\bfees?\b/i, /not included/i, /not an airp/i];
  const FREE_RIDE = s => /\b(valet|driver)s?\b[^.]*\b(terminal|airport)\b/i.test(s) && !/\$\s?\d|\bfees?\b|not free|\bcharge/i.test(s);
  function shuttleWarning(raw, susp){
    const s = clean(raw).replace(/\s+/g, ' ').trim();
    if (!s) return susp ? 'Shuttle suspended' : 'No shuttle details listed';
    if (!susp && (!NO_SHUTTLE.some(re => re.test(s)) || FREE_RIDE(s))) return '';
    if (/not an airp/i.test(s)) return 'Shuttle serves the cruise terminal, not the airport';
    const parts = s.split(/(?<=[.;!])\s+/);
    let w = parts.find(p => NO_SHUTTLE.some(re => re.test(p))) || parts[0];
    w = w.replace(/[.;!]+$/, '');
    if (w.length > 80){ const c = w.slice(0, 78); w = c.slice(0, c.lastIndexOf(' ')).replace(/[,.;:]$/, '') + '…'; }
    return w;
  }
  function shortShuttle(s){
    if (!s) return '';
    s = clean(s).replace(/\b([a-z]{2,})([A-Z][a-z]+)/g, '$1. $2').replace(/\s+/g, ' ').trim();
    if (s.length <= 90) return s;
    const cut = s.slice(0, 88);
    return cut.slice(0, cut.lastIndexOf(' ')).replace(/[,.;:]$/, '') + '…';
  }
  function distText(d){
    if (!d) return '';
    d = clean(d).replace(/\s*\(.*?\)\s*/g, '').trim();
    return /from/i.test(d) ? d : d + ' from the airport';
  }
  function lotPick(a, days, incl){
    const rows = (a.lots || []).filter(l => typeof l.dailyRate === 'number').map(l => {
      const min = l.minStay && l.minStay > 1 ? l.minStay : 0;
      return {name:clean(l.name), rate:l.dailyRate, total:l.dailyRate * days, min, blocked:min > 0 && days < min, warn:shuttleWarning(l.shuttle, !!l.shuttleSuspended), dist:distText(l.distance), shuttle:shortShuttle(l.shuttle)};
    }).sort((x, y) => x.total - y.total);
    const open = rows.filter(r => !r.blocked);
    const ok = open.filter(r => incl || !r.warn);
    const best = ok[0] || null;
    const cheaperSkipped = incl ? null : open.find(r => r.warn && (!best || r.total < best.total)) || null;
    return {rows, best, open, cheaperSkipped, blocked:rows.filter(r => r.blocked)};
  }

  // ---- amenities: quick facts read only where the text plainly says ----
  function wifiFact(a){
    const w = a.wifi;
    if (!w) return {v:'Not in our guide', k:'none'};
    const t = tidy(w.cost);
    if (!t || !t.t) return {v: t && t.flag ? 'Not confirmed' : 'Not in our guide', k:'none'};
    if (t.flag) return {v:'Not confirmed', k:'none'};
    if (/^free\b/i.test(t.t)) return {v:'Free', k:'yes'};
    if (/\bfree\b/i.test(t.t)) return {v:'Free, with limits', k:'yes'};
    return {v:'See details', k:'other'};
  }
  function luggageFact(a){
    const L = a.luggageStorage;
    if (!L) return {v:'Not in our guide', k:'none'};
    const o = L.onSite != null ? L.onSite : L.onAirport;
    if (o == null) return {v:'Not in our guide', k:'none'};
    if (typeof o === 'object'){
      const p = tidy(o.provider);
      if (!p || !p.t) return {v:'See details', k:'other'};
      return /^no\b/i.test(p.t) ? {v:'No', k:'no'} : {v:'Yes, ' + p.t, k:'yes'};
    }
    const t = tidy(o);
    if (!t || !t.t || t.flag) return {v:'Not confirmed', k:'none'};
    if (/not widely|limited on-site/i.test(t.t)) return {v:'Limited', k:'other'};
    if (/^(no|none)\b|not available|unable to provide|no luggage|no on-airport|no dedicated/i.test(t.t)) return {v:'No', k:'no'};
    if (/available|locker|offers|service/i.test(t.t)) return {v:'Yes', k:'yes'};
    return {v:'See details', k:'other'};
  }
  function hasContent(v){
    if (v == null) return false;
    if (typeof v === 'number') return true;
    if (typeof v === 'string'){ const t = tidy(v); return !!(t && t.t); }
    if (Array.isArray(v)) return v.some(hasContent);
    return Object.keys(v).some(k => !SKIP.has(k) && hasContent(v[k]));
  }
  function petFact(a){
    const p = a.petFacilities;
    if (!p) return {v:'Not in our guide', k:'none'};
    const n = typeof p.totalReliefAreas === 'number' ? p.totalReliefAreas : typeof p.total === 'number' ? p.total : null;
    if (n != null) return {v:n + (n === 1 ? ' area' : ' areas'), k:'yes', n};
    const t = tidy(p.total);
    if (t && t.t && !t.flag){
      const m = /^(\d+)\s/.exec(t.t);
      if (m) return {v:m[1] + (+m[1] === 1 ? ' area' : ' areas'), k:'yes', n:+m[1]};
      if (/relief area/i.test(t.t)) return {v:'Yes', k:'yes'};
    }
    return hasContent(p) && !(t && t.flag) ? {v:'Yes', k:'yes'} : {v: t && t.flag ? 'Not confirmed' : 'Not in our guide', k:'none'};
  }
  const NOT_LOUNGE = /^not verified|^no dedicated|opening 20\d\d|\bUSO\b|military/i;
  function loungeList(a){
    const L = a.lounges, out = [];
    if (!L || typeof L !== 'object') return out;
    Object.keys(L).forEach(k => {
      if (/^(planned|upcoming|uso)$|priorityPass/i.test(k) || !Array.isArray(L[k])) return;
      L[k].forEach(x => {
        const name = typeof x === 'string' ? x : x && x.name;
        if (!name || NOT_LOUNGE.test(name) || MIL.test(JSON.stringify(x))) return;
        out.push({name:clean(name), group:k, x});
      });
    });
    return out;
  }
  function loungeFact(a){
    const n = loungeList(a).length;
    if (n) return {v:n + ' listed', k:'yes', n};
    return hasContent(a.lounges) ? {v:'See details', k:'other', n:0} : {v:'Not in our guide', k:'none', n:0};
  }
  const OPEN_ACCESS = /priority pass|day pass|paid|walk-in|walk-up|one-day pass|one-time pass|open to all/i;
  function openLounge(a){ return loungeList(a).some(l => typeof l.x === 'string' ? /priority pass/i.test(l.x) : OPEN_ACCESS.test(JSON.stringify(l.x.access || '') + ' ' + (l.x.note || ''))); }

  // ---- amenities: render the guide's own lists and text ----
  const SKIP = new Set(['source','website','booking','phone','customerServiceNumber','uso','competitiveAdvantage']);
  const LBL = {networkName:'Network', cost:'Cost', coverage:'Where it works', avgSpeed:'Average speed', speed:'Speed', terminalASpeed:'Terminal A', terminal4Speed:'Terminal 4', peakCongestionSpeed:'At busy times', loginProcess:'How to log in', loginUrl:'Login page', provider:'Provider', technology:'Technology', howToConnect:'How to connect', premiumOption:'Paid option', note:'Note', notes:'Note', onSite:'At the airport', onAirport:'At the airport', details:'Details', offSiteAlternatives:'Bag storage services named in our guide', rate:'Rate', ratePerBag:'Rate per bag', locations:'Where', insurance:'Cover', protection:'Cover', maxDuration:'Longest stay', hours:'Hours', limitation:'Limits', pricing:'Prices', additionalServices:'Other services', comparison:'In short', luggageCarts:'Luggage carts', total:'Relief areas', totalReliefAreas:'Relief areas', indoor:'Indoor', outdoor:'Outdoor', dogPark:'Dog park', features:'Features', amenities:"What's there", terminals:'By terminal', arkFacility:'Animal facility', services:'Services', animals:'Animals', size:'Size', indoorReliefAreas:'Indoor relief areas', outdoorReliefAreas:'Outdoor relief areas', indoorLocations:'Indoor', outdoorLocations:'Outdoor', preSecurity:'Before security', postSecurity:'After security', type:'Type', location:'Location', access:'Who can get in', status:'Status', membership:'Membership', creditCard:'Credit card', dayPass:'Day pass', priorityPassTip:'Priority Pass', importantNote:'Worth knowing', other:'Other', planned:'Planned', upcoming:'Coming soon', purseOrCameraBag:'Purse or camera bag', smallBag:'Small bag', mediumSuitcase:'Medium suitcase', largeSuitcase:'Large suitcase', oversized:'Oversized', name:'Name'};
  const label = (k, ctx) => ctx === 'luggage' && k === 'coverage' ? 'Cover' : (LBL[k] || keyLabel(k));
  const flagTag = '<span class="tag min">Not yet confirmed</span>';
  function txt(v){ const t = tidy(v); return t && t.t ? esc(t.t) + (t.flag ? ' ' + flagTag : '') : ''; }
  function card(o, ctx){
    const titleKey = ['name','provider'].find(k => typeof o[k] === 'string');
    const title = titleKey ? txt(o[titleKey]) : '';
    const body = Object.keys(o).filter(k => k !== titleKey).map(k => kv(k, o[k], ctx, 2)).join('');
    if (!title && !body) return '';
    return '<li class="card">' + (title ? '<p class="card-t">' + title + '</p>' : '') + body + '</li>';
  }
  function listHtml(arr, ctx, depth){
    const objs = arr.filter(x => x && typeof x === 'object');
    if (objs.length){
      const keep = objs.filter(o => !(typeof o.name === 'string' && NOT_LOUNGE.test(o.name)) && !MIL.test(JSON.stringify(o)));
      const html = keep.map(o => card(o, ctx)).join('');
      return html ? '<ul class="cards">' + html + '</ul>' : '';
    }
    const items = arr.map(txt).filter(Boolean);
    return items.length ? '<ul class="dots">' + items.map(i => '<li>' + i + '</li>').join('') + '</ul>' : '';
  }
  function kv(k, v, ctx, depth){
    if (SKIP.has(k) || v == null) return '';
    if (typeof v === 'string' || typeof v === 'number'){
      const t = txt(v);
      return t ? '<p class="kv"><span class="k">' + esc(label(k, ctx)) + ':</span> ' + t + '</p>' : '';
    }
    const inner = Array.isArray(v) ? listHtml(v, ctx, depth + 1) : block(v, ctx, depth + 1);
    if (!inner) return '';
    const h = depth === 0 ? 'h3' : 'h4';
    return '<div class="grp"><' + h + ' class="gh">' + esc(label(k, ctx)) + '</' + h + '>' + inner + '</div>';
  }
  function block(o, ctx, depth){
    if (o == null) return '';
    if (typeof o !== 'object') return txt(o) ? '<p>' + txt(o) + '</p>' : '';
    if (Array.isArray(o)) return listHtml(o, ctx, depth);
    return Object.keys(o).map(k => kv(k, o[k], ctx, depth || 0)).join('');
  }
  function prep(DATA){ DATA.forEach(a => { a.name = clean(a.name); a.city = cityOf(a); a.search = (a.code + ' ' + a.city + ' ' + a.name).toLowerCase(); }); return DATA; }
