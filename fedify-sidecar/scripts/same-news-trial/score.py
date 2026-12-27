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
random.seed(4)
# Links sure enough to show a reader, by a rule set before looking: a name of several words (or 4+ letters in Japanese), and one item far better known than the next.
def sure(n, f):
    many = len(f["name"].split()) > 1 or (lang[n] == "ja" and len(f["name"]) > 3)
    return bool(f["items"]) and many and (len(f["items"]) == 1 or f["items"][0][1] >= 3 * f["items"][1][1])
every = [(n, f) for n, found in enumerate(linked) for f in found]
shown = [(n, f) for n, f in every if sure(n, f)]
print(len(every), "names,", sum(bool(f["items"]) for _, f in every), "linked,", len(shown), "sure;", len({n for n, _ in shown}), "of", len(rows), "headlines have a sure one")
print("SURE LINKS to judge by hand")
for n, f in random.sample(shown, min(100, len(shown))): print(f"  [{lang[n]}] {rows[n]['title'][:100]} | {f['name']} -> {items[f['items'][0][2]]['title'][:85]}")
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

# Set before looking, after the first run: articles that share an item which isn't a country, and are .90 alike.
country = {i["item"] for i in items if i["country"]}
own = [{q for q in b.values() if q in title and q not in country} for b in fitting]
shares = lambda A, B: np.array([len(own[i] & own[j]) for i, j in zip(A, B)])
here = shares(I, J); live = (score >= .94) & (feature["words"][0] >= 2)
print("SAME LANGUAGE, with an item that isn't a country")
for cut in (.94, .92, .90): line(f"live rule, or .{round(cut * 100)} and such an item", live | ((score >= cut) & (here >= 1)))
for cut in (.92, .90, .88): line(f"live rule, or .{round(cut * 100)} and two such items", live | ((score >= cut) & (here >= 2)))
far, there = (V[X1] * V[X2]).sum(1), shares(X1, X2)
print("ACROSS LANGUAGES", {c: (int(((far >= c) & (there >= 1)).sum()), int(((far >= c) & (there >= 2)).sum())) for c in (.92, .9, .88, .86)}, "without one", {c: int(((far >= c) & (there == 0)).sum()) for c in (.92, .9, .88)})
def show(name, hit, most):
    picked = [int(k) for k in np.nonzero(hit)[0]]; random.seed(5)
    print(f"{name}: {len(picked)}")
    for k in random.sample(picked, min(most, len(picked))): print(f"  {far[k]:.3f} [{lang[X1[k]]}] {rows[X1[k]]['title'][:95]} || [{lang[X2[k]]}] {rows[X2[k]]['title'][:95]} | {', '.join(title[q].split(':')[0] for q in own[X1[k]] & own[X2[k]])[:50]}")
show("ACROSS .90 with an item", (far >= .9) & (there >= 1), 70)
show("ACROSS .90 without", (far >= .9) & (there == 0), 25)
show("ACROSS .88 to .90 with an item", (far >= .88) & (far < .9) & (there >= 1), 40)
