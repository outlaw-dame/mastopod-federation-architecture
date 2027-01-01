"""Does a decision model on Cloudflare find more articles about one event among the close calls, and how often is it wrong?
Sends pairs of public headlines and nothing else. Google News's grouping is the answer, which sometimes splits one event."""
import concurrent.futures as cf, datetime, json, os, re, sys, time, urllib.error, urllib.request
import numpy as np
folder = sys.argv[1]; rows = json.load(open(f"{folder}/news.json"))
parts = sorted((v for i in range(4) for v in json.load(open(f"{folder}/v{i}.json"))), key=lambda v: v["index"])
V = np.array([p["vectors"]["clustering"] for p in parts], dtype=np.float32); V /= np.linalg.norm(V, axis=1, keepdims=True)
lang, story, outlet = (np.array([r[k] for r in rows]) for k in ("lang", "story", "outlet"))
def words(t, l):
    if l == "ja": p = re.sub(r"\W", "", t); return {p[k:k + 2] for k in range(len(p) - 1)}
    return {w.lower() for w in re.findall(r"\w+", t) if len(w) > 3 or w.isdigit() or w.isupper()}
W = [words(r["title"], r["lang"]) for r in rows]
I, J = np.triu_indices(len(rows), 1); k = (outlet[I] != outlet[J]) & (lang[I] == lang[J]); I, J = I[k], J[k]
same = story[I] == story[J]; score = (V[I] * V[J]).sum(1)
both = np.array([len(W[i] & W[j]) for i, j in zip(I, J)]); part = both / np.maximum(1, [len(W[i] | W[j]) for i, j in zip(I, J)])
live = (score >= .94) & (both >= 2) & (part >= .2)
say = lambda *a: print("RESULT", *a, flush=True)
say(len(rows), "headlines,", int(same.sum()), "pairs of one event"); say(f"rule today: finds {(live & same).sum() / same.sum():.1%}, right {(live & same).sum() / live.sum():.1%}")
for c in (.92, .90, .88, .86, .84, .82, .80): m = (score >= c) & ~live; say(f"close calls from {c}: {int(m.sum())} pairs, {int((m & same).sum())} of one event, so at most {((live | m) & same).sum() / same.sum():.1%} could be found")
CUT = .84; near = (score >= CUT) & ~live; rng = np.random.default_rng(3)
pos, neg = np.where(near & same)[0], np.where(near & ~same)[0]; p, q = rng.permutation(pos)[:190], rng.permutation(neg)[:230]; asked = np.r_[p, q]
weight = np.r_[np.full(len(p), len(pos) / max(1, len(p))), np.full(len(q), len(neg) / max(1, len(q)))]
# The day's free units are counted from midnight UTC, and the day before's are used up.
while datetime.datetime.now(datetime.timezone.utc) < datetime.datetime(2027, 1, 2, 0, 1, tzinfo=datetime.timezone.utc): time.sleep(10)
ACCOUNT, KEY = os.environ["CLOUDFLARE_ACCOUNT_ID"].strip(), os.environ["CLOUDFLARE_API_TOKEN"].strip(); units = 0.0
QUESTION = "Do the two headlines report the same news event? Yes only if both are about the same thing that happened. No if they only share a topic, person, team, war or place, or report different developments."
def read(model, price, limit):
    global units; start, problems = units, {}; out = np.full(len(asked), np.nan); t = time.time()
    def one(n):
        global units
        i, j = I[asked[n]], J[asked[n]]
        for attempt in range(3):
            if units - start > limit: problems["over the limit"] = problems.get("over the limit", 0) + 1; return
            try:
                body = dict(model=model.split("/")[-1], state=f"Headline 1 ({outlet[i]}): {rows[i]['title'][:300]}\nHeadline 2 ({outlet[j]}): {rows[j]['title'][:300]}", questions=dict(event=dict(type="noul", instructions=QUESTION)))
                r = urllib.request.Request(f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/ai/run/{model}", json.dumps(body).encode(), {"content-type": "application/json", "user-agent": "event-trial/1.0", "authorization": "Bearer " + KEY})
                a = json.load(urllib.request.urlopen(r, timeout=60)); a = a.get("result") or a; u = a.get("usage") or {}
                units += u.get("prompt_tokens", u.get("input_tokens", 300)) * price / 1e6; out[n] = float(a["answers"]["event"]["noul"]); return
            except urllib.error.HTTPError as x:
                c = f"{x.code} {re.findall(r'.code.:s*([0-9]+)', x.read().decode('utf8', 'replace'))[:1]}"; problems[c] = problems.get(c, 0) + 1
                if x.code in (400, 401, 403, 404, 410): return
            except Exception as x: problems[type(x).__name__] = problems.get(type(x).__name__, 0) + 1
            time.sleep(2 * (attempt + 1))
    with cf.ThreadPoolExecutor(4) as ex: list(ex.map(one, range(len(asked))))
    say(f"{model}: {int((~np.isnan(out)).sum())} of {len(asked)} pairs in {time.time()-t:.0f} s, {units-start:.0f} units, problems {problems}"); return out
found0, wrong0 = (live & same).sum(), (live & ~same).sum(); answers = {}
for model, price, limit in (("@cf/cloudflare/clef-flash", 3455, 600), ("@cf/cloudflare/clef-2", 21818, 2700)):
    a = answers[model] = read(model, price, limit); ok = ~np.isnan(a); y = same[asked]
    if ok.sum() < 200: continue
    w = weight.copy(); w[:len(p)] *= len(p) / max(1, ok[:len(p)].sum()); w[len(p):] *= len(q) / max(1, ok[len(p):].sum())  # unread ones are made up for
    for floor in (.84, .86, .88, .90):
        for yes in (.5, .7, .8, .9, .95, .98):
            m = ok & (np.nan_to_num(a) >= yes) & (score[asked] >= floor); r, f = found0 + w[m & y].sum(), wrong0 + w[m & ~y].sum()
            say(f"  {model.split('/')[-1]:10} pairs from {floor}, yes from {yes}: finds {r/same.sum():.1%}, right {r/(r+f):.1%}  ({int((m & y).sum())} right and {int((m & ~y).sum())} wrong of those asked)")
best = answers["@cf/cloudflare/clef-2"]; s = [n for n in np.argsort(-np.nan_to_num(best)) if not same[asked[n]] and best[n] >= .7]
print("YES, BUT GOOGLE KEEPS THEM APART, to judge by hand")
for n in s[:45]: i, j = I[asked[n]], J[asked[n]]; print(f"HAND {best[n]:.2f} {answers['@cf/cloudflare/clef-flash'][n]:.2f} [{lang[i]}] {rows[i]['title'][:115]} || {rows[j]['title'][:115]}")
print("NO, BUT GOOGLE JOINS THEM")
for n in [n for n in np.argsort(np.nan_to_num(best, nan=9)) if same[asked[n]]][:15]: i, j = I[asked[n]], J[asked[n]]; print(f"MISS {best[n]:.2f} [{lang[i]}] {rows[i]['title'][:115]} || {rows[j]['title'][:115]}")
