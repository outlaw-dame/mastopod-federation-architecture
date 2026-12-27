"""The names in each headline, and for each name the Wikidata items called so: a few bulk queries, one at a time."""
import csv, io, json, re, sys, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ProcessPoolExecutor

folder = sys.argv[1]
rows = json.load(open(f"{folder}/news.json"))
LABELS = ["person", "organization", "location", "event", "product", "work of art"]
def read(part):
    import torch
    torch.set_num_threads(1)
    from gliner2 import AutoExtractor
    model, out, cpu = AutoExtractor.from_pretrained("fastino/gliner2.5-multi-v1"), {}, time.process_time()
    for n in range(part, len(rows), 4):
        found = model.extract_entities(rows[n]["title"], LABELS)["entities"]
        out[n] = sorted({((e["text"] if isinstance(e, dict) else e).strip(), kind) for kind, values in found.items() for e in values if len((e["text"] if isinstance(e, dict) else e).strip()) > 1})
    return out, time.process_time() - cpu

def forms(name):
    plain = re.sub(r"[’']s?$", "", name.strip(" \"'“”„«»‘’.,:;")).strip()
    return [f for f in dict.fromkeys([name, plain]) if len(f) > 1 and "\n" not in f][:2]
quote = lambda text: '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'
AGENT = "same-news-trial/2.0 (one-off research script)"
last = 0
def ask(name, query):
    global last
    for _ in range(4):
        time.sleep(max(0, last + 20 - time.time())); last = time.time()
        try:
            request = urllib.request.Request("https://query-next.wikidata.org/sparql", data=urllib.parse.urlencode({"query": query}).encode(), headers={"User-Agent": AGENT, "Accept": "text/csv"})
            with urllib.request.urlopen(request, timeout=100) as answer: body = answer.read(60_000_000).decode()
            found = list(csv.DictReader(io.StringIO(body)))
            print(f"{name}: {len(found)} rows in {time.time() - last:.1f}s", flush=True)
            return found
        except urllib.error.HTTPError as error:
            print(name, error.code, error.headers.get("Retry-After"), error.read(300), flush=True)
            if error.code not in (429, 502, 503): return []
            time.sleep(min(90, int(error.headers.get("Retry-After") or 60)))
        except Exception as error: print(name, repr(error)[:200], flush=True)
    return []

if __name__ == "__main__":
    start = time.time()
    with ProcessPoolExecutor(4) as pool: parts = list(pool.map(read, range(4)))
    named = [names for _, names in sorted((n, v) for out, _ in parts for n, v in out.items())]
    print(f"{sum(c for _, c in parts) / len(rows) * 1000:.0f} CPU ms a headline for names, {sum(map(len, named)) / len(rows):.1f} names each, {time.time() - start:.0f}s", flush=True)
    PREFIX = "PREFIX wdt: <http://www.wikidata.org/prop/direct/> PREFIX wd: <http://www.wikidata.org/entity/> PREFIX wikibase: <http://wikiba.se/ontology#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX skos: <http://www.w3.org/2004/02/skos/core#> PREFIX schema: <http://schema.org/> "
    wanted = {}
    for row, names in zip(rows, named):
        for name, _ in names:
            for form in forms(name):
                for tag in {row["lang"], "en", "mul"}: wanted.setdefault(form, set()).add(tag)
    literals = [f"{quote(f)}@{t}" for f in sorted(wanted) for t in sorted(wanted[f])]
    print(len(wanted), "different names", flush=True)
    called = {}
    for n in range(0, len(literals), 1200):
        for r in ask(f"names {n}", PREFIX + "SELECT DISTINCT ?name ?item ?links WHERE { VALUES ?name { " + " ".join(literals[n:n + 1200]) + " } ?item rdfs:label|skos:altLabel ?name . ?item wikibase:sitelinks ?links . FILTER(?links >= 2) }"):
            called.setdefault(r["name"], {})[r["item"].rsplit("/", 1)[1]] = int(float(r["links"]))
    # The best known few of each name are enough to choose from.
    near = {name: sorted(items, key=lambda q: -items[q])[:12] for name, items in called.items()}
    ids = sorted({q for items in near.values() for q in items})
    print(len(called), "names found,", len(ids), "items to look at", flush=True)
    about = {}
    for n in range(0, len(ids), 3000):
        values = " ".join("wd:" + q for q in ids[n:n + 3000])
        for r in ask(f"kinds {n}", PREFIX + "SELECT ?item ?kind WHERE { VALUES ?item { " + values + " } ?item wdt:P31 ?kind }"):
            about.setdefault(r["item"].rsplit("/", 1)[1], {}).setdefault("kinds", []).append(r["kind"].rsplit("/", 1)[1])
        for r in ask(f"classes {n}", PREFIX + "SELECT DISTINCT ?item WHERE { VALUES ?item { " + values + " } ?item wdt:P279 ?above }"):
            about.setdefault(r["item"].rsplit("/", 1)[1], {})["class"] = True
        for what, path in (("label", "rdfs:label"), ("text", "schema:description")):
            for r in ask(f"{what} {n}", PREFIX + "SELECT ?item ?v WHERE { VALUES ?item { " + values + " } ?item " + path + " ?v FILTER(LANG(?v) = \"en\" || LANG(?v) = \"mul\") }"):
                about.setdefault(r["item"].rsplit("/", 1)[1], {})[what] = r["v"]
    # Not things a headline is about: pages listing meanings, given names, surnames, and such.
    NAMES = {"Q4167410", "Q202444", "Q12308941", "Q11879590", "Q3409032", "Q101352", "Q4167836", "Q13406463", "Q11266439", "Q22808320", "Q66480858"}
    out, texts, place = [], [], {}
    for row, names in zip(rows, named):
        found = []
        for name, kind in names:
            choice = {}
            for form in forms(name):
                for q in near.get(form, []):
                    if q in about and "label" in about[q] and "class" not in about[q] and not NAMES & set(about[q].get("kinds", [])): choice[q] = max(choice.get(q, 0), called[form][q])
            best = sorted(choice, key=lambda q: -choice[q])[:5]
            for q in best:
                if q not in place: place[q] = len(texts); texts.append({"title": f"{about[q]['label']}: {about[q].get('text', '')}", "item": q, "country": bool({"Q6256", "Q3624078", "Q7275", "Q3336843"} & set(about[q].get("kinds", [])))})
            found.append({"name": name, "kind": kind, "items": [[q, choice[q], place[q]] for q in best]})
        out.append(found)
    print(sum(bool(f["items"]) for o in out for f in o), "of", sum(map(len, out)), "names have an item;", len(texts), "descriptions to compare", flush=True)
    json.dump(out, open(f"{folder}/names.json", "w")); json.dump(texts, open(f"{folder}/items.json", "w"))
