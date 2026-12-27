"""Does knowing which Wikidata items headlines name find more pairs about one event, at the same few mistakes?"""
import json, random, re, sys
from collections import Counter
from math import log
import numpy as np

folder = sys.argv[1]
load = lambda name: json.load(open(f"{folder}/{name}.json"))
rows, linked, items = load("news"), load("names"), load("items")
def vectors(prefix, prompt):
    parts = sorted((v for i in range(4) for v in load(f"{prefix}{i}")), key=lambda v: v["index"])
    v = np.array([p["vectors"][prompt] for p in parts], dtype=np.float32)
    return v / np.linalg.norm(v, axis=1, keepdims=True)
V, S, D = vectors("v", "clustering"), vectors("v", "similarity"), vectors("d", "similarity")
lang = np.array([r["lang"] for r in rows]); story = np.array([r["story"] for r in rows])

# Which item a name means: the best known one, or that and how well its description fits the headline.
known, fitting, other = [], [], []
for n, found in enumerate(linked):
    a, b = {}, {}
    for f in found:
        if not f["items"]: a[f["name"].lower()] = b[f["name"].lower()] = f["name"].lower(); continue
        fit = [float(S[n] @ D[p]) for _, _, p in f["items"]]
        first, best = f["items"][0], max(range(len(fit)), key=lambda k: log(1 + f["items"][k][1]) + 12 * fit[k])
        a[f["name"].lower()], b[f["name"].lower()] = first[0], f["items"][best][0]
        if best: other.append((n, f["name"], items[first[2]]["title"], items[f["items"][best][2]]["title"]))
    known.append(a); fitting.append(b)
title = {i["item"]: i["title"] for i in items}
random.seed(2)
sample = random.sample([(n, name, q) for n, b in enumerate(fitting) for name, q in b.items() if q in title], 90)
print("LINKS to judge by hand")
for n, name, q in sample: print(f"  [{lang[n]}] {rows[n]['title'][:100]} | {name} -> {q} {title[q][:80]}")
print(len(other), "names where the description changed the choice")
for n, name, a, b in random.sample(other, min(40, len(other))): print(f"  [{lang[n]}] {rows[n]['title'][:90]} | {name}: {a[:55]} => {b[:55]}")

def words(text, language):
    if language == "ja":
        plain = re.sub(r"\W", "", text); return {plain[k:k + 2] for k in range(len(plain) - 1)}
    return {w.lower() for w in re.findall(r"\w+", text) if len(w) > 3 or w.isdigit() or w.isupper()}
bags = {"words": [words(r["title"], r["lang"]) for r in rows], "names": [set(a) for a in known], "known": [set(a.values()) for a in known], "fitting": [set(b.values()) for b in fitting]}
I, J = np.triu_indices(len(rows), 1)
outlet = np.array([r["outlet"] for r in rows]); keep = outlet[I] != outlet[J]; I, J = I[keep], J[keep]
one = lang[I] == lang[J]; X1, X2 = I[~one], J[~one]; I, J = I[one], J[one]
same = story[I] == story[J]; score = (V[I] * V[J]).sum(1)
size = Counter(lang)
feature = {}
for kind, bag in bags.items():
    often = {l: Counter(x for b, k in zip(bag, lang) if k == l for x in b) for l in set(lang)}
    w = {l: {x: log(size[l] / c) for x, c in often[l].items()} for l in often}
    n, rare, part = np.zeros(len(I)), np.zeros(len(I)), np.zeros(len(I))
    for k, (i, j) in enumerate(zip(I, J)):
        both = bag[i] & bag[j]
        if both:
            ws = w[lang[i]]; n[k] = len(both); rare[k] = sum(ws[x] for x in both)
            part[k] = rare[k] / (sum(ws[x] for x in bag[i] | bag[j]) or 1)
    feature[kind] = (n, rare, part)
print(f"{len(rows)} headlines, {same.sum()} pairs of one story, {(~same).sum()} of two")
def line(name, hit): print(f"{name:52} right {(hit & same).sum():5} ({(hit & same).sum() / same.sum():.1%}) wrong {(hit & ~same).sum():3} precision {(hit & same).sum() / max(1, hit.sum()):.1%}")
line("LIVE RULE .94 and 2 words", (score >= .94) & (feature["words"][0] >= 2))
for kind in ("names", "known", "fitting"):
    for need in (1, 2, 3): line(f"{need}+ same {kind}", feature[kind][0] >= need)
    for cut, need in ((.90, 2), (.88, 2), (.86, 2), (.92, 1), (.90, 3), (.86, 3)): line(f".{round(cut * 100)} and {need}+ {kind}", (score >= cut) & (feature[kind][0] >= need))
    for cut, r in ((.92, 5), (.90, 6), (.88, 7), (.86, 8), (.84, 10)): line(f".{round(cut * 100)} and rare {kind} {r}", (score >= cut) & (feature[kind][1] >= r))
    live = (score >= .94) & (feature["words"][0] >= 2)
    for cut, r in ((.92, 5), (.90, 6), (.88, 7), (.88, 9)): line(f"live rule, or .{round(cut * 100)} and rare {kind} {r}", live | ((score >= cut) & (feature[kind][1] >= r)))

# Learned on a random half of the stories, tried on the other half, twenty times.
def table(kinds): return np.stack([score, *(np.minimum(f, top) for k in kinds for f, top in zip(feature[k], (5, 25, 1)))], 1)
sets = {"meaning and words": ["words"], "+ names": ["words", "names"], "+ best known item": ["words", "known"], "+ fitting item": ["words", "fitting"], "+ names and item": ["words", "names", "fitting"]}
near = score >= np.quantile(score[same], .02)   # far pairs are never of one story; leaving them out keeps this quick
result = {name: [] for name in sets}
for turn in range(20):
    half = np.random.default_rng(turn).random(story.max() + 1) < .5
    learn, tried = half[story[I]] & half[story[J]] & near, ~half[story[I]] & ~half[story[J]]
    for name, kinds in sets.items():
        X = table(kinds); m, d = X[learn].mean(0), X[learn].std(0) + 1e-9; X = np.c_[(X - m) / d, np.ones(len(X))]
        w = np.zeros(X.shape[1]); A, y = X[learn], same[learn]
        for _ in range(12):
            p = 1 / (1 + np.exp(-A @ w)); w += np.linalg.solve((A * (p * (1 - p))[:, None]).T @ A + 1e-3 * np.eye(len(w)), A.T @ (y - p) - 1e-3 * w)
        s, t = np.where(near[tried], X[tried] @ w, -99), same[tried]; order = np.argsort(-s); precision = np.cumsum(t[order]) / np.arange(1, len(order) + 1)
        result[name].append([t[order[:(np.nonzero(precision >= target)[0][-1] + 1)]].sum() / t.sum() if (precision >= target).any() else 0 for target in (.95, .98, .99)])
base = np.array(result["meaning and words"])
for name, found in result.items():
    found = np.array(found); print(f"LEARNED {name:22} finds at 95/98/99% right:", np.round(found.mean(0), 3), "better than words in", (found > base).sum(0), "of 20")
print("each language, live rule vs .90 and rare fitting 6:", {l: [int(((lang[I] == l) & same).sum())] + [f"{(h & same & (lang[I] == l)).sum()}/{(h & ~same & (lang[I] == l)).sum()}" for h in ((score >= .94) & (feature["words"][0] >= 2), (score >= .9) & (feature["fitting"][1] >= 6))] for l in sorted(set(lang))})
wrong = [k for k in np.argsort(-score) if not same[k] and feature["fitting"][1][k] >= 6 and score[k] >= .88][:20]
print("WRONG by the item rule")
for k in wrong: print(f"  {score[k]:.3f} {rows[I[k]]['title'][:95]} || {rows[J[k]]['title'][:95]}")

# Across languages nobody grouped them for us: the pairs an item rule would join, to judge by hand.
bag = bags["fitting"]; often = Counter(x for b in bag for x in b); far = (V[X1] * V[X2]).sum(1)
rare = np.array([sum(log(len(rows) / often[x]) for x in bag[i] & bag[j] if x in title) for i, j in zip(X1, X2)])
print("ACROSS LANGUAGES", {f"{c} and rare {r}": int(((far >= c) & (rare >= r)).sum()) for c in (.82, .86, .9) for r in (4, 6, 9)}, "close without any shared item", {c: int(((far >= c) & (rare == 0)).sum()) for c in (.86, .9, .94)})
for low, high in ((.9, 2), (.86, .9), (.82, .86)):
    picked = [k for k in np.nonzero((far >= low) & (far < high) & (rare >= 6))[0]]; random.seed(3)
    print(f"  from {low}:")
    for k in random.sample(picked, min(30, len(picked))): print(f"  {far[k]:.3f} {rare[k]:.0f} [{lang[X1[k]]}] {rows[X1[k]]['title'][:95]} || [{lang[X2[k]]}] {rows[X2[k]]['title'][:95]}")
