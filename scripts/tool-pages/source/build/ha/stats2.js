  // ---- page 2 figures (run in the page and at build time) ----
  const apName = a => a.city + ' (' + a.code + ')';
  function datePhrase(DATA, key){
    const counts = {};
    DATA.forEach(a => { counts[a[key]] = (counts[a[key]] || 0) + 1; });
    const main = Object.keys(counts).sort((x, y) => counts[y] - counts[x])[0];
    const others = DATA.filter(a => a[key] !== main).map(a => apName(a) + ' on ' + longDate(a[key]));
    return longDate(main) + (others.length ? ', except ' + listJoin(others) : '');
  }
  const facts = a => ({wifi:wifiFact(a), bags:luggageFact(a), pets:petFact(a), lounges:loungeFact(a)});
  function stats2(DATA){
    const F = DATA.map(a => ({a, f:facts(a)}));
    const codes = arr => listJoin(arr.map(x => x.a.code).sort());
    const wifiYes = F.filter(x => x.f.wifi.k === 'yes'), wifiOther = F.filter(x => x.f.wifi.k !== 'yes');
    const bagNo = F.filter(x => x.f.bags.k === 'no'), bagYes = F.filter(x => x.f.bags.k === 'yes'), bagLim = F.filter(x => x.f.bags.v === 'Limited');
    const bagUnknown = F.filter(x => x.f.bags.k === 'none');
    const petYes = F.filter(x => x.f.pets.k === 'yes');
    const petTop = petYes.filter(x => x.f.pets.n).sort((x, y) => y.f.pets.n - x.f.pets.n).slice(0, 2);
    const lYes = F.filter(x => x.f.lounges.n > 0);
    const open = DATA.filter(openLounge);
    const lTop = lYes.slice().sort((x, y) => y.f.lounges.n - x.f.lounges.n).slice(0, 2);
    return {
      nAirports: String(DATA.length), nWifi: String(wifiYes.length), wifiNote: wifiOther.length ? 'For ' + codes(wifiOther) + ' the guide has no wifi note, one we had not confirmed, or one that does not plainly say free.' : 'The terms differ by airport.',
      nBagNo: String(bagNo.length), bagYes: listJoin(bagYes.map(x => x.a.code + (x.f.bags.v.length > 3 ? ' (' + x.f.bags.v.slice(5) + ')' : ''))), nBagYes: String(bagYes.length),
      bagNote: bagLim.length ? ' and only limited options at ' + codes(bagLim) + '.' : '.', nBagUnknown: String(bagUnknown.length),
      nPets: String(petYes.length), petTop: listJoin(petTop.map(x => x.a.code + ' (' + x.f.pets.n + ')')),
      nLounges: String(lYes.length), nOpen: String(open.length), loungeTop: listJoin(lTop.map(x => x.a.code + ' (' + x.f.lounges.n + ')')),
      gDates: datePhrase(DATA, 'checked')
    };
  }
  function factsTable(DATA){
    const td = (lbl, v, k) => '<td data-label="' + esc(lbl) + '"><div><span class="fv ' + k + '">' + esc(v) + '</span></div></td>';
    return DATA.slice().sort((x, y) => x.code.localeCompare(y.code)).map(a => {
      const f = facts(a);
      return '<tr><td data-label="Airport"><div><span>' + esc(a.code) + '</span><small>' + esc(a.city) + '</small></div></td>' +
        td('Free wifi', f.wifi.v, f.wifi.k) + td('Bag storage at the airport', f.bags.v, f.bags.k) + td('Pet relief areas', f.pets.v, f.pets.k) + td('Lounges listed', f.lounges.v, f.lounges.k) + '</tr>';
    }).join('');
  }
