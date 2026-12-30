// Build-time: turn each airport's evCharging object into display rows, keeping every text verbatim
// (em dashes become commas). Notes, recommendations and anything about off-airport lots are left out;
// Triply's own lots come from airports.json amenities instead.
const clean = s => String(s == null ? '' : s).replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1-$2').replace(/\s*[\u2013\u2014]\s*/g, ', ').replace(/\s+/g, ' ').trim();
const NAMES = {terminal5:'Terminal 5', fhvHoldLot:'For-hire vehicle hold lot', nearbyMegaHub:'Nearby charging hub', onAirport:'On-airport', ctaGarages:'Central terminal area garages', valetGarages:'Valet garages', economyParking:'Economy Parking', valet:'Valet', otherLocations:'Other locations', p4Garage:'P4 Garage', bpPulseHub:'bp pulse hub', dcFastCharging:'DC fast charging', parkValetService:'Park valet service', surfaceLot:'Surface lot', skychargerHub:'Skycharger hub', valuPark:'ValuPark', mcNamaraGarage:'McNamara Garage', hourlyDailyLot5:'Hourly/Daily Lot 5', dailyHourlyGarage:'Daily/Hourly Garage', levels2to6:'Levels 2 to 6', level5Extra:'Level 5 (extra)', shortTermGarage:'Short-Term Garage', longTermGarage:'Long-Term Garage', shortTermGarageX:''};
function pretty(k){
  if (NAMES[k]) return NAMES[k];
  let s = k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z]{2,})([0-9])/g, '$1 $2');
  s = s.split(' ').map(w => w.length <= 2 && /^[a-z]/.test(w) && w !== 'of' ? w.toUpperCase() : w).join(' ');
  return s.charAt(0).toUpperCase() + s.slice(1).replace(/\b(Garage|Lot|Deck|Plaza|Parking|Ramp)\b/g, m => m);
}
const SKIP = /^(note|notes|source|recommendation|overview|available|availability|howToUse|findStations|chargingTypes|totalAltFuelSpaces|context|partners|hardware|targetUsers|amenities|expectedUse|networkMilestone|additionalFeatures|offSite.*|triplyLots)$/;
const DETAIL = ['status', 'power', 'provider', 'operator', 'chargingTime', 'access', 'additionalStalls'];
const isVerify = v => typeof v === 'string' && /^\s*verify\b/i.test(v);
const unconfirmed = v => typeof v === 'string' && /\bverify\b/i.test(v);

// "plainly says free": a free/complimentary/no-extra-fee phrase, and nothing that says it costs money
const FREE = /^(free|complimentary)\b|\bfree (with|to charge|electricity|for parked)|\bno (additional|extra|separate) (cost|fee|charging fee)|included with (paid )?parking/i;
const NOTFREE = /not free|\bpaid\b(?! parking)|kwh|varies|may apply|\$\s?\d+(\.\d+)?\s*\/\s*charge|per session|for a full charge/i;
const isFree = c => !!c && FREE.test(c) && !NOTFREE.test(c);

function countOf(o){
  const out = [];
  const one = (k, v, unit) => { if (v == null || isVerify(v)) return; out.push(typeof v === 'number' ? v + ' ' + unit + (v === 1 ? '' : 's') : clean(v)); };
  one('chargers', o.chargers, 'charger'); one('ports', o.ports, 'port'); one('spaces', o.spaces, 'EV space');
  one('stalls', o.stalls, 'stall'); one('totalStalls', o.totalStalls, 'stall');
  return out.join(', ');
}
function facility(name, o){
  const f = {name, count:countOf(o), location:'', type:'', cost:'', details:[]};
  if (typeof o.location === 'string') f.location = clean(o.location);
  if (typeof o.type === 'string' && !isVerify(o.type)) f.type = clean(o.type);
  if (typeof o.cost === 'string') f.cost = clean(o.cost);
  Object.keys(o).forEach(k => {
    const v = o[k];
    if (/Stalls$/.test(k) && k !== 'totalStalls' && typeof v === 'string') f.details.push(pretty(k.replace(/Stalls$/, '')) + ': ' + clean(v));
    else if ((k === 'levels2to6' || k === 'level5Extra') && typeof v === 'string') f.details.push(pretty(k) + ': ' + clean(v));
    else if (DETAIL.includes(k) && typeof v === 'string') f.details.push(pretty(k) + ': ' + clean(v));
  });
  if (/under development|planned|breaking ground/i.test(o.status || '')) f.planned = true;
  return f;
}
function normalize(ev){
  const out = {facilities:[], totals:[], rates:[], topCost:'', none:false};
  if (!ev){ out.none = true; return out; }
  const hasObjects = Object.keys(ev).some(k => !SKIP.test(k) && ev[k] && typeof ev[k] === 'object' && !Array.isArray(ev[k]));
  if (typeof ev.cost === 'string') out.topCost = clean(ev.cost);
  // airports whose data is one flat list of locations (ATL, IAH)
  if (Array.isArray(ev.locations)){
    const f = {name:'Charging locations', count:typeof ev.totalStations === 'number' ? ev.totalStations + ' charging stations' : '', location:ev.locations.map(clean).join('; '), type:clean(ev.types || ev.provider || ''), cost:out.topCost, details:[]};
    if (ev.provider && ev.types) f.details.push('Provider: ' + clean(ev.provider));
    out.facilities.push(f);
  }
  Object.keys(ev).forEach(k => {
    const v = ev[k];
    if (SKIP.test(k) || ['cost', 'locations', 'types', 'provider', 'totalStations'].includes(k)) return;
    if (k === 'totalPorts' || k === 'totalEstimatedPorts'){ if (!isVerify(v)) out.totals.push(clean(v)); return; }
    if (k === 'rates' && v && typeof v === 'object'){ Object.keys(v).forEach(r => out.rates.push(pretty(r) + ': ' + clean(v[r]))); return; }
    if (k === 'garageStations' && v && typeof v === 'object'){
      Object.keys(v).forEach(g => { const x = v[g]; if (typeof x === 'string') out.facilities.push({name:pretty(g), count:'', location:'', type:'', cost:'', details:[], text:clean(x)}); else out.facilities.push(facility(pretty(g), x)); });
      return;
    }
    if (Array.isArray(v)){ if (k === 'otherLocations') out.facilities.push({name:'Other locations', count:'', location:v.map(clean).join('; '), type:'', cost:'', details:[]}); return; }
    if (v && typeof v === 'object'){ out.facilities.push(facility(pretty(k), v)); return; }
    if (typeof v === 'string'){
      if (isVerify(v)) return;
      if (k === 'locations' && hasObjects) return;
      if (k === 'dcFastCharging'){ out.totals.push('DC fast charging: ' + clean(v)); return; }
      out.facilities.push({name:pretty(k), count:'', location:'', type:'', cost:'', details:[], text:clean(v), unconfirmed:unconfirmed(v), planned:/breaking ground|under development|\bplanned\b/i.test(v)});
    }
  });
  // free flag: the facility's own cost text, or the airport-wide cost text when the facility has none
  out.facilities.forEach(f => {
    const c = f.cost || (f.planned ? '' : out.topCost);
    f.free = !f.planned && !f.unconfirmed && (isFree(c) || (!c && !!f.text && /^free\b/i.test(f.text)));
    if (!f.cost && out.topCost && !f.planned && f.name !== 'Charging locations') f.costFromTop = true;
  });
  if (!out.facilities.length && !out.totals.length) out.none = true;
  return out;
}
module.exports = {normalize, clean, isFree};
