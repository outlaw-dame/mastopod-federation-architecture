"""Which pairs are one event: our own tools together, what each adds, and decision models on what is left. Prints headlines to read by hand."""
import json, os, re, sys, time, urllib.error, urllib.request
from collections import Counter
from math import log
import numpy as np
folder = sys.argv[1]; load = lambda n: json.load(open(f"{folder}/{n}.json")); rows, links = load("news"), load("links"); posts, accounts = load("posts"), load("accounts")
def vec(k):
    p = sorted((v for i in range(4) for v in load(f"{k}{i}")), key=lambda v: v["index"]); V = np.array([x["vectors"]["clustering"] for x in p], dtype=np.float32); return V / np.linalg.norm(V, axis=1, keepdims=True)
T, X = vec("v"), vec("x"); say = lambda *a: print("RESULT", *a, flush=True)
lang, pub, at = (np.array([r[k] for r in rows]) for k in ("lang", "pub", "at"))
def words(t, l):
    if l == "ja": p = re.sub(r"\W", "", t); return {p[k:k + 2] for k in range(len(p) - 1)}
    return {w.lower() for w in re.findall(r"\w+", t) if len(w) > 3 or w.isdigit() or w.isupper()}
W = [words(r["title"], r["lang"]) for r in rows]; A = [words(r["title"] + " " + r["text"], r["lang"]) for r in rows]
size = Counter(lang); freq = {l: Counter(w for a, k in zip(A, lang) if k == l for w in a) for l in size}; named = Counter(q for f in links for q in f)
rare = lambda w, l: log(size[l] / freq[l][w]) if freq[l][w] else 0
AG = {"reuters": r"\breuters\b", "ap": r"\bassociated press\b|\bAP\b", "afp": r"\bafp\b", "dpa": r"\bdpa\b", "efe": r"\befe\b", "lusa": r"\blusa\b"}
agency = [{a for a, p in AG.items() if re.search(p, r["by"] + " " + r["text"], re.I if a != "ap" else 0)} for r in rows]
names = [{n for n in re.split(r",| and | und | et | y | e |&|/", r["by"].lower()) if len(n.strip().split()) > 1} for r in rows]
pages = posts["pages"]; heard = np.array([bool(p["shared"]) for p in pages]); CROSS = os.environ.get("CROSS") == "1"
# Paper only has articles somebody shared, so only those are tried, as long as there are enough.
if heard.sum() < 500: heard[:] = True; say("too few shared articles: all are tried")
I, J = np.triu_indices(len(rows), 1); k = ((lang[I] != lang[J]) if CROSS else (lang[I] == lang[J])) & (pub[I] != pub[J]) & heard[I] & heard[J]; I, J = I[k], J[k]
say("----", "different languages" if CROSS else "one language", int(heard.sum()), "articles")
t, x = (T[I] * T[J]).sum(1), (X[I] * X[J]).sum(1)
k = (t >= .84) | (x >= .86); I, J, t, x = I[k], J[k], t[k], x[k]; say(len(I), "close enough pairs of different publishers")
F = {"headline by meaning": [t], "description by meaning": [x], "headline words": [], "description words": [], "names (Wikidata)": [], "time": [np.minimum(60, np.abs(at[I] - at[J]) / 3600)], "sections, agency, reporter": []}
def both(B, rate):
    n, r, p = (np.zeros(len(I)) for _ in range(3))
    for m, (i, j) in enumerate(zip(I, J)):
        s = set(B[i]) & set(B[j])
        if s: n[m] = len(s); r[m] = sum(max(rate(w, lang[i]), rate(w, lang[j])) for w in s); p[m] = r[m] / max(1e-9, sum(max(rate(w, lang[i]), rate(w, lang[j])) for w in set(B[i]) | set(B[j])))
    return [n, r, p]
F["headline words"] = both(W, rare) + [np.array([len(W[i] & W[j]) / max(1, len(W[i] | W[j])) for i, j in zip(I, J)])]; F["description words"] = both(A, rare)
nr = lambda q, l: log(len(rows) / named[q]); F["names (Wikidata)"] = both(links, nr) + [np.array([sum(not links[i][q] for q in set(links[i]) & set(links[j])) for i, j in zip(I, J)], float)]
tags = [set(r["tags"]) for r in rows]
F["sections, agency, reporter"] = [np.array([len(B[i] & B[j]) for i, j in zip(I, J)], float) for B in (tags, agency, names)]
tagged = [{accounts["whose"].get(posts["handles"].get(a, ""), a) for a in p["tagged"]} for p in pages]
crowd = [set(p["shared"]) for p in pages]; talk = [set(p["shared"]) | set(p["answered"]) for p in pages]
def few(B, most=max(40, len(rows) // 8)):
    """Whoever shares everything says nothing about a pair."""
    c = Counter(a for b in B for a in b); B = [{a for a in b if c[a] <= most} for b in B]; n = sum(map(bool, B)); return B, lambda a, _: log(1 + n / c[a])
F["tagged accounts"] = both(*few(tagged)); F["tagged accounts"].append(np.array([len(set(tagged[i]) & set(links[j])) + len(set(tagged[j]) & set(links[i])) for i, j in zip(I, J)], float))
alike_ = lambda B: np.array([len(B[i] & B[j]) / max(1, len(B[i]) * len(B[j])) ** .5 for i, j in zip(I, J)])
tie = Counter((min(a, b), max(a, b)) for t_ in posts["threads"] if len(t_) < 30 for a in t_ for b in t_ if a < b)
F["same people share both"] = both(*few(crowd)) + [alike_(crowd)]; F["same people share or discuss both"] = both(*few(talk)) + [alike_(talk), np.array([tie[(min(i, j), max(i, j))] for i, j in zip(I, J)], float)]
own = {tuple(p) for p in accounts["together"]}; kin = np.array([(min(pub[i], pub[j]), max(pub[i], pub[j])) in own for i, j in zip(I, J)])
ACC = ["tagged accounts", "same people share both", "same people share or discuss both"]
if CROSS: live = ((F["names (Wikidata)"][0] >= 2) & (F["names (Wikidata)"][0] > F["names (Wikidata)"][3]) & (t >= .88)) | ((F["names (Wikidata)"][0] >= 1) & (t >= .92))
else: live = (t >= .94) & (F["headline words"][0] >= 2) & (F["headline words"][3] >= .2)
# A first guess picks what to ask about; the pairs left out are asked about at random, and count for all of their kind.
guess = (t - .9) / .03 + (x - .9) / .03 + F["description words"][2] * 12 + F["names (Wikidata)"][1] * .15 - F["time"][0] / 30 + np.minimum(3, F["same people share or discuss both"][1] * .3) + np.minimum(2, F["tagged accounts"][1] * .2)
order = np.argsort(-guess); rng = np.random.default_rng(5); TOP, REST = int(os.environ.get("TOP", 3000)), int(os.environ.get("REST", 500))
rest = rng.permutation(order[TOP:])[:REST]; asked = np.r_[order[:TOP], rest]; weight = np.r_[np.ones(min(TOP, len(order))), np.full(len(rest), max(0, len(order) - TOP) / max(1, len(rest)))]
Q = "Do articles {a} and {b} report the same news event? Yes only if both are about the same thing that happened. No if they only share a topic, person, team, war or place, or report different developments."
def item(n, r): return f"Article {n} ({r['pub']}, {time.strftime('%d %b %H:%M', time.gmtime(r['at']))} UTC): {r['title'][:220]}" + (f"\n{r['text'][:220]}" if r["text"] else "")
KEY = os.environ["GEMINI_API_KEY"].strip(); used = 0
def gemini(pairs, model, n=10):
    """Several pairs in a question, as the free allowance counts words and not pairs."""
    global used; out = np.full(len(pairs), np.nan); problems = Counter(); start = time.time(); spent = 0
    for s in range(0, len(pairs), n):
        part = pairs[s:s + n]; text = "\n\n".join(f"{item(2 * m + 1, rows[I[p]])}\n{item(2 * m + 2, rows[J[p]])}" for m, p in enumerate(part))
        body = dict(model=model, input=text, questions={f"p{m}": dict(type="noul", instructions=Q.format(a=2 * m + 1, b=2 * m + 2)) for m in range(len(part))})
        for attempt in range(5):
            try:
                r = urllib.request.Request("https://generativelanguage.googleapis.com/v1beta/decisions", json.dumps(body).encode(), {"content-type": "application/json", "x-goog-api-key": KEY, "user-agent": "event-trial/1.0"})
                a = json.load(urllib.request.urlopen(r, timeout=90)); c = a["usage"]["total_input_tokens"]; used += c; spent += c
                for m in range(len(part)): out[s + m] = a["answers"][f"p{m}"]["noul"]
                break
            except urllib.error.HTTPError as e:
                problems[e.code] += 1; why = e.read().decode("utf8", "replace")
                if problems[e.code] == 1: print("gemini", e.code, re.sub(r"[A-Za-z0-9_-]{30,}", "…", why)[:500], flush=True)
                if e.code in (400, 401, 403, 404): break
                time.sleep(20)
            except Exception as e: problems[type(e).__name__] += 1; time.sleep(5)
        time.sleep(max(0, start + spent / 45000 * 60 - time.time()))  # under 50,000 a minute
        if problems[400] + problems[403] + problems[404] > 3: break
    say(model, int((~np.isnan(out)).sum()), "of", len(pairs), f"pairs, {spent} tokens, {time.time()-start:.0f} s, problems {dict(problems)}"); return out
G = gemini(asked, "gemini-decision-2"); ok = ~np.isnan(G); asked, weight, G = asked[ok], weight[ok], G[ok]
assert len(asked) > 300, "too few answers"
y = G >= .5; total = (weight * y).sum(); say(f"one event, as Gemini says: {int(y.sum())} asked pairs, about {total:.0f} of all; unsure (.2 to .8): {int(((G > .2) & (G < .8)).sum())}")
L = live[asked]; say(f"rule today: finds {(weight*(L&y)).sum()/total:.1%}, right {(weight*(L&y)).sum()/max(1,(weight*L).sum()):.1%}")
# Pairs of one story stay together, so that nothing is tried on a story it was learned from.
parent = list(range(len(rows)))
def root(a):
    while parent[a] != a: parent[a] = parent[parent[a]]; a = parent[a]
    return a
for p, v in zip(asked, G):
    if v >= .5: parent[root(I[p])] = root(J[p])
group = np.array([min(root(I[p]), root(J[p])) for p in asked])
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
def learn(keys, kind="trees"):
    Z = np.column_stack([c[asked] for q in keys for c in F[q]]); out = np.zeros(len(asked))
    for a, b in GroupKFold(8).split(Z, y, group):
        m = HistGradientBoostingClassifier(max_iter=150, learning_rate=.06, max_leaf_nodes=8, min_samples_leaf=15, l2_regularization=2, random_state=1) if kind == "trees" else make_pipeline(StandardScaler(), LogisticRegression(C=.3, max_iter=2000))
        m.fit(Z[a], y[a]); out[b] = m.predict_proba(Z[b])[:, 1]
    return out
def finds(s, goal):
    o = np.argsort(-s); r, f = np.cumsum((weight * y)[o]), np.cumsum((weight * ~y)[o]); good = np.where((r / (r + f) >= goal) & (np.arange(len(o)) >= 20))[0]
    return (r[good[-1]] / total, s[o[good[-1]]]) if len(good) else (0, 1)
line = lambda n, s: say(f"  {n:58}" + "  ".join(f"at {g:.0%} right finds {finds(s, g)[0]:.0%}" for g in (.98, .95, .9)))
for q in ACC[1:]:
    v = F[q][3][asked]; edges = np.quantile(v[v > 0], [.5, .8, .95]) if (v > 0).sum() > 40 else []
    for lo, hi in zip([1e-9, *edges], [*edges, 9]): z = (v >= lo) & (v < hi); say(f"    {q}, overlap {lo:.3f} to {hi:.3f}: {int(z.sum())} pairs, {(weight*(z&y)).sum()/max(1e-9,(weight*z).sum()):.0%} one event")
for q in ACC: z = F[q][0][asked] > 0; say(f"  {q}: in {int(z.sum())} asked pairs, {(weight*(z&y)).sum()/max(1,(weight*z).sum()):.0%} of them one event (of all asked {(weight*y).sum()/weight.sum():.0%}); in {(weight*(z&y)).sum()/total:.0%} of the pairs that are one event")
z = kin[asked]; say(f"  publishers that belong together: {int((z&y).sum())} of {int(y.sum())} pairs that are one event")
every = list(F); base = [q for q in every if q not in ACC]
line("headline by meaning and words", learn([every[0], "headline words"])); line("ALL WITHOUT ACCOUNTS", learn(base)); 
for q in ACC: line("all and " + q, learn(base + [q]))
ours = learn(every); line("ALL WITH ACCOUNTS", ours); line("all with accounts, simpler model", learn(every, "line")); line("all without accounts, simpler model", learn(base, "line"))
line("all but names (Wikidata)", learn([q for q in every if q != "names (Wikidata)"]))
# Is the gain more than chance? Stories drawn again, 300 times.
A_, B_ = learn(base), ours; names_ = np.unique(group); where = {g: np.where(group == g)[0] for g in names_}; gain = []
for _ in range(300):
    d = np.concatenate([where[g] for g in rng.choice(names_, len(names_))]); w, v = weight[d], y[d]; got = []
    for S in (A_, B_):
        o = np.argsort(-S[d]); a_, f_ = np.cumsum((w * v)[o]), np.cumsum((w * ~v)[o]); g = np.where((a_ / (a_ + f_) >= .95) & (np.arange(len(o)) >= 20))[0]; got.append(a_[g[-1]] / max(1, (w * v).sum()) if len(g) else 0)
    gain.append(got[1] - got[0])
say(f"  accounts add at 95% right: {np.mean(gain):+.1%}, between {np.percentile(gain, 5):+.1%} and {np.percentile(gain, 95):+.1%} in nine of ten draws")
np.savez(f"{folder}/pairs{int(CROSS)}.npz", asked=asked, weight=weight, G=G, ours=ours)
