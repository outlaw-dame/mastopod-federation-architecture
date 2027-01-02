"""Which pairs are one event: our own tools together, what each adds, and decision models on what is left. Prints headlines to read by hand."""
import json, os, re, sys, time, urllib.error, urllib.request
from collections import Counter
from math import log
import numpy as np
folder = sys.argv[1]; load = lambda n: json.load(open(f"{folder}/{n}.json")); rows, links = load("news"), load("links")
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
I, J = np.triu_indices(len(rows), 1); k = (lang[I] == lang[J]) & (pub[I] != pub[J]); I, J = I[k], J[k]
t, x = (T[I] * T[J]).sum(1), (X[I] * X[J]).sum(1)
k = (t >= .84) | (x >= .86); I, J, t, x = I[k], J[k], t[k], x[k]; say(len(I), "close enough pairs of different publishers")
F = {"headline by meaning": [t], "description by meaning": [x], "headline words": [], "description words": [], "names (Wikidata)": [], "time": [np.minimum(60, np.abs(at[I] - at[J]) / 3600)], "sections, agency, reporter": []}
def both(B, rate):
    n, r, p = (np.zeros(len(I)) for _ in range(3))
    for m, (i, j) in enumerate(zip(I, J)):
        s = set(B[i]) & set(B[j])
        if s: n[m] = len(s); r[m] = sum(rate(w, lang[i]) for w in s); p[m] = r[m] / max(1e-9, sum(rate(w, lang[i]) for w in set(B[i]) | set(B[j])))
    return [n, r, p]
F["headline words"] = both(W, rare) + [np.array([len(W[i] & W[j]) / max(1, len(W[i] | W[j])) for i, j in zip(I, J)])]; F["description words"] = both(A, rare)
nr = lambda q, l: log(len(rows) / named[q]); F["names (Wikidata)"] = both(links, nr) + [np.array([sum(not links[i][q] for q in set(links[i]) & set(links[j])) for i, j in zip(I, J)], float)]
tags = [set(r["tags"]) for r in rows]
F["sections, agency, reporter"] = [np.array([len(B[i] & B[j]) for i, j in zip(I, J)], float) for B in (tags, agency, names)]
live = (t >= .94) & (F["headline words"][0] >= 2) & (F["headline words"][3] >= .2)
# A first guess picks what to ask about; the pairs left out are asked about at random, and count for all of their kind.
guess = (t - .9) / .03 + (x - .9) / .03 + F["description words"][2] * 12 + F["names (Wikidata)"][1] * .15 - F["time"][0] / 30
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
every = list(F); line("headline by meaning alone", t[asked]); line("headline by meaning and words", learn(every[:1] + ["headline words"]))
for q in every[1:]: line("headline by meaning and words, and " + q, learn(list(dict.fromkeys([every[0], "headline words", q]))))
ours = learn(every); line("ALL OUR TOOLS", ours); line("all our tools, simpler model", learn(every, "line"))
for q in every: line("all but " + q, learn([e for e in every if e != q]))
np.savez(f"{folder}/pairs.npz", asked=asked, weight=weight, G=G, ours=ours)
# To judge by hand: read these first, then the answers below them.
cut = finds(ours, .98)[1]; kinds = {"both yes": y & (ours >= cut), "only Gemini": y & (ours < cut), "only ours": ~y & (ours >= cut), "unsure": (G > .25) & (G < .75), "near no": ~y & (ours > .2) & (ours < cut)}
pick = [(q, p) for q, m in kinds.items() for p in rng.permutation(np.where(m)[0])[:26]]; pick = [pick[i] for i in rng.permutation(len(pick))]
for n, (q, p) in enumerate(pick): a, b = rows[I[asked[p]]], rows[J[asked[p]]]; print(f"BLIND {n} [{a['lang']}] {abs(a['at']-b['at'])/3600:.0f}h {a['pub']}: {a['title'][:120]} ~ {a['text'][:90]} || {b['pub']}: {b['title'][:120]} ~ {b['text'][:90]}")
print("ANSWERS " + " ".join(f"{n}:{q.replace(' ', '_')}:{G[p]:.2f}:{ours[p]:.2f}" for n, (q, p) in enumerate(pick)))
for q, m in kinds.items(): print("SIZE", q, int(m.sum()), f"{(weight*m).sum():.0f}")
