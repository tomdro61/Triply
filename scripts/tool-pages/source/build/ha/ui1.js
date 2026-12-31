  // ---- page 1 UI ----
  const DATA = prep(JSON.parse(document.getElementById('airport-data').textContent));
  const KEY = 'triply-how-far-airport';
  const $ = id => document.getElementById(id);

  const state = {code:'EWR', place:'toMidtownManhattan', days:5, incl:false};
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && DATA.some(a => a.code === s.code)) state.code = s.code;
    if (s && typeof s.place === 'string') state.place = s.place;
    if (s && s.days >= 1 && s.days <= 30) state.days = Math.round(s.days);
    if (s && s.incl === true) state.incl = true;
  } catch (e) {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} };
  const current = () => DATA.find(a => a.code === state.code) || DATA[0];
  const approxTag = '<span class="tag min">Approximate</span>';
  const cellList = arr => arr.length ? arr.map(esc).join('<br>') : '<span class="none">Not in our guide</span>';
  const cell = (lbl, arr) => '<td data-label="' + lbl + '"' + (arr.length ? '' : ' class="nil"') + '><div>' + cellList(arr) + '</div></td>';

  // every keyDistances entry; an airport without them gets one row from the guide's distance-from-city note
  const rowsOf = a => { const r = places(a); if (r.length) return r; const c = cityRow(a); return c ? [c] : []; };
  function renderAirport(){
    const a = current(), rows = rowsOf(a), city = cityRow(a);
    // headline: the city center trip in one line
    const h = $('headline');
    if (city && (city.miles || city.drive.length)){
      h.innerHTML = esc(a.code) + ' to ' + esc(city.place) + ': ' +
        (city.miles ? '<span class="fig">' + esc(city.miles.txt) + '</span>' : '') +
        (city.miles && city.drive.length ? ', ' : '') + (city.drive.length ? '<span class="fig">' + esc(city.drive[0]) + '</span>' : '') +
        (city.transit.length ? '. Train or bus: ' + esc(city.transit[0]) : '') + '.' + (city.flag ? ' ' + approxTag : '');
    } else h.textContent = 'Our guide has no distance to downtown for ' + a.code + '. The places it does list are below.';
    const sum = tidy(a.distanceFromCity);
    $('summary').textContent = sum && sum.t ? 'From our airport guide: ' + sum.t : '';
    $('checked').textContent = 'From our airport guide, checked ' + fmtDate(a.checked) + '. Times and fares are typical ranges, not live.';

    $('rows-h').textContent = 'Every place in our guide from ' + a.code;
    $('rows').innerHTML = rows.length ? rows.map(r => '<tr>' +
      '<td data-label="Place" class="ph"><div><span class="pl">' + esc(r.place) + (r.flag ? ' ' + approxTag : '') + '</span>' + (r.notes.length ? '<small>' + esc(r.notes.join('; ')) + '</small>' : '') + '</div></td>' +
      '<td data-label="Miles" class="num' + (r.miles ? '' : ' nil') + '"><div>' + (r.miles ? esc(r.miles.txt.replace(/ miles?$/, '')) : '<span class="none">n/a</span>') + '</div></td>' +
      cell('By car', r.drive) + cell('Train or bus', r.transit) + cell('Taxi or rideshare', r.fares) + '</tr>').join('')
      : '<tr><td colspan="5">Our guide lists no places for ' + esc(a.code) + ' yet.</td></tr>';
    const flagged = rows.filter(r => r.flag).length;
    $('rows-note').textContent = rows.length + (rows.length === 1 ? ' place' : ' places') + ' from our airport guide, checked ' + fmtDate(a.checked) + '.' + (flagged ? ' ' + flagged + ' marked "Approximate" were not yet confirmed in the guide.' : '');

    const withMiles = rows.filter(r => r.miles).sort((x, y) => x.miles.mid - y.miles.mid);
    const max = Math.max.apply(null, withMiles.map(r => r.miles.mid).concat([1]));
    $('bars-h').textContent = 'Miles from ' + a.code + ', nearest first';
    $('bars').innerHTML = withMiles.length ? withMiles.map(r => '<li class="bar' + (city && r.key === city.key ? ' best' : '') + '"><div class="bar-top"><span class="bar-name">' + esc(r.place) + '</span><span class="bar-total">' + esc(r.miles.txt) + '</span></div>' +
      '<div class="track"><div class="fill" style="width:' + Math.max(2, r.miles.mid / max * 100).toFixed(1) + '%"></div></div></li>').join('')
      : '<li class="meta">Our guide gives no mileage for places from ' + esc(a.code) + '.</li>';

    // place picker: every row with a drive time
    const sel = $('place'); sel.textContent = '';
    const drivable = rows.filter(r => r.drive.length);
    drivable.forEach(r => { const o = document.createElement('option'); o.value = r.key; o.textContent = r.place; sel.appendChild(o); });
    if (!drivable.some(r => r.key === state.place)) state.place = drivable.length ? (city && drivable.some(r => r.key === city.key) ? city.key : drivable[0].key) : '';
    sel.value = state.place; sel.disabled = !drivable.length;
    renderDrive();
  }

  function renderDrive(){
    const a = current(), days = state.days;
    $('days').value = days; $('incl').checked = state.incl;
    $('days-out').textContent = dayWord(days);
    document.querySelectorAll('.chip').forEach(c => c.setAttribute('aria-pressed', String(+c.dataset.days === days)));
    const r = rowsOf(a).find(x => x.key === state.place);
    $('dp-drive').innerHTML = r ? 'Drive from ' + esc(r.place) + ' to ' + esc(a.code) + ': <span class="fig">' + esc(r.drive.join(', ')) + '</span>' + (r.flag ? ' ' + approxTag : '') + '.'
      : 'Our guide has no drive times from places near ' + esc(a.code) + '.';
    const o = lotPick(a, days, state.incl), b = o.best;
    const warn = $('dp-warn'), cta = $('cta');
    warn.hidden = true; warn.textContent = '';
    if (b){
      $('dp-lot').innerHTML = 'Then park at ' + esc(b.name) + ' (Triply)' + (b.min ? ' <span class="tag min">' + b.min + '-day minimum</span>' : '') + ' for about <span class="fig">' + money(b.total) + '</span> for ' + dayWord(days) + '.';
      $('dp-meta').textContent = [rate(b.rate) + ' a day', b.dist, b.warn ? '' : b.shuttle].filter(Boolean).map(x => x.replace(/[.\s]+$/, '')).join('. ') + '. Allow time for the ride from the lot to the terminal.';
      if (b.warn){ warn.hidden = false; warn.textContent = 'No free airport transport: ' + b.warn; }
      else if (o.cheaperSkipped){ warn.hidden = false; warn.textContent = 'A lot without free airport transport costs about ' + money(o.cheaperSkipped.total) + ' (' + o.cheaperSkipped.name + '); tick the box to include it.'; }
    } else {
      const why = !(a.lots && a.lots.length) ? 'Triply has no lot at ' + a.code + ' in our data.' :
        o.open.length ? 'Every Triply lot at ' + a.code + ' open for this trip lacks free airport transport; tick the box to see them.' :
        'Triply lots at ' + a.code + ' need a longer stay (shortest minimum ' + Math.min.apply(null, o.blocked.map(x => x.min)) + ' days).';
      $('dp-lot').textContent = why; $('dp-meta').textContent = '';
    }
    $('dp-checked').textContent = 'Drive time from our airport guide, checked ' + fmtDate(a.checked) + '. Prices checked ' + fmtDate(a.pchecked) + '; Triply prices are before taxes, and live prices may differ.';
    cta.hidden = !(a.lots && a.lots.length);
    cta.href = a.url; cta.textContent = 'See today\'s prices at ' + a.code + ' on Triply';
  }

  $('place').addEventListener('change', e => { state.place = e.target.value; save(); renderDrive(); });
  $('days').addEventListener('input', e => { state.days = +e.target.value; save(); renderDrive(); });
  document.querySelectorAll('.chip').forEach(c => c.addEventListener('click', () => { state.days = +c.dataset.days; save(); renderDrive(); }));
  $('incl').addEventListener('change', e => { state.incl = e.target.checked; save(); renderDrive(); });

{{COMBO}}
  function onChoose(){ renderAirport(); }

  // static figures, recomputed on load
  function fillStats(){
    const S = stats1(DATA);
    document.querySelectorAll('[data-stat]').forEach(el => { if (S[el.dataset.stat] != null) el.textContent = S[el.dataset.stat]; });
    $('city-body').innerHTML = cityTable(DATA);
    const ld = {'@context':'https://schema.org','@type':'FAQPage', mainEntity:[...document.querySelectorAll('#faq details')].map(d => ({'@type':'Question', name:d.querySelector('summary').textContent.trim(), acceptedAnswer:{'@type':'Answer', text:d.querySelector('p').textContent.trim()}}))};
    $('faq-ld').textContent = JSON.stringify(ld);
  }

  input.value = apLabel(current());
  renderAirport();
  fillStats();
