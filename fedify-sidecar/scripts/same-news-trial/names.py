"""The people, places, organisations and events a headline names, each as its Wikidata item where the first match fits."""
import json, sys, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from gliner2 import AutoExtractor

folder = sys.argv[1]
rows = json.load(open(f"{folder}/news.json"))
model = AutoExtractor.from_pretrained("fastino/gliner2.5-multi-v1")
LABELS = ["person", "organization", "location", "event", "product", "work of art"]
start, cpu, named = time.time(), time.process_time(), []
for n, row in enumerate(rows):
    found = model.extract_entities(row["title"], LABELS)["entities"]
    named.append(sorted({(e["text"] if isinstance(e, dict) else e).strip() for values in found.values() for e in values} - {""}))
    if n % 100 == 0: print(n, round(time.time() - start), "s", row["title"][:80], named[-1])
print(f"{(time.process_time() - cpu) / len(rows) * 1000:.0f} CPU ms a headline for names,", sum(map(len, named)) / len(rows), "names each")

LINKING, asked, limited = time.time(), 0, 0
def find(key):
    global asked, limited
    lang, name = key
    query = urllib.parse.urlencode({"action": "wbsearchentities", "search": name[:200], "language": lang, "uselang": lang, "type": "item", "limit": 1, "format": "json"})
    for _ in range(3):
        if time.time() - LINKING > 240: return key, "failed"
        try:
            asked += 1
            if asked % 200 == 0: print("asked Wikidata", asked, "times, told to wait", limited, round(time.time() - LINKING), "s")
            with urllib.request.urlopen(urllib.request.Request("https://www.wikidata.org/w/api.php?" + query, headers={"User-Agent": "same-news-trial/1.0 (one-off research script)"}), timeout=20) as answer:
                hits = json.load(answer).get("search") or []
                return key, hits[0]["id"] if hits else None
        except urllib.error.HTTPError as error:
            limited += 1
            if limited <= 3: print("Wikidata:", error.code, error.headers.get("Retry-After"), str(error.reason)[:200])
            time.sleep(min(20, int(error.headers.get("Retry-After") or 5)))
        except Exception:
            time.sleep(3)
    return key, "failed"
keys = sorted({(row["lang"], name) for row, names in zip(rows, named) for name in names})
with ThreadPoolExecutor(3) as pool: items = dict(pool.map(find, keys))
print(len(keys), "names,", sum(bool(v) and v != "failed" for v in items.values()), "found in Wikidata,", sum(v == "failed" for v in items.values()), "failed,", round(time.time() - start), "s in all")
json.dump([{"names": [n.lower() for n in names], "items": sorted({n.lower() if items[(row["lang"], n)] in (None, "failed") else items[(row["lang"], n)] for n in names})} for row, names in zip(rows, named)], open(f"{folder}/names.json", "w"))
