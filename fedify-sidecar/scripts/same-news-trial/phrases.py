"""Links without a name model: capitalised phrases of a headline that are exactly the name of a well known Wikidata item."""
import json, re, sys, time
sys.argv = [sys.argv[0], sys.argv[1]]
import names as W   # its ask(), quote() and one-at-a-time pacing
folder = sys.argv[1]; rows = json.load(open(f"{folder}/news.json"))
SMALL = set("de la le les los las el du des da do dos das di del della van von der den of the and y e et und zu bin al for in to".split())
def phrases(text, lang):
    if lang == "ja":
        out = set()
        for run in re.findall(r"[ァ-ヴー・]{3,}|[A-Za-z][A-Za-z .&-]+[A-Za-z]", text): out.add(run.strip("・ "))
        for run in re.findall(r"[一-龥々ヶ]{2,}", text): out |= {run[i:i + n] for n in range(2, 7) for i in range(len(run) - n + 1)}
        return {p for p in out if len(p) > 1}
    out = set()
    for piece in re.split(r"[^\w\s'’.&-]+|\s[-–—]\s|\.\s", text):
        t = [re.sub(r"[’']s?$", "", w.strip("'’.-")) for w in piece.split()]; t = [w for w in t if w]
        big = [w[0].isupper() or w[0].isdigit() for w in t]
        for i in range(len(t)):
            for n in range(1, 6):
                if i + n > len(t): break
                span = t[i:i + n]
                if not big[i] or not big[i + n - 1] or not any(c.isalpha() for c in "".join(span)): continue
                if all(b or w.lower() in SMALL for b, w in zip(big[i:i + n], span)): out.add(" ".join(span))
    return {p for p in out if len(p) > 1 and p.lower() not in SMALL}
found = [phrases(r["title"], r["lang"]) for r in rows]
wanted = {}
for r, f in zip(rows, found):
    for p in f:
        for tag in {r["lang"], "en", "mul"}: wanted.setdefault(p, set()).add(tag)
literals = [f"{W.quote(p)}@{t}" for p in sorted(wanted) for t in sorted(wanted[p])]
print(f"{len(rows)} headlines, {len(wanted)} phrases, {len(literals)} literals", flush=True)
PREFIX = "PREFIX wdt: <http://www.wikidata.org/prop/direct/> PREFIX wd: <http://www.wikidata.org/entity/> PREFIX wikibase: <http://wikiba.se/ontology#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX skos: <http://www.w3.org/2004/02/skos/core#> PREFIX schema: <http://schema.org/> "
called = {}
for n in range(0, len(literals), 1000):
    for r in W.ask(f"names {n}", PREFIX + "SELECT DISTINCT ?name ?item ?links WHERE { VALUES ?name { " + " ".join(literals[n:n + 1000]) + " } ?item rdfs:label|skos:altLabel ?name . ?item wikibase:sitelinks ?links . FILTER(?links >= 5) }"):
        called.setdefault(r["name"], {})[r["item"].rsplit("/", 1)[1]] = int(float(r["links"]))
ids = sorted({q for items in called.values() for q in sorted(items, key=lambda q: -items[q])[:8]}); about = {}
print(len(called), "phrases are names of", len(ids), "items", flush=True)
for n in range(0, len(ids), 3000):
    values = " ".join("wd:" + q for q in ids[n:n + 3000])
    for r in W.ask(f"kinds {n}", PREFIX + "SELECT ?item ?kind WHERE { VALUES ?item { " + values + " } ?item wdt:P31 ?kind }"): about.setdefault(r["item"].rsplit("/", 1)[1], {}).setdefault("kinds", []).append(r["kind"].rsplit("/", 1)[1])
    for r in W.ask(f"classes {n}", PREFIX + "SELECT DISTINCT ?item WHERE { VALUES ?item { " + values + " } ?item wdt:P279 ?above }"): about.setdefault(r["item"].rsplit("/", 1)[1], {})["class"] = True
    for what, path in (("label", "rdfs:label"), ("text", "schema:description")):
        for r in W.ask(f"{what} {n}", PREFIX + "SELECT ?item ?v WHERE { VALUES ?item { " + values + " } ?item " + path + " ?v FILTER(LANG(?v) = \"en\" || LANG(?v) = \"mul\") }"): about.setdefault(r["item"].rsplit("/", 1)[1], {})[what] = r["v"]
json.dump({"found": [sorted(f) for f in found], "called": called, "about": about}, open(f"{folder}/phrases.json", "w"))
