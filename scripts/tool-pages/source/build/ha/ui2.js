  // ---- page 2 UI ----
  const DATA = prep(JSON.parse(document.getElementById('airport-data').textContent));
  const KEY = 'triply-airport-amenities';
  const TABS = ['wifi','lounges','luggage','pets'];
  const FIELD = {wifi:'wifi', lounges:'lounges', luggage:'luggageStorage', pets:'petFacilities'};
  const NAME = {wifi:'wifi', lounges:'lounge', luggage:'luggage storage', pets:'pet relief area'};
  const $ = id => document.getElementById(id);

  const state = {code:'EWR', tab:'wifi'};
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && DATA.some(a => a.code === s.code)) state.code = s.code;
    if (s && TABS.includes(s.tab)) state.tab = s.tab;
  } catch (e) {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} };
  const current = () => DATA.find(a => a.code === state.code) || DATA[0];

  function render(){
    const a = current(), f = facts(a);
    $('headline').textContent = a.name + ' (' + a.code + ')';
    const tiles = [['Free wifi', f.wifi], ['Bag storage at the airport', f.bags], ['Pet relief areas', f.pets], ['Lounges listed', f.lounges]];
    $('facts').innerHTML = tiles.map(t => '<div class="fact"><dt>' + esc(t[0]) + '</dt><dd class="fv ' + t[1].k + '">' + esc(t[1].v) + '</dd></div>').join('');
    $('checked').textContent = 'From our airport guide, checked ' + fmtDate(a.checked) + '.';
    renderTab();
    const cta = $('cta');
    const has = a.nLots > 0;
    cta.hidden = !has; cta.href = a.url; cta.textContent = 'See today\'s prices at ' + a.code + ' on Triply';
    $('park-line').textContent = has ? 'Driving to ' + a.code + '? Triply sells parking at off-airport lots near the airport.' : 'Triply has no parking lot at ' + a.code + ' in our data yet.';
  }
  function renderTab(){
    const a = current(), t = state.tab;
    TABS.forEach(k => { const b = $('tab-' + k); const on = k === t; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; });
    $('panel').setAttribute('aria-labelledby', 'tab-' + t);
    let html = block(a[FIELD[t]], t, 0);
    if (html && t === 'luggage' && a.luggageStorage && Array.isArray(a.luggageStorage.offSiteAlternatives) && a.luggageStorage.offSiteAlternatives.length)
      html += '<p class="fine">Bag storage services are shown as our guide names them. Triply has no tie to them.</p>';
    $('panel').innerHTML = html || '<p class="none">Our airport guide has no confirmed ' + esc(NAME[t]) + ' details for ' + esc(a.code) + ' yet. Check the airport\'s own website.</p>';
  }

  document.querySelectorAll('[role=tab]').forEach(b => {
    b.addEventListener('click', () => { state.tab = b.dataset.tab; save(); renderTab(); });
    b.addEventListener('keydown', e => {
      const i = TABS.indexOf(state.tab);
      let n = null;
      if (e.key === 'ArrowRight') n = (i + 1) % TABS.length; else if (e.key === 'ArrowLeft') n = (i - 1 + TABS.length) % TABS.length;
      else if (e.key === 'Home') n = 0; else if (e.key === 'End') n = TABS.length - 1;
      if (n === null) return;
      e.preventDefault(); state.tab = TABS[n]; save(); renderTab(); $('tab-' + TABS[n]).focus();
    });
  });

{{COMBO}}
  function onChoose(){ render(); }

  function fillStats(){
    const S = stats2(DATA);
    document.querySelectorAll('[data-stat]').forEach(el => { if (S[el.dataset.stat] != null) el.textContent = S[el.dataset.stat]; });
    $('facts-body').innerHTML = factsTable(DATA);
    const ld = {'@context':'https://schema.org','@type':'FAQPage', mainEntity:[...document.querySelectorAll('#faq details')].map(d => ({'@type':'Question', name:d.querySelector('summary').textContent.trim(), acceptedAnswer:{'@type':'Answer', text:d.querySelector('p').textContent.trim()}}))};
    $('faq-ld').textContent = JSON.stringify(ld);
  }

  input.value = apLabel(current());
  render();
  fillStats();
