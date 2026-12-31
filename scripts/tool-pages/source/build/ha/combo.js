  // airport combobox (same as the parking cost calculator)
  const input = $('ap-input'), list = $('ap-list');
  let matches = [], active = -1;
  const apLabel = a => a.code + ', ' + a.city + ' (' + a.name + ')';
  function openList(q){
    q = (q || '').trim().toLowerCase();
    matches = DATA.filter(a => !q || a.search.includes(q));
    matches.sort((x, y) => (y.code.toLowerCase() === q) - (x.code.toLowerCase() === q) || x.code.localeCompare(y.code));
    list.textContent = ''; active = matches.length ? 0 : -1;
    if (!matches.length){ const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No airport matches. Try a code like ORD or a city like Chicago.'; list.appendChild(li); }
    matches.forEach(a => {
      const li = document.createElement('li'); li.id = 'ap-opt-' + a.code; li.setAttribute('role', 'option');
      const c = document.createElement('span'); c.className = 'c'; c.textContent = a.code;
      const n = document.createElement('span'); n.className = 'n'; n.textContent = a.city + ', ' + a.name;
      li.append(c, n);
      li.addEventListener('mousedown', e => { e.preventDefault(); choose(a); });
      list.appendChild(li);
    });
    list.hidden = false; input.setAttribute('aria-expanded', 'true'); mark();
  }
  function mark(){
    [...list.querySelectorAll('[role=option]')].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    const el = matches[active] && document.getElementById('ap-opt-' + matches[active].code);
    if (el){ input.setAttribute('aria-activedescendant', el.id); el.scrollIntoView({block:'nearest'}); } else input.removeAttribute('aria-activedescendant');
  }
  function closeList(){ list.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
  function choose(a){ state.code = a.code; save(); input.value = apLabel(a); closeList(); onChoose(); }
  input.addEventListener('focus', () => { input.select(); openList(''); });
  input.addEventListener('input', () => openList(input.value));
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown'){ e.preventDefault(); if (list.hidden) openList(''); else if (matches.length){ active = (active + 1) % matches.length; mark(); } }
    else if (e.key === 'ArrowUp'){ e.preventDefault(); if (matches.length){ active = (active - 1 + matches.length) % matches.length; mark(); } }
    else if (e.key === 'Enter'){ if (!list.hidden && matches[active]){ e.preventDefault(); choose(matches[active]); } }
    else if (e.key === 'Escape'){ closeList(); input.value = apLabel(current()); }
  });
  input.addEventListener('blur', () => { closeList(); input.value = apLabel(current()); });
