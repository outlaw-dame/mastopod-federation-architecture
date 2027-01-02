"""Whose the tagged accounts are, and which publishers belong together, by Wikidata. Waits for links.json, as Wikidata gets one question at a time."""
import csv, io, json, os, sys, time, urllib.error, urllib.parse, urllib.request
folder = sys.argv[1]; rows = json.load(open(f"{folder}/news.json")); posts = json.load(open(f"{folder}/posts.json"))
P = "PREFIX wdt: <http://www.wikidata.org/prop/direct/> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> "
def ask(q):
    for _ in range(4):
        time.sleep(8)
        try:
            r = urllib.request.Request("https://query-next.wikidata.org/sparql", data=urllib.parse.urlencode({"query": P + q}).encode(), headers={"User-Agent": "same-event-trial/3.0 (one-off research script)", "Accept": "text/csv"})
            return list(csv.DictReader(io.StringIO(urllib.request.urlopen(r, timeout=100).read(60_000_000).decode())))
        except urllib.error.HTTPError as x: print("wikidata", x.code, flush=True); time.sleep(min(90, int(x.headers.get("Retry-After") or 40)))
        except Exception as x: print("wikidata", repr(x)[:100], flush=True)
    return []
quote = lambda t: '"' + t.replace("\\", "").replace('"', "") + '"'; last = lambda u: u.rsplit("/", 1)[1]
names = sorted({h for h in posts["handles"].values() if "." in h and len(h) < 100}); whose = {}
for prop, those in (("P12361", [h for h in names if "@" not in h]), ("P4033", [h for h in names if "@" in h])):
    for n in range(0, len(those), 1500):
        for r in ask(f"SELECT ?name ?item WHERE {{ VALUES ?name {{ {' '.join(map(quote, those[n:n + 1500]))} }} ?item wdt:{prop} ?name }}"): whose.setdefault(r["name"].lower(), set()).add(last(r["item"]))
whose = {h: next(iter(i)) for h, i in whose.items() if len(i) == 1}
pubs = sorted({r["pub"] for r in rows}); site = {f"{s}://{w}{p}{e}": p for p in pubs for s in ("http", "https") for w in ("", "www.") for e in ("", "/")}
owner = {}
for r in ask("SELECT ?site ?item ?up WHERE { VALUES ?site { " + " ".join(f"<{u}>" for u in site) + " } ?item wdt:P856 ?site OPTIONAL { ?item wdt:P127|wdt:P749|wdt:P361 ?up } }"):
    o = owner.setdefault(site[r["site"]], set()); o.add(last(r["item"])); r["up"] and o.add(last(r["up"]))
together = [(a, b) for i, a in enumerate(pubs) for b in pubs[i + 1:] if owner.get(a, set()) & owner.get(b, set())]
print("RESULT", len(names), "tagged accounts,", len(whose), "known to Wikidata;", len(owner), "of", len(pubs), "publishers known; belonging together:", " ".join(f"{a}+{b}" for a, b in together) or "none", flush=True)
json.dump(dict(whose=whose, together=together), open(f"{folder}/accounts.json", "w"))
