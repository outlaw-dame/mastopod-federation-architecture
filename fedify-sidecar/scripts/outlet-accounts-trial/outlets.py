"""News sites in public headline feeds: which have an account on Bluesky or the fediverse, and what proves it."""
import json, re, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor

AGENT = {"User-Agent": "outlet-accounts-trial/1.0 (one-off research script)"}
def get(url, accept="application/json", tries=2):
    for turn in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={**AGENT, "Accept": accept}), timeout=30) as answer:
                return answer.read()
        except urllib.error.HTTPError as error:
            if error.code in (400, 404): return None
            if error.code == 429: time.sleep(min(30, int(error.headers.get("Retry-After") or 10)))
            last = error
        except Exception as error:
            last = error
        time.sleep(2 + turn * 4)
    print("not read:", url[:120], last)
    return None

def sparql(query):
    body = get("https://query.wikidata.org/sparql?" + urllib.parse.urlencode({"query": query, "format": "json"}), "application/sparql-results+json")
    return [{k: v["value"] for k, v in row.items()} for row in json.loads(body)["results"]["bindings"]] if body else []

EDITIONS = {"en": ("en-US", "US"), "gb": ("en-GB", "GB"), "es": ("es", "ES"), "de": ("de", "DE"), "fr": ("fr", "FR"), "pt": ("pt-BR", "BR"), "ja": ("ja", "JP")}
TOPICS = ["", "WORLD", "NATION", "BUSINESS", "TECHNOLOGY", "SPORTS", "SCIENCE"]
seen, langs, names = Counter(), defaultdict(set), {}
for hl, gl in EDITIONS.values():
    lang = hl[:2]
    for topic in TOPICS:
        body = get(f"https://news.google.com/rss{f'/headlines/section/topic/{topic}' if topic else ''}?hl={hl}&gl={gl}&ceid={gl}:{lang if lang != 'pt' else 'pt-419'}", "*/*")
        if not body: continue
        for source in ET.fromstring(body).iter("source"):
            site = re.sub(r"^www\.", "", urllib.parse.urlparse(source.get("url") or "").hostname or "")
            if site: seen[site] += 1; langs[site].add(lang); names[site] = source.text
        time.sleep(.5)
sites = [s for s, _ in seen.most_common()]
print(len(sites), "sites in all; the 300 most seen are checked")
sites = sites[:300]
seen = Counter({s: seen[s] for s in sites})
print(len(sites), "sites,", sum(seen.values()), "headlines")

for label, where in {"with a Bluesky handle": "?i wdt:P12361 []", "with a Mastodon address": "?i wdt:P4033 []", "with a website and either": "{?i wdt:P12361 []} UNION {?i wdt:P4033 []} ?i wdt:P856 []"}.items():
    print("Wikidata items", label, [r["n"] for r in sparql(f"SELECT (COUNT(DISTINCT ?i) AS ?n) WHERE {{ {where} }}")])
    time.sleep(1)

wiki = defaultdict(lambda: {"items": set(), "bsky": set(), "masto": set()})
for start in range(0, len(sites), 40):
    urls = " ".join(f"<{p}://{w}{s}{e}>" for s in sites[start:start + 40] for p in ("https", "http") for w in ("www.", "") for e in ("/", ""))
    for row in sparql(f"SELECT ?url ?i ?b ?m WHERE {{ VALUES ?url {{ {urls} }} ?i wdt:P856 ?url . OPTIONAL {{ ?i wdt:P12361 ?b }} OPTIONAL {{ ?i wdt:P4033 ?m }} }}"):
        site = re.sub(r"^www\.", "", urllib.parse.urlparse(row["url"]).hostname)
        wiki[site]["items"].add(row["i"].rsplit("/", 1)[1])
        if "b" in row: wiki[site]["bsky"].add(row["b"].lower())
        if "m" in row: wiki[site]["masto"].add(row["m"].lower())
    time.sleep(2)

BSKY = "https://public.api.bsky.app/xrpc/"
def handle_did(handle):
    body = get(BSKY + "com.atproto.identity.resolveHandle?" + urllib.parse.urlencode({"handle": handle}))
    return json.loads(body).get("did") if body else None
def profile(actor):
    body = get(BSKY + "app.bsky.actor.getProfile?" + urllib.parse.urlencode({"actor": actor}))
    return json.loads(body) if body else None

print("read Wikidata,", sum(bool(wiki[s]["items"]) for s in sites), "sites in it")
def check(site):
    own = handle_did(site)
    found = profile(own) if own else None
    proof = "own domain" if found else None
    if not found:
        for handle in wiki[site]["bsky"]:
            found = profile(handle)
            if found:
                proof = "handle on its domain" if (found["handle"] == site or found["handle"].endswith("." + site)) else "Wikidata only"
                break
    state = (found or {}).get("verification") or {}
    links = site in ((found or {}).get("description") or "").lower()
    packs = []
    if found:
        body = get(BSKY + "app.bsky.graph.getActorStarterPacks?" + urllib.parse.urlencode({"actor": found["did"], "limit": 25}))
        packs = [p["record"].get("name", "")[:60] + f" ({p.get('listItemCount', '?')})" for p in json.loads(body)["starterPacks"]] if body else []
    keys = {"in Wikidata": bool(wiki[site]["items"]), "more than one Wikidata item": len(wiki[site]["items"]) > 1, "Bluesky in Wikidata": bool(wiki[site]["bsky"]), "Mastodon in Wikidata": bool(wiki[site]["masto"]),
            "Bluesky: own domain": proof == "own domain", "Bluesky: handle on its domain": proof == "handle on its domain", "Bluesky: Wikidata only": proof == "Wikidata only", "Bluesky: Wikidata only, profile names the site or is verified": proof == "Wikidata only" and (links or state.get("verifiedStatus") == "valid"),
            "Bluesky at all": bool(found), "verified": state.get("verifiedStatus") == "valid", "trusted verifier": state.get("trustedVerifierStatus") == "valid", "has starter packs": bool(packs)}
    row = (site, seen[site], proof, (found or {}).get("handle"), state.get("trustedVerifierStatus"), sorted(wiki[site]["masto"]), packs[:4])
    return keys, row
count, heads, rows = Counter(), Counter(), []
with ThreadPoolExecutor(6) as pool:
    for keys, row in pool.map(check, sites):
        rows.append(row)
        for key, yes in keys.items():
            if yes: count[key] += 1; heads[key] += row[1]
for key, n in count.items(): print(f"{key:62} {n:4} sites ({n / len(sites):.0%}), {heads[key] / sum(seen.values()):.0%} of headlines")
for lang in sorted({l for v in langs.values() for l in v}):
    mine = [r for r in rows if lang in langs[r[0]]]
    print(lang, len(mine), "sites, on Bluesky", sum(bool(r[2]) for r in mine), "Mastodon in Wikidata", sum(bool(r[5]) for r in mine))
for row in rows[:60]: print("  ", row)
print("outlets with packs:")
for row in rows:
    if row[6]: print("  ", row[0], row[6])
