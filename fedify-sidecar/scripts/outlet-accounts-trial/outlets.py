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

import html
from concurrent.futures import ThreadPoolExecutor
BSKY = "https://public.api.bsky.app/xrpc/"
def profile(actor):
    body = get(BSKY + "app.bsky.actor.getProfile?" + urllib.parse.urlencode({"actor": actor}))
    return json.loads(body) if body else None
def words_of(actor):
    return json.dumps([actor.get("summary"), actor.get("attachment"), actor.get("url"), actor.get("attributionDomains")]).lower()
def check(site):
    """Accounts the site's own front page links to, and whether each names the site back."""
    own = profile(site)
    try:
        request = urllib.request.Request(f"https://www.{site}/" if site.count(".") == 1 else f"https://{site}/", headers={**AGENT, "Accept": "text/html"})
        with urllib.request.urlopen(request, timeout=12) as answer: page, state = answer.read(4_000_000).decode("utf-8", "replace"), "read"
    except urllib.error.HTTPError as error: page, state = "", str(error.code)
    except Exception as error: page, state = "", type(error).__name__
    links = {html.unescape(u) for u in re.findall(r"https?:(?:\\\\?/|/){2}[^\s\"'<>]+", page)}
    links = {u.replace("\\/", "/") for u in links}
    at = sorted({m[1].lower().rstrip(".") for u in links if (m := re.match(r"https://bsky\.app/profile/([A-Za-z0-9.:-]+)/?(?:\?.*)?$", u))})[:4]
    ap = sorted({f"https://{m[1]}/@{m[2]}" for u in links if (m := re.match(r"https://([a-z0-9.-]+)/@([A-Za-z0-9_]+)/?$", u)) and not re.search(r"tiktok|youtube|medium|threads|flipboard\.com$", m[1])})[:4]
    bsky, masto = [], []
    for handle in at:
        view = profile(handle)
        if view: bsky.append((view["handle"], site in (view.get("description") or "").lower() or view["handle"] == site or view["handle"].endswith("." + site), (view.get("verification") or {}).get("verifiedStatus"), view.get("followersCount")))
    for url in ap:
        body = get(url, 'application/activity+json')
        try: masto.append((url, site in words_of(json.loads(body))))
        except Exception: masto.append((url, None))
    return site, bool(own), state, bsky, masto
rows = []
with ThreadPoolExecutor(12) as pool:
    for row in pool.map(check, sites): rows.append(row)
print("front pages:", Counter(r[2] for r in rows).most_common(8))
n = len(rows)
print("own domain:", sum(r[1] for r in rows))
print("without it, front page links a Bluesky account:", sum(not r[1] and bool(r[3]) for r in rows), "which names the site back:", sum(not r[1] and any(b[1] for b in r[3]) for r in rows), "or is verified:", sum(not r[1] and any(b[1] or b[2] == "valid" for b in r[3]) for r in rows))
print("front page links a fediverse account:", sum(bool(r[4]) for r in rows), "which names the site back:", sum(any(m[1] for m in r[4]) for r in rows))
for r in rows:
    if (r[3] and not r[1]) or r[4]: print("  ", r)
