# Build airport-parking-lot-finder.html from the template, then prerender computed text into the static HTML.
import json, os, pathlib, subprocess, tempfile, re, html as H, sys
S = pathlib.Path(__file__).resolve().parent
OUT = S.parent
NAME = sys.argv[1] if len(sys.argv) > 1 else "airport-parking-lot-finder.html"
data = json.loads((OUT / "data" / "airports.json").read_text(encoding="utf-8"))
blob = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
src = (S / "finder.tpl.html").read_text(encoding="utf-8").replace("{{DATA}}", blob)
f = OUT / NAME
f.write_text(src, encoding="utf-8", newline="\n")
CHROME = os.environ.get("CHROME", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
dom = subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--user-data-dir=" + tempfile.mkdtemp(), "--virtual-time-budget=5000",
                      "--dump-dom", f.as_uri()], capture_output=True, text=True, encoding="utf-8").stdout
assert "data-pre" in dom, "chrome dump failed"
def inner(d, key):
    m = re.search(r'<(\w+)[^>]*data-pre="%s"[^>]*>(.*?)</\1>' % key, d, re.S); assert m, key; return m
for key in re.findall(r'data-pre="([^"]+)"', src):
    m_dom = inner(dom, key); m_src = inner(src, key)
    src = src[:m_src.start(2)] + m_dom.group(2) + src[m_src.end(2):]
ld = re.search(r'<script type="application/ld\+json" id="faq-ld">(.*?)</script>', dom, re.S).group(1)
ld = json.dumps(json.loads(ld), ensure_ascii=False, indent=1).replace("</", "<\\/")
src = re.sub(r'(<script type="application/ld\+json" id="faq-ld">).*?(</script>)', lambda m: m.group(1) + "\n" + ld + "\n" + m.group(2), src, count=1, flags=re.S)
f.write_text(src, encoding="utf-8", newline="\n")
print("wrote", f, len(src))
