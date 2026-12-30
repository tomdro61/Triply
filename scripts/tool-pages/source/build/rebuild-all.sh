#!/usr/bin/env bash
# Rebuilds every tool page from data/*.json, then runs the quality gate.
# Run from the tool-pages folder:  bash build/rebuild-all.sh
# Stops at the first failing step. Needs node, python and Google Chrome (headless, for the prerender steps).
set -euo pipefail
cd "$(dirname "$0")/.."

PY=${PYTHON:-python}
step=0
run() {
  step=$((step + 1))
  echo "== step $step: $1"
  shift
  "$@" || { echo "!! step $step failed: $*" >&2; exit 1; }
}
optional() {  # run only if every listed file exists; the command follows "--"
  local label=$1; shift
  local files=()
  while [ "$1" != "--" ]; do files+=("$1"); shift; done; shift
  for f in "${files[@]}"; do
    if [ ! -f "$f" ]; then echo "-- skip: $label ($f not found)"; return 0; fi
  done
  run "$label" "$@"
}

for f in data/airports.json data/airport-extras.json data/airport-extras-2.json data/psf.json; do
  node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" "$f" || { echo "!! $f is not valid JSON" >&2; exit 1; }
done

# 1. The 8 parking tools (calculator, long-term, 24-hour shuttle, trip cost, train/bus, compare, rideshare, when to leave).
#    Must run first: build-tip-ev.js and cw-build.js copy their CSS from airport-parking-cost-calculator.html.
run "parking tools: embed airports.json + prerender intro/FAQ" node build/tools-refresh.js
# 2. Lot finder (template + airports.json, prerendered in Chrome).
run "lot finder" "$PY" build/finder_build.py
# 3. Tipping calculator and EV charging (airport-extras.json + airports.json).
run "tipping + EV charging" node build/build-tip-ev.js
# 4. Hotel night before your flight (psf.json + airports.json).
run "hotel night before flight" node build/psf_build.js
# 5. Construction 2026 and delays by season (airport-extras-2.json + airports.json).
run "construction + delays by season" node build/cw-build.js
# 6. Which terminal and busiest days (airport-extras.json + airports.json, prerendered in Chrome).
run "terminal + busiest days" "$PY" build/terminal-busiest/bp.py
# 7. Parking checklist (airport list from airports.json).
run "parking checklist" node build/checklist_build.js
# 8. Pages whose builders may not be finished yet: run only when the script and its template exist.
optional "cell phone lot / pickup" build/pickup-build.js build/pickup.tpl.html data/pickup.json -- node build/pickup-build.js
run "how far + amenities" node build/ha/build.js

# Quality gate: JSON-LD parses, scripts compile, banned phrases, em dashes, local links.
run "official sources list on every page" node build/add-sources.js
run "quality gate (build/check.js)" node build/check.js
echo "== all steps clean"
