"""Headlines of the last day that a news index already lists as one story: its public RSS feeds, in several languages."""
import html, json, re, sys, time, urllib.request
import xml.etree.ElementTree as ET

EDITIONS = {"en": ("en-US", "US"), "gb": ("en-GB", "GB"), "es": ("es", "ES"), "de": ("de", "DE"), "fr": ("fr", "FR"), "pt": ("pt-BR", "BR"), "ja": ("ja", "JP")}
TOPICS = ["", "WORLD", "NATION", "BUSINESS", "TECHNOLOGY", "ENTERTAINMENT", "SPORTS", "SCIENCE", "HEALTH"]
stories = []
for edition, (hl, gl) in EDITIONS.items():
    lang = hl[:2]
    for topic in TOPICS:
        path = f"/headlines/section/topic/{topic}" if topic else ""
        url = f"https://news.google.com/rss{path}?hl={hl}&gl={gl}&ceid={gl}:{lang if lang != 'pt' else 'pt-419'}"
        try:
            with urllib.request.urlopen(url, timeout=20) as answer:
                root = ET.fromstring(answer.read())
        except Exception as error:
            print("not read:", edition, topic, error)
            continue
        for item in root.iter("item"):
            found = re.findall(r"<a [^>]*>(.*?)</a>.*?<font[^>]*>(.*?)</font>", item.findtext("description") or "", re.S)
            heads = []
            for title, outlet in found:
                title = html.unescape(re.sub("<[^>]*>", "", title)).strip()
                outlet = html.unescape(outlet).strip()
                title = re.sub(r"\s+[-–|]\s+" + re.escape(outlet) + r"$", "", title)
                if len(title) >= 12 and title not in [h[0] for h in heads]:
                    heads.append((title, outlet))
            if len(heads) >= 1:
                stories.append({"lang": lang, "heads": heads})
        time.sleep(1)
# One story can be in several sections: joined when they share a headline.
merged = []
for story in stories:
    titles = {t for t, _ in story["heads"]}
    same = [m for m in merged if m["lang"] == story["lang"] and titles & {t for t, _ in m["heads"]}]
    for other in same:
        story["heads"] = list({t: (t, o) for t, o in [*story["heads"], *other["heads"]]}.values())
        merged.remove(other)
    merged.append(story)
rows = [{"story": i, "lang": s["lang"], "title": t, "outlet": o} for i, s in enumerate(merged) for t, o in s["heads"][:6]]
print(len(rows), "headlines,", len(merged), "stories,", sum(len(s["heads"]) > 1 for s in merged), "with several outlets")
json.dump(rows, open(sys.argv[1], "w"))
