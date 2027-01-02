"""The newest articles of well known publishers, from their own public feeds: headline, description, time, publication, reporter, sections."""
import html, json, re, sys, time, urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
FEEDS = {
"en": """feeds.bbci.co.uk/news/rss.xml feeds.bbci.co.uk/news/world/rss.xml feeds.bbci.co.uk/sport/rss.xml www.theguardian.com/world/rss www.theguardian.com/us-news/rss www.theguardian.com/football/rss feeds.npr.org/1001/rss.xml www.cbsnews.com/latest/rss/main abcnews.go.com/abcnews/topstories feeds.nbcnews.com/nbcnews/public/news www.aljazeera.com/xml/rss/all.xml feeds.skynews.com/feeds/rss/home.xml feeds.skynews.com/feeds/rss/world.xml www.independent.co.uk/news/world/rss www.independent.co.uk/news/uk/rss www.france24.com/en/rss rss.dw.com/rdf/rss-en-all moxie.foxnews.com/google-publisher/latest.xml www.pbs.org/newshour/feeds/rss/headlines thehill.com/feed/ rss.politico.com/politics-news.xml feeds.arstechnica.com/arstechnica/index www.theverge.com/rss/index.xml techcrunch.com/feed/ www.engadget.com/rss.xml www.wired.com/feed/rss www.espn.com/espn/rss/news www.cnbc.com/id/100003114/device/rss/rss.html rss.nytimes.com/services/xml/rss/nyt/World.xml rss.nytimes.com/services/xml/rss/nyt/HomePage.xml feeds.washingtonpost.com/rss/world feeds.a.dj.com/rss/RSSWorldNews.xml variety.com/feed/ www.hollywoodreporter.com/feed/ deadline.com/feed/ www.cbc.ca/webfeed/rss/rss-topstories globalnews.ca/feed/ www.abc.net.au/news/feed/51120/rss.xml www.smh.com.au/rss/feed.xml www.thehindu.com/news/feeder/default.rss feeds.feedburner.com/ndtvnews-top-stories www.euronews.com/rss www.theregister.com/headlines.atom nypost.com/feed/ time.com/feed/ www.newsweek.com/rss www.standard.co.uk/rss www.mirror.co.uk/news/?service=rss www.dailymail.co.uk/news/index.rss""",
"de": """www.tagesschau.de/index~rss2.xml www.spiegel.de/schlagzeilen/index.rss newsfeed.zeit.de/index www.faz.net/rss/aktuell/ rss.sueddeutsche.de/rss/Topthemen www.welt.de/feeds/latest.rss www.n-tv.de/rss rss.dw.com/rdf/rss-de-all www.stern.de/feed/standard/alle-nachrichten/ www.derstandard.at/rss www.srf.ch/news/bnf/rss/1646 www.focus.de/rss www.tagesspiegel.de/contentexport/feed/home taz.de/!p4608;rss/ www.kicker.de/news/aktuell""",
"fr": """www.lemonde.fr/rss/une.xml www.lefigaro.fr/rss/figaro_actualites.xml www.liberation.fr/arc/outboundfeeds/rss-all/?outputType=xml www.francetvinfo.fr/titres.rss www.france24.com/fr/rss www.20minutes.fr/feeds/rss-une.xml www.ouest-france.fr/rss/une www.rfi.fr/fr/rss feeds.leparisien.fr/leparisien/rss www.rtl.fr/actu/rss.xml www.lexpress.fr/rss/alaune.xml www.bfmtv.com/rss/news-24-7/ fr.euronews.com/rss""",
"es": """feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/portada e00-elmundo.uecdn.es/elmundo/rss/portada.xml www.abc.es/rss/2.0/portada/ www.lavanguardia.com/rss/home.xml www.20minutos.es/rss/ www.eldiario.es/rss/ www.clarin.com/rss/lo-ultimo/ www.infobae.com/arc/outboundfeeds/rss/ feeds.bbci.co.uk/mundo/rss.xml www.france24.com/es/rss es.euronews.com/rss rss.dw.com/rdf/rss-sp-all www.elconfidencial.com/rss/""",
"pt": """g1.globo.com/rss/g1/ feeds.folha.uol.com.br/emcimadahora/rss091.xml rss.uol.com.br/feed/noticias.xml www.publico.pt/rss www.cnnbrasil.com.br/feed/ feeds.bbci.co.uk/portuguese/rss.xml www.metropoles.com/feed www.cartacapital.com.br/feed/ agenciabrasil.ebc.com.br/rss/ultimasnoticias/feed.xml pt.euronews.com/rss www.rtp.pt/noticias/rss observador.pt/feed/""",
"ja": """www3.nhk.or.jp/rss/news/cat0.xml www.asahi.com/rss/asahi/newsheadlines.rdf mainichi.jp/rss/etc/mainichi-flash.rss rss.itmedia.co.jp/rss/2.0/itmedia_all.xml feeds.bbci.co.uk/japanese/rss.xml www.cnn.co.jp/rss/cnn/cnn.rdf news.livedoor.com/topics/rss/top.xml assets.wor.jp/rss/rdf/reuters/top.rdf assets.wor.jp/rss/rdf/yomiuri/latestnews.rdf assets.wor.jp/rss/rdf/sankei/flash.rdf assets.wor.jp/rss/rdf/nikkei/news.rdf"""}
plain = lambda t: re.sub(r"\s+", " ", html.unescape(re.sub("<[^>]*>", " ", html.unescape(t or "")))).strip()
def when(t):
    for read in (parsedate_to_datetime, lambda x: datetime.fromisoformat(x.replace("Z", "+00:00"))):
        try: d = read(t.strip()); return (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).timestamp()
        except Exception: pass
def read(job):
    lang, feed = job; out = []
    try:
        r = urllib.request.Request("https://" + feed, headers={"user-agent": "Mozilla/5.0 (compatible; feed-reader/1.0)", "accept": "application/rss+xml, application/atom+xml, application/xml, text/xml"})
        root = ET.fromstring(urllib.request.urlopen(r, timeout=20).read(6_000_000))
    except Exception as x: return feed, str(x)[:80], out
    host = feed.split("/")[0]; labels = host.split(".")
    for e in [x for x in root.iter() if x.tag.split("}")[-1] in ("item", "entry")]:
        f = {}
        for c in e:
            t = c.tag.split("}")[-1]; v = plain(c.text or " ".join(c.itertext()))
            if t == "link" and not v: v = c.get("href") or ""
            f.setdefault(t, []).append(v or c.get("term") or "")
        g = lambda *k: next((f[x][0] for x in k if f.get(x) and f[x][0]), "")
        at = when(g("pubDate", "published", "date", "updated")); title = g("title")[:300]
        link = g("link"); m = re.match(r"https?://(?:www\d?\.)?([^/]+)", link); site = m[1] if m else host
        if at and len(title) >= 12: out.append(dict(lang=lang, title=title, text=g("description", "summary", "encoded", "content")[:400], at=at, site=site, by=g("creator", "author")[:120], tags=[x.lower()[:60] for x in f.get("category", []) if x][:12], url=link))
    return feed, len(out), out
now, rows, seen = time.time(), [], set()
with ThreadPoolExecutor(16) as pool: answers = list(pool.map(read, [(l, f) for l, fs in FEEDS.items() for f in fs.split()]))
family = lambda s: ".".join(s.split(".")[-3:] if re.search(r"\.(co|com|org|net|or|ne)\.\w\w$", s) else s.split(".")[-2:])
for feed, n, items in answers:
    if not items: print("not read:", feed, n)
    kept = 0
    for r in sorted(items, key=lambda r: -r["at"]):
        k = (family(r["site"]), r["title"].lower())
        if k in seen or not -2 <= (now - r["at"]) / 3600 <= 60 or kept >= 40: continue
        seen.add(k); kept += 1; r["pub"] = family(r["site"]); rows.append(r)
count = {}
for r in rows: count[r["lang"]] = count.get(r["lang"], 0) + 1
print("RESULT", len(rows), "articles of", len({r["pub"] for r in rows}), "publishers", count, "with a description", sum(bool(r["text"]) for r in rows), "with a reporter", sum(bool(r["by"]) for r in rows), flush=True)
json.dump(rows, open(sys.argv[1] + "/news.json", "w")); json.dump([dict(title=(r["title"] + ". " + r["text"])[:600]) for r in rows], open(sys.argv[1] + "/text.json", "w"))
