"""The people, places and things these articles name, by Wikidata item: only names that one item is much better known for."""
import csv, io, json, re, sys, time, urllib.error, urllib.parse, urllib.request
folder = sys.argv[1]; rows = json.load(open(f"{folder}/news.json"))
SMALL = set("de la le les los las el du des da do dos das di del della van von der den of the and y e et und zu bin al for in to".split())
def phrases(text, lang):
    if lang == "ja":
        out = {r.strip("・ ") for r in re.findall(r"[ァ-ヴー・]{3,}|[A-Za-z][A-Za-z .&-]+[A-Za-z]", text)}
        for run in re.findall(r"[一-龥々ヶ]{2,}", text): out |= {run[i:i + n] for n in range(2, 6) for i in range(len(run) - n + 1)}
        return {p for p in out if len(p) > 1}
    out = set()
    for piece in re.split(r"[^\w\s'’.&-]+|\s[-–—]\s|\.\s", text):
        t = [w for w in (re.sub(r"[’']s?$", "", w.strip("'’.-")) for w in piece.split()) if w]; big = [w[0].isupper() for w in t]
        for i in range(len(t)):
            for n in range(1, 5):
                if i + n > len(t): break
                s = t[i:i + n]
                if big[i] and big[i + n - 1] and all(b or w.lower() in SMALL for b, w in zip(big[i:i + n], s)): out.add(" ".join(s))
    return {p for p in out if len(p) > 2 and p.lower() not in SMALL}
found = [phrases(r["title"], r["lang"]) | (phrases(r["text"][:250], r["lang"]) if r["lang"] != "ja" else set()) for r in rows]
often = {}
for f in found:
    for p in f: often[p] = often.get(p, 0) + 1
# A name only one article has can't be shared by two.
wanted = sorted({(p, t) for r, f in zip(rows, found) for p in f if often[p] > 1 for t in (r["lang"], "mul")})
quote = lambda t: '"' + t.replace("\\", "\\\\").replace('"', '\\"') + '"'; last = 0
P = "PREFIX wdt: <http://www.wikidata.org/prop/direct/> PREFIX wd: <http://www.wikidata.org/entity/> PREFIX wikibase: <http://wikiba.se/ontology#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX skos: <http://www.w3.org/2004/02/skos/core#> "
def ask(q):
    global last
    for _ in range(4):
        time.sleep(max(0, last + 12 - time.time())); last = time.time()
        try:
            r = urllib.request.Request("https://query-next.wikidata.org/sparql", data=urllib.parse.urlencode({"query": P + q}).encode(), headers={"User-Agent": "same-event-trial/3.0 (one-off research script)", "Accept": "text/csv"})
            return list(csv.DictReader(io.StringIO(urllib.request.urlopen(r, timeout=100).read(60_000_000).decode())))
        except urllib.error.HTTPError as x: print("wikidata", x.code, flush=True); time.sleep(min(90, int(x.headers.get("Retry-After") or 40)))
        except Exception as x: print("wikidata", repr(x)[:100], flush=True)
    return []
called = {}
for n in range(0, len(wanted), 1000):
    v = "VALUES ?name { " + " ".join(f"{quote(p)}@{t}" for p, t in wanted[n:n + 1000]) + " }"
    for r in ask(f"SELECT DISTINCT ?name ?item ?links WHERE {{ {{ {v} ?item rdfs:label ?name }} UNION {{ {v} ?item skos:altLabel ?name }} ?item wikibase:sitelinks ?links FILTER(?links >= 5) }}"): called.setdefault(r["name"], {})[r["item"].rsplit("/", 1)[1]] = int(float(r["links"]))
def best(p):
    c = sorted(called.get(p, {}).items(), key=lambda x: -x[1])
    return c[0][0] if c and c[0][1] >= (8 if " " in p else 40) and (len(c) < 2 or c[0][1] >= 3 * c[1][1]) else None
ids = sorted({b for p in called if (b := best(p))}); kind = {}
for n in range(0, len(ids), 2000):
    for r in ask("SELECT ?item ?kind WHERE { VALUES ?item { " + " ".join("wd:" + q for q in ids[n:n + 2000]) + " } ?item wdt:P31 ?kind }"): kind.setdefault(r["item"].rsplit("/", 1)[1], []).append(r["kind"].rsplit("/", 1)[1])
COUNTRY, NOTHING = {"Q6256", "Q3624078", "Q7275"}, {"Q4167410", "Q202444", "Q12308941", "Q11879590", "Q3409032", "Q101352"}
out = []
for f in found:
    linked = {p: b for p in f if (b := best(p)) and b in kind and not NOTHING & set(kind[b])}
    out.append({b: bool(COUNTRY & set(kind[b])) for p, b in linked.items() if not any(p != o and f" {p} " in f" {o} " for o in linked)})
print("RESULT", len(wanted), "names asked,", len(ids), "items;", sum(map(bool, out)), "of", len(rows), "articles name one; people", sum("Q5" in k for k in kind.values()), flush=True)
json.dump(out, open(f"{folder}/links.json", "w"))
