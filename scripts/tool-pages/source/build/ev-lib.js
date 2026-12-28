const EVLIB = (function(){
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const fmtDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + MONTHS[+p[1] - 1] + ' ' + p[0] : ''; };
  const longDate = s => { const p = String(s || '').split('-'); return p.length === 3 ? (+p[2]) + ' ' + LONG[+p[1] - 1] + ' ' + p[0] : ''; };
  const rate = n => '$' + (Number.isInteger(n) ? n : n.toFixed(2));
  const listJoin = xs => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
  const nm = a => a.city + ' (' + a.c + ')';
  const real = f => !f.unconfirmed && !f.planned;
  const hasInfo = a => a.ev.facilities.some(real) || (!a.ev.facilities.length && a.ev.totals.length > 0);
  const lead = s => { const m = String(s || '').match(/^(\d+)\b/); return m ? +m[1] : 0; };
  const PAIDISH = /\bpaid\b(?! parking)|kwh|per charge|\/charge|varies|\bapp\b|network rates|full charge|per session/i;
  const isDC = s => /\bDC\b|DCFC/i.test(s || '') && !/\bnone\b|\bno public\b/i.test(s || '');

  function summary(a){
    const fac = a.ev.facilities.filter(real), free = fac.filter(f => f.free);
    let parts;
    if (!hasInfo(a)){
      parts = [a.ev.facilities.length ? 'Our airport guide has only unconfirmed EV charging details for ' + a.c + '. ' : 'Our airport guide has no on-airport EV charging details for ' + a.c + '. '];
    } else {
      parts = [a.c + ': our guide lists on-airport charging at ', [fac.length + (fac.length === 1 ? ' spot' : ' spots')]];
      if (free.length) parts.push(', free with parking at ', [free.length === fac.length ? (fac.length === 1 ? 'that spot' : 'all of them') : free.length + ' of them'], '. ');
      else parts.push(', none of them listed as free. ');
    }
    if (a.lots.length) parts.push(a.lots.length === 1 ? '1 Triply lot lists EV charging: ' : a.lots.length + ' Triply lots list EV charging: ', [a.lots.map(l => l.n + ' at ' + rate(l.r) + ' a day').join(', ')], '.');
    else parts.push(a.hasLots ? 'No Triply lot at ' + a.c + ' lists EV charging.' : 'Triply has no lot at ' + a.c + ' in this data.');
    return {parts};
  }

  function freeRows(DATA){
    return DATA.filter(a => a.ev.facilities.some(f => f.free)).map(a => {
      const free = a.ev.facilities.filter(f => f.free);
      const where = free.map(f => f.name + (f.count ? ': ' + f.count : (f.name === 'Charging locations' && f.location ? ': ' + f.location : '')) + (/tesla/i.test(f.type) ? ' (' + f.type + ')' : ''));
      const total = a.ev.totals.filter(t => !/^DC fast/i.test(t))[0] || '';
      const n = free.reduce((s, f) => s + lead(f.count), 0);
      return {a, where, total, n};
    }).sort((x, y) => x.a.c.localeCompare(y.a.c));
  }
  function lotRows(DATA){
    const rows = [];
    DATA.forEach(a => a.lots.forEach(l => rows.push({a, l})));
    return rows.sort((x, y) => x.a.c.localeCompare(y.a.c) || x.l.r - y.l.r);
  }

  function stats(DATA){
    const fr = freeRows(DATA);
    const big = fr.slice().sort((x, y) => y.n - x.n || x.a.c.localeCompare(y.a.c)).slice(0, 4).sort((x, y) => x.a.c.localeCompare(y.a.c));
    const lots = lotRows(DATA);
    const paid = DATA.filter(a => {
      if (a.ev.facilities.some(f => f.free)) return false;
      const costs = a.ev.facilities.filter(real).map(f => f.cost).filter(Boolean).concat(a.ev.rates);
      return costs.length > 0 && costs.every(c => PAIDISH.test(c));
    });
    const none = DATA.filter(a => !hasInfo(a));
    const dc = DATA.filter(a => a.ev.facilities.some(f => real(f) && (isDC(f.type) || isDC(f.text))) || a.ev.totals.some(isDC) || a.ev.rates.some(isDC));
    const dates = key => { const c = {}; const D = key === 'pd' ? DATA.filter(a => a.hasLots) : DATA; D.forEach(a => { if (a[key]) c[a[key]] = (c[a[key]] || 0) + 1; }); const main = Object.keys(c).sort((x, y) => c[y] - c[x])[0]; const others = D.filter(a => a[key] && a[key] !== main); return longDate(main) + (others.length ? ', except ' + listJoin(others.map(a => nm(a) + ' on ' + longDate(a[key]))) : ''); };
    const lotSentence = lots.length ? lots.length + ' off-airport lot' + (lots.length === 1 ? '' : 's') + ' on Triply list' + (lots.length === 1 ? 's' : '') + ' EV charging: ' + listJoin(lots.map(r => r.l.n + ' at ' + r.a.city + ' (' + r.a.c + ', ' + rate(r.l.r) + ' a day)')) + '.' : 'No off-airport lot on Triply lists EV charging.';
    return {
      n:String(DATA.length), nAny:String(DATA.filter(hasInfo).length), nFree:String(fr.length),
      freeList:listJoin(fr.map(r => nm(r.a))), freeShort:listJoin(big.map(r => nm(r.a))),
      lotShort:lots.length ? 'Of the off-airport lots Triply sells, ' + lots.length + ' list EV charging, at ' + listJoin([...new Set(lots.map(r => nm(r.a)))]) + '.' : 'None of the off-airport lots Triply sells lists EV charging.',
      nLots:String(lots.length), nAllLots:String(DATA.reduce((s, a) => s + a.nLots, 0)), lotSentence,
      paidList:listJoin(paid.map(nm)), nNoInfo:String(none.length), noneList:listJoin(none.map(nm)),
      dcList:listJoin(dc.slice(0, 4).map(nm)),
      evDates:dates('d'), lotDates:dates('pd')
    };
  }
  return {fmtDate, longDate, rate, listJoin, summary, freeRows, lotRows, stats, hasInfo};
})();
