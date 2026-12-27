"""One polite request at a time: which way of reading Wikidata answers, and whether one bulk answer has what is needed."""
import csv, io, json, re, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from collections import Counter
AGENT = "wikidata-access-trial/1.0 (one-off research script)"
last = 0
def ask(name, url, method="GET", accept="*/*", show=300, gap=0, limit=80_000_000):
    global last
    time.sleep(max(0, last + gap - time.time())); last = time.time()
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method, headers={"User-Agent": AGENT, "Accept": accept}), timeout=100) as a:
            body = a.read(limit)
            print(f"{name}: {a.status} in {time.time() - last:.1f}s, {len(body)} bytes, length {a.headers.get('Content-Length')}, modified {a.headers.get('Last-Modified')}", {k: v for k, v in a.headers.items() if 'ratelimit' in k.lower()}, flush=True)
            return body
    except urllib.error.HTTPError as e:
        print(f"{name}: {e.code} {e.reason} Retry-After {e.headers.get('Retry-After')}", e.read(show), flush=True)
    except Exception as e: print(f"{name}: {e!r}", flush=True)
def sparql(name, base, query, accept="text/csv"): return ask(name, base + "?" + urllib.parse.urlencode({"query": query}), accept=accept, gap=62)
P = "PREFIX wdt: <http://www.wikidata.org/prop/direct/> PREFIX wikibase: <http://wikiba.se/ontology#> "
V1, V2, Q = "https://query.wikidata.org/sparql", "https://query-next.wikidata.org/sparql", "https://qlever.dev/api/wikidata"
for f in ("wikidatawiki/entities/latest-all.json.bz2", "wikidatawiki/entities/latest-truthy.nt.bz2"):
    ask("dump " + f, "https://dumps.wikimedia.org/" + f, "HEAD")
for n in range(3): ask(f"name search {n + 1}", "https://www.wikidata.org/w/api.php?action=wbsearchentities&search=BBC&language=en&type=item&limit=1&format=json", gap=1)
count = P + "SELECT (COUNT(DISTINCT ?i) AS ?n) WHERE { ?i wdt:P12361 [] }"
for name, base in (("v1", V1), ("v2", V2), ("qlever", Q)):
    b = sparql(name + " count", base, count); print("   ", (b or b"")[:120])
bulk = P + "SELECT ?i ?site ?b ?m WHERE { ?i wdt:P856 ?site . OPTIONAL { ?i wdt:P12361 ?b } OPTIONAL { ?i wdt:P4033 ?m } FILTER(BOUND(?b) || BOUND(?m)) }"
size = P + "SELECT (COUNT(?i) AS ?n) WHERE { ?i wikibase:sitelinks ?s FILTER(?s >= 5) }"
rows = None
for name, base in (("v2", V2), ("qlever", Q)):
    body = sparql(name + " all accounts with a website", base, bulk)
    if body and rows is None: rows = list(csv.DictReader(io.StringIO(body.decode())))
    print("    items in five or more wikis:", (sparql(name + " size", base, size) or b"")[:60])
if rows:
    host = lambda u: re.sub(r"^www\.", "", (urllib.parse.urlparse(u).hostname or "").lower())
    know = {}
    for r in rows: k = know.setdefault(host(r["site"]), (set(), set())); r["b"] and k[0].add(r["b"].lower()); r["m"] and k[1].add(r["m"])
    print(len(rows), "rows,", len(know), "sites; Bluesky", sum(bool(k[0]) for k in know.values()), "Mastodon", sum(bool(k[1]) for k in know.values()))
    seen = Counter()
    for hl, gl in (("en-US", "US"), ("en-GB", "GB"), ("es", "ES"), ("de", "DE"), ("fr", "FR"), ("pt-BR", "BR"), ("ja", "JP")):
        for topic in ("", "WORLD", "NATION", "BUSINESS", "TECHNOLOGY", "SPORTS", "SCIENCE"):
            l = hl[:2] if hl[:2] != "pt" else "pt-419"
            body = ask("feed", f"https://news.google.com/rss{f'/headlines/section/topic/{topic}' if topic else ''}?hl={hl}&gl={gl}&ceid={gl}:{l}", gap=.7)
            for s in ET.fromstring(body).iter("source") if body else []: seen[host(s.get("url") or "")] += 1
    top = [s for s, _ in seen.most_common(300) if s]
    own = lambda s: any(b == s or b.endswith("." + s) for b in know.get(s, (set(),))[0])
    b = [s for s in top if know.get(s, (0,))[0]]; m = [s for s in top if s in know and know[s][1]]
    print("RESULT of", len(top), "news sites: Bluesky in Wikidata", len(b), "of them under another name than the site's", sum(not own(s) for s in b), "Mastodon", len(m), "more than one Bluesky", sum(len(know[s][0]) > 1 for s in b))
    print("RESULT other names:", [(s, sorted(know[s][0])[:3]) for s in b if not own(s)][:40]); print("RESULT Mastodon:", [(s, sorted(know[s][1])[:2]) for s in m][:40])
    print("RESULT bbc:", {s: know[s] for s in ("bbc.com", "bbc.co.uk") if s in know})
