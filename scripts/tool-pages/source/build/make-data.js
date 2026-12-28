// Rebuild every data/*.json bundle the tool pages read, from the master airport files
// (scripts/blog-engine/data/airports/<CODE>.json in this repo; AIRPORTS_DIR points it at another copy).
// Run before rebuild-all.sh. Each entry also carries `sources` (sourcesChecked from the master:
// topic -> {url, checkedOn}) so pages can cite the official page behind each fact.
// Usage: node build/make-data.js [--check]   (--check: compare with the files on disk, write nothing)
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const SRC = process.env.AIRPORTS_DIR || path.join(ROOT, '..', '..', 'blog-engine', 'data', 'airports');
const DATA = path.join(ROOT, 'data');
const CHECK = process.argv.includes('--check');
const CANADA = ['YUL', 'YYC', 'YYZ'];

const all = fs.readdirSync(SRC).filter(f => f.endsWith('.json')).sort()
  .map(f => JSON.parse(fs.readFileSync(path.join(SRC, f), 'utf8')))
  .filter(a => !CANADA.includes(a.code));
// Without the sources and the newer facts, a run would roll the committed bundles back.
const unsourced = all.filter(a => !a.sourcesChecked).map(a => a.code);
if (unsourced.length > 1) throw new Error('these airport files are older than data/*.json (no sourcesChecked): ' + unsourced.join(', ') + '. Set AIRPORTS_DIR to the newer copy.');
const noPoe = all.filter(a => a.code !== 'POE');
const src = a => a.sourcesChecked || null;

// On-airport lots whose daily rate is not a plain numeric `dailyMax`. Each one is named here: either how to read
// its rate, or why it is left out. A priced lot in neither list stops the build, so a cheap economy lot can't
// silently drop out and inflate a saving (EWR's P6 did).
const usd = s => { const m = /^\$(\d+(?:\.\d+)?)/.exec(String(s)); if (!m) throw new Error('no dollar rate in: ' + s); return Number(m[1]); };
const covered = (unc, cov) => (v, name) => [{ name: name + ', uncovered', dailyMax: unc(v) }, { name: name + ', covered', dailyMax: cov(v) }];
const longTerm = (v, name) => [{ name: name + ' (long-term levels)', dailyMax: v.longTermDailyMax }];
const READ_RATE = {
  'ATL.atlSelectLots': covered(v => usd(v.uncoveredRate), v => usd(v.coveredRate)),
  'DCA.economyParking': (v, name) => { const m = /\$(\d+) daily maximum/.exec(v.rate); if (!m) throw new Error('DCA economy: no daily maximum in ' + v.rate); return [{ name, dailyMax: Number(m[1]) }]; },
  'DFW.expressParking': covered(v => v.dailyMaxUncovered, v => v.dailyMaxCovered),
  'EWR.p6EconomyLot': v => [{ name: 'P6 Economy Lot', dailyMax: usd(v.rate), advance: usd(v.preBookRate) }],
  'FLL.hibiscusGarage': longTerm, 'FLL.palmGarage': longTerm, 'FLL.cypressGarage': longTerm,
  'IAH.ecopark': covered(v => usd(v.uncoveredRate), v => usd(v.coveredRate)),
  // The rate table prices it but the airport's contact page lists it as closed, so the name says to check.
  'BUF.economyLot': v => [{ name: 'Economy Parking Lot (may be closed: check with the airport)', dailyMax: v.dailyMax }],
  'STL.lotC': covered(v => v.dailyMax.uncovered, v => v.dailyMax.covered),
  // The 2027 rate is posted by the Port and named as such, so the figure is right on either side of 1 January.
  'SEA.generalParking': (v, name) => [{ name: name.replace(/ \(.*/, '') + ' (rate from 1 January 2027)', dailyMax: v.rates2027.dailyMax }],
};
const LEFT_OUT = {
  'MKE.railStationParking': 'Amtrak passengers only', 'MKE.motorcycle': 'motorcycles only',
  'ATL.hourlyDecks': 'costs more from day 2 ($50, then $75), so days times one rate is wrong', 'ATL.internationalHourlyDeck': 'costs more from day 2 ($70, then $100)',
  'JFK.federalCircle': 'pre-book only',
  'PHL.garageC': 'closed for upgrades', 'BDL.lot5B': 'sold by the week only', 'FLL.overflowParking': 'opens only when the garages are full',
  'IAH.ecopark2': 'reservation only', 'LAS.reservedParking': 'reservation only', 'LGA.economyLot3': 'prepaid only', 'SEA.reservedParking': 'reservation only',
  'ORD.economyLotE': 'no rate posted by the airport', 'POE.oversizedVehicles': 'oversized vehicles only',
};
const RATE_KEY = /rate|dailymax|price/i;
const priced = v => Object.entries(v).some(([k, x]) => RATE_KEY.test(k) && /\$\s?\d|^\d/.test(typeof x === 'object' ? JSON.stringify(x) : String(x)));
const used = new Set();
function onAirport(a) {
  const on = [];
  for (const [k, v] of Object.entries(a.onAirportParking || {})) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const id = a.code + '.' + k, name = v.name || k;
    if (LEFT_OUT[id]) { used.add(id); continue; }
    if (READ_RATE[id]) {
      used.add(id);
      for (const row of READ_RATE[id](v, name)) {
        if (!(row.dailyMax > 0)) throw new Error(id + ': no daily rate read');
        on.push({ name: row.name, dailyMax: row.dailyMax, advance: row.advance || null });
      }
      continue;
    }
    if (typeof v.dailyMax === 'number') {
      if (/closed/i.test(v.status || '') && !/verify/i.test(v.status)) throw new Error(id + ' says it is closed: add it to LEFT_OUT');
      on.push({ name, dailyMax: v.dailyMax, advance: v.advanceReservationRate || null });
      continue;
    }
    if (/valet|cellphone|evcharging|program|rewards/i.test(k)) continue;
    if (priced(v)) throw new Error(id + ' has a price but no numeric dailyMax: add it to READ_RATE or LEFT_OUT');
  }
  return on;
}

// Lot page links live only in the existing bundle (and data/urls.json once written); keep them.
const urlFile = path.join(DATA, 'urls.json');
const URL = fs.existsSync(urlFile) ? JSON.parse(fs.readFileSync(urlFile, 'utf8')) : {};
if (!Object.keys(URL).length) for (const a of JSON.parse(fs.readFileSync(path.join(DATA, 'airports.json'), 'utf8'))) URL[a.code] = a.url;

const bundles = {
  'airports.json': all.map(a => {
    const on = onAirport(a);
    const lots = (a.parkingLots || []).filter(l => l.sellable === true && typeof l.dailyRate === 'number').map(l => ({
      name: l.name, slug: l.slug, dailyRate: l.dailyRate, distance: l.distanceFromAirport || null, shuttle: (l.shuttleInfo || ''),
      minStay: l.minimumBookingDays || null, parkingType: l.parkingType || null, amenities: l.amenities || [], shuttleSuspended: !!l.shuttleSuspended,
    }));
    return { code: a.code, name: a.fullName, checked: a.lastVerified, onAirport: on, lots,
      distanceFromCity: typeof a.distanceFromCity === 'string' ? a.distanceFromCity.slice(0, 200) : null, url: URL[a.code] || null, sources: src(a) };
  }),
  'airport-extras.json': noPoe.map(a => ({ code: a.code, name: a.fullName, checked: a.lastVerified, terminals: a.terminals, peakTravelTimes: a.peakTravelTimes,
    tippingGuide: a.tippingGuide, evCharging: a.evCharging, securityAndScreening: a.securityAndScreening,
    terminalAssignmentNote: a.terminalAssignmentNote || null, interTerminalTransfers: a.interTerminalTransfers || null, sources: src(a) })),
  'airport-extras-2.json': noPoe.map(a => ({ code: a.code, name: a.fullName, checked: a.lastVerified, construction2026: a.construction2026,
    weatherPatterns: a.weatherPatterns, lounges: a.lounges, wifi: a.wifi, luggageStorage: a.luggageStorage, petFacilities: a.petFacilities,
    keyDistances: a.keyDistances, distanceFromCity: a.distanceFromCity, roads: a.roads, sources: src(a) })),
  'psf.json': Object.fromEntries(noPoe.filter(a => a.parkSleepFly).map(a => [a.code, { priceRange: a.parkSleepFly.priceRange || null,
    arrival: (a.peakTravelTimes && a.peakTravelTimes.arrivalRecommendation && a.peakTravelTimes.arrivalRecommendation.domestic) || null }])),
  'pickup.json': noPoe.map(a => { const o = a.onAirportParking || {}, g = a.groundTransportation || {};
    return { code: a.code, name: a.fullName, checked: a.lastVerified, cellPhoneLot: o.cellPhoneLot || o.cellPhoneLots || null,
      freePickupDropoff: o.freePickupDropoff || null, curbside: g.curbside || null, rideshare: g.rideshare || null, sources: src(a) }; }),
};

// SEA's second terminal is approved by the FAA but not by the Port Commission; the file's timeline line reads as if
// building were certain. Its status note says it right, so the timeline is made to match.
for (const e of bundles['airport-extras-2.json']) if (e.code === 'SEA' && e.construction2026?.timeline?.secondTerminal)
  e.construction2026 = { ...e.construction2026, timeline: { ...e.construction2026.timeline, secondTerminal: 'FAA-approved; needs Port Commission approval before work starts' } };

const stale = [...Object.keys(READ_RATE), ...Object.keys(LEFT_OUT)].filter(id => !used.has(id));
if (stale.length) throw new Error('lots named in make-data.js but gone from the airport files: ' + stale.join(', '));

let diff = 0;
const strip = v => JSON.stringify(v, (k, x) => (k === 'sources' ? undefined : x));
for (const [f, v] of Object.entries(bundles)) {
  const p = path.join(DATA, f);
  const old = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const same = old && strip(JSON.parse(old)) === strip(v);
  if (!same) diff++;
  console.log(`${f}: ${Array.isArray(v) ? v.length : Object.keys(v).length} airports, ${same ? 'facts unchanged' : 'FACTS CHANGED'}`);
  if (!CHECK) fs.writeFileSync(p, JSON.stringify(v));
}
if (!CHECK) fs.writeFileSync(urlFile, JSON.stringify(URL, null, 1));
if (CHECK && diff) process.exitCode = 1;
console.log(CHECK ? `check only: ${diff} bundle(s) differ from disk` : 'written');
