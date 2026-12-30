  // ---- page 1 figures (run in the page and at build time) ----
  const apName = a => a.city + ' (' + a.code + ')';
  function datePhrase(DATA, key){
    const counts = {};
    DATA.forEach(a => { counts[a[key]] = (counts[a[key]] || 0) + 1; });
    const main = Object.keys(counts).sort((x, y) => counts[y] - counts[x])[0];
    const others = DATA.filter(a => a[key] !== main).map(a => apName(a) + ' on ' + longDate(a[key]));
    return longDate(main) + (others.length ? ', except ' + listJoin(others) : '');
  }
  const fareLo = arr => { for (const f of arr){ const m = /\$(\d+)(?:\s*-\s*\$?(\d+))?\s*rideshare/i.exec(f); if (m) return {lo:+m[1], hi:m[2] ? +m[2] : +m[1], txt:'$' + m[1] + (m[2] ? '-' + m[2] : '')}; } return null; };
  function cityRows(DATA){ return DATA.map(a => ({a, r:cityRow(a)})); }
  function stats1(DATA){
    const rows = cityRows(DATA);
    const mi = rows.filter(x => x.r && x.r.miles);
    const mids = mi.map(x => x.r.miles.mid);
    const minM = Math.min.apply(null, mids), maxM = Math.max.apply(null, mids);
    const closest = mi.filter(x => x.r.miles.mid === minM).map(x => x.a.code).sort();
    const far = mi.slice().sort((x, y) => y.r.miles.mid - x.r.miles.mid).slice(0, 2);
    const dr = rows.filter(x => x.r && x.r.driveMin);
    const fast = dr.slice().sort((x, y) => x.r.driveMin.hi - y.r.driveMin.hi || x.r.driveMin.lo - y.r.driveMin.lo)[0];
    const slow = dr.slice().sort((x, y) => y.r.driveMin.hi - x.r.driveMin.hi || y.r.driveMin.lo - x.r.driveMin.lo)[0];
    const rng = m => m.lo === m.hi ? m.lo + ' min' : m.lo + '-' + m.hi + ' min';
    const tr = rows.filter(x => x.r && x.r.transitMin);
    const quick = tr.filter(x => x.r.driveMin && x.r.transitMin.hi < x.r.driveMin.hi).sort((x, y) => x.a.code.localeCompare(y.a.code));
    const fares = rows.map(x => ({a:x.a, f:x.r && fareLo(x.r.fares)})).filter(x => x.f);
    const fCheap = fares.slice().sort((x, y) => x.f.lo - y.f.lo || x.f.hi - y.f.hi)[0];
    const fDear = fares.slice().sort((x, y) => y.f.hi - x.f.hi || y.f.lo - x.f.lo)[0];
    const lots5 = DATA.map(a => lotPick(a, 5, false).best).filter(Boolean).map(b => b.total);
    return {
      nCity: String(mi.length), medMiles: fmtNum(median(mids)), minMiles: fmtNum(minM),
      closest: listJoin(closest), farthest: listJoin(far.map(x => x.a.code + ' (' + x.r.miles.txt + ' to ' + x.r.place + ')')),
      fastDrive: rng(fast.r.driveMin), fastCode: fast.a.code, slowDrive: rng(slow.r.driveMin), slowCode: slow.a.code,
      nTransit: String(tr.length), nQuick: String(quick.length), quickList: listJoin(quick.map(x => x.a.code)),
      fareCheap: fCheap.f.txt + ' at ' + fCheap.a.code, fareDear: fDear.f.txt + ' at ' + fDear.a.code,
      lotMed: money(median(lots5)), lotN: String(lots5.length), lotMin: money(Math.min.apply(null, lots5)), lotMax: money(Math.max.apply(null, lots5)),
      gDates: datePhrase(DATA, 'checked'), pDates: datePhrase(DATA, 'pchecked'), nAirports: String(DATA.length)
    };
  }
  function cityTable(DATA){
    const rows = cityRows(DATA).sort((x, y) => ((x.r && x.r.miles) ? x.r.miles.mid : 1e9) - ((y.r && y.r.miles) ? y.r.miles.mid : 1e9) || x.a.code.localeCompare(y.a.code));
    const td = (lbl, v, cls) => '<td data-label="' + esc(lbl) + '"' + (cls ? ' class="' + cls + '"' : '') + '><div>' + v + '</div></td>';
    return rows.map(({a, r}) => '<tr>' +
      td('Airport', '<span>' + esc(a.code) + '</span><small>' + esc(a.city) + '</small>') +
      td('To', r ? esc(r.place) + (r.flag ? ' <span class="tag min">Approximate</span>' : '') : 'Not in our guide') +
      td('Miles', r && r.miles ? esc(r.miles.txt.replace(/ miles?$/, '')) : 'n/a', 'num') +
      td('By car', r && r.drive.length ? esc(r.drive[0]) : 'Not in our guide') +
      td('Train or bus', r && r.transit.length ? esc(r.transit[0]) : 'Not in our guide') + '</tr>').join('');
  }
