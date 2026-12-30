// Builds how-far-is-the-airport.html and airport-amenities-guide.html with static figures baked in.
const fs = require('fs'), path = require('path');
const H = __dirname, OUT = path.join(__dirname, '..', '..') + '/';
const read = f => fs.readFileSync(path.join(H, f), 'utf8');
const load = require('./load.js'), data = require('./data.js');
const calc = fs.readFileSync(OUT + 'airport-parking-cost-calculator.html', 'utf8');
const baseCss = calc.match(/<style>[\s\S]*?<\/style>/)[0];
const css = baseCss.replace('</style>', read('extra.css') + '</style>');
const DROP = new Set(['source','website','booking','phone','customerServiceNumber','uso','competitiveAdvantage']);
const strip = v => Array.isArray(v) ? v.map(strip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !DROP.has(k)).map(([k, x]) => [k, strip(x)])) : v;
const blob = d => JSON.stringify(strip(d)).replace(/</g, '\\u003c');
const unhtml = s => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

function page(tpl, ui, statsFile, statsFn, tableKey, tableFn, getData, out){
  const L = load(statsFile);
  const D = L.prep(getData());
  const S = L[statsFn](D);
  let html = read(tpl).replace('{{CSS}}', css);
  html = html.replace(/\{\{S:(\w+)\}\}/g, (m, k) => { if (S[k] == null) throw new Error('missing stat ' + k); return L.esc(S[k]); });
  html = html.replace('{{' + tableKey + '}}', L[tableFn](D));
  // FAQ JSON-LD from the static FAQ text
  const qa = [...html.matchAll(/<details><summary>([\s\S]*?)<\/summary><p[^>]*>([\s\S]*?)<\/p><\/details>/g)].map(m => ({'@type':'Question', name:unhtml(m[1]), acceptedAnswer:{'@type':'Answer', text:unhtml(m[2])}}));
  html = html.replace('{{FAQLD}}', JSON.stringify({'@context':'https://schema.org','@type':'FAQPage', mainEntity:qa}, null, 1).replace(/</g, '\\u003c'));
  const js = [read('lib.js'), read(statsFile), read(ui).replace('{{COMBO}}', () => read('combo.js'))].join('\n');
  html = html.replace('{{DATA}}', () => blob(getData())).replace('{{JS}}', () => js);
  if (/\{\{/.test(html)) throw new Error('placeholder left in ' + out);
  fs.writeFileSync(OUT + out, html, {encoding:'utf8'});
  console.log('wrote', out, html.length, 'bytes; faq', qa.length);
  return S;
}
console.log(page('p1.html', 'ui1.js', 'stats1.js', 'stats1', 'CITYTABLE', 'cityTable', data.p1, 'how-far-is-the-airport.html'));
console.log(page('p2.html', 'ui2.js', 'stats2.js', 'stats2', 'FACTSTABLE', 'factsTable', data.p2, 'airport-amenities-guide.html'));
