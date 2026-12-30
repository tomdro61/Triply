// Builds airport-parking-checklist.html from build/checklist.tpl.html + data/airports.json.
// AP = [code, name, Triply URL] for every airport with at least one Triply lot, Port Everglades (POE, a cruise port) left out, sorted by code.
// Usage (from tool-pages): node build/checklist_build.js
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
const airports = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'airports.json'), 'utf8'));
const AP = airports.filter(a => a.code !== 'POE' && (a.lots || []).length > 0)
  .map(a => [a.code, a.name, a.url]).sort((x, y) => x[0].localeCompare(y[0]));
if (!AP.length) throw new Error('no airports with lots in data/airports.json');
const tpl = fs.readFileSync(path.join(__dirname, 'checklist.tpl.html'), 'utf8');
if (tpl.split('{{AP}}').length !== 2) throw new Error('checklist.tpl.html must contain {{AP}} exactly once');
const html = tpl.replace('{{AP}}', () => JSON.stringify(AP).replace(/<\//g, '<\\/'));
if (html.includes('{{')) throw new Error('unfilled placeholder in checklist page');
fs.writeFileSync(path.join(ROOT, 'airport-parking-checklist.html'), html);
console.log('  wrote airport-parking-checklist.html with ' + AP.length + ' airports');
