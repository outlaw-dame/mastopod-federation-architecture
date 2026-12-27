"""Public headlines of two earlier days, never looked at before, in six languages."""
import html, json, random, re, sys, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
EDITIONS = {"en": ("en-US", "US", ["president", "minister", "court", "match", "killed", "company", "film"]), "es": ("es", "ES", ["presidente", "ministro", "tribunal", "partido", "muertos", "empresa", "película"]),
 "de": ("de", "DE", ["Präsident", "Minister", "Gericht", "Spiel", "Tote", "Konzern", "Film"]), "fr": ("fr", "FR", ["président", "ministre", "tribunal", "match", "morts", "entreprise", "film"]),
 "pt": ("pt-BR", "BR", ["presidente", "ministro", "tribunal", "jogo", "mortos", "empresa", "filme"]), "ja": ("ja", "JP", ["大統領", "首相", "裁判所", "試合", "死亡", "企業", "映画"])}
rows, seen = [], set()
for lang, (hl, gl, words) in EDITIONS.items():
    mine = []
    for word in words:
        query = urllib.parse.quote(f"{word} after:2026-12-16 before:2026-12-19")
        url = f"https://news.google.com/rss/search?q={query}&hl={hl}&gl={gl}&ceid={gl}:{lang if lang != 'pt' else 'pt-419'}"
        for left in (2, 1, 0):
            try:
                with urllib.request.urlopen(url, timeout=20) as answer: root = ET.fromstring(answer.read())
                found = 0
                for item in root.iter("item"):
                    outlet = (item.findtext("source") or "").strip(); title = html.unescape(item.findtext("title") or "").strip()
                    title = re.sub(r"\s+[-–|]\s+" + re.escape(outlet) + r"$", "", title)
                    if len(title) >= 12 and title not in seen: seen.add(title); found += 1; mine.append({"lang": lang, "title": title, "outlet": outlet, "day": item.findtext("pubDate")})
                print(lang, word, found, flush=True); break
            except Exception as error:
                print("not read:", lang, word, error, flush=True); time.sleep(20)
        time.sleep(3)
    random.seed(1); random.shuffle(mine); rows += mine[:220]
print(len(rows), "headlines", sorted({(r["day"] or "")[5:16] for r in rows})[:8])
json.dump(rows, open(sys.argv[1], "w"))
