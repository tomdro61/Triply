# Builds which-terminal-is-my-airline.html and busiest-days-to-fly.html, then prerenders computed text with headless Chrome.
import json, os, re, subprocess, tempfile, pathlib, sys
S = pathlib.Path(__file__).resolve().parent  # templates tf.html, bd.html and calc.css live next to this script
OUT = S.parent.parent
CHROME = os.environ.get("CHROME", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
ext = json.loads((OUT / "data" / "airport-extras.json").read_text(encoding="utf-8"))
air = {a["code"]: a for a in json.loads((OUT / "data" / "airports.json").read_text(encoding="utf-8"))}
css = (S / "calc.css").read_text(encoding="utf-8")

def base(e):
    a = air[e["code"]]
    return {"code": e["code"], "name": e["name"], "checked": e["checked"], "url": a["url"], "lots": len(a.get("lots") or [])}

def p1(e):
    d = base(e)
    d["terminals"] = [{k: t[k] for k in ("name", "status", "gates", "airlines", "parking") if t.get(k) is not None} for t in e.get("terminals") or []]
    it = e.get("interTerminalTransfers")
    if it: d["transfers"] = {k: it[k] for k in ("method", "frequency", "during2026Construction") if it.get(k)}
    return d

PEAK_KEEP = ["busiestHours", "busiestDays", "quietestDays", "quietDays", "quietestDay", "busiestHolidays", "bestTimeToFly", "seasonalPeak",
             "arrivalRecommendation", "skiSeasonNote", "congressionalPattern", "cruiseImpact", "internationalPattern", "conventionSurges", "fightNights", "majorEvents"]
SEC_KEEP = ["tsaPreCheck", "clear", "standardWaitTimes", "checkpointHours", "checkpoints", "arrivalRecommendation"]
def p2(e):
    d = base(e)
    p = e.get("peakTravelTimes") or {}
    s = e.get("securityAndScreening") or {}
    d["peak"] = {k: p[k] for k in PEAK_KEEP if k in p}
    d["sec"] = {k: s[k] for k in SEC_KEEP if k in s}
    return d

def blob(x):
    return json.dumps(x, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")

def prerender(path):
    prof = tempfile.mkdtemp()
    dom = subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--user-data-dir=" + prof, "--virtual-time-budget=5000",
                          "--dump-dom", path.as_uri()], capture_output=True, text=True, encoding="utf-8").stdout
    src = path.read_text(encoding="utf-8")
    keys = re.findall(r"<!--P:([\w-]+)-->", src)
    for k in keys:
        m = re.search(r"<!--P:%s-->(.*?)<!--/P:%s-->" % (k, k), dom, re.S)
        assert m, "no prerender for " + k
        inner = m.group(1)
        if k == "faq-ld":
            j = re.search(r">(.*)</script>", inner, re.S).group(1)
            j = json.dumps(json.loads(j), ensure_ascii=False, indent=1).replace("</", "<\\/")
            inner = '<script type="application/ld+json" id="faq-ld">\n' + j + '\n</script>'
        src = re.sub(r"(<!--P:%s-->).*?(<!--/P:%s-->)" % (k, k), lambda mm: mm.group(1) + inner + mm.group(2), src, count=1, flags=re.S)
    path.write_text(src, encoding="utf-8", newline="\n")
    return keys

for tpl, name, fn in [("tf.html", "which-terminal-is-my-airline.html", p1), ("bd.html", "busiest-days-to-fly.html", p2)]:
    if len(sys.argv) > 1 and tpl not in sys.argv[1:]:
        continue
    assert (S / tpl).exists(), "missing template " + str(S / tpl)
    html = (S / tpl).read_text(encoding="utf-8").replace("{{CSS}}", css).replace("{{DATA}}", blob([fn(e) for e in ext]))
    assert "{{" not in html, name
    f = OUT / name
    f.write_text(html, encoding="utf-8", newline="\n")
    keys = prerender(f)
    print("wrote", name, len(f.read_text(encoding="utf-8")), "prerendered:", keys)
