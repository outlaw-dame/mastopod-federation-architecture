"""Which rule keeps wrong pairs rare: chosen on half of the stories, tried on the other half, many times."""
import itertools, json, re, sys
from collections import Counter
from math import log
import numpy as np
folder = sys.argv[1]
load = lambda name: json.load(open(f"{folder}/{name}.json"))
rows, linked, items = load("news"), load("names"), load("items")
parts = sorted((v for i in range(4) for v in load(f"v{i}")), key=lambda v: v["index"])
V = np.array([p["vectors"]["clustering"] for p in parts], dtype=np.float32); V /= np.linalg.norm(V, axis=1, keepdims=True)
lang = np.array([r["lang"] for r in rows]); story = np.array([r["story"] for r in rows]); outlet = np.array([r["outlet"] for r in rows])
label = {i["item"]: i["title"].split(":")[0] for i in items}
def words(text, language):
    if language == "ja":
        plain = re.sub(r"\W", "", text); return {plain[k:k + 2] for k in range(len(plain) - 1)}
    return {w.lower() for w in re.findall(r"\w+", text) if len(w) > 3 or w.isdigit() or w.isupper()}
W = [words(r["title"], r["lang"]) for r in rows]
N = [{(f["items"][0][0] if f["items"] else f["name"].lower()) for f in found} for found in linked]
I, J = np.triu_indices(len(rows), 1); keep = outlet[I] != outlet[J]; I, J = I[keep], J[keep]
one = lang[I] == lang[J]; A, B = I[~one], J[~one]; I, J = I[one], J[one]
score, same = (V[I] * V[J]).sum(1), story[I] == story[J]
near = score >= .86; total = same.sum()
def common(bag, X, Y, by_language=True):
    group = lang if by_language else np.array(["all"] * len(rows)); size = Counter(group)
    often = {l: Counter(x for b, k in zip(bag, group) if k == l for x in b) for l in set(group)}
    n, rare, part = np.zeros(len(X)), np.zeros(len(X)), np.zeros(len(X))
    for k, (i, j) in enumerate(zip(X, Y)):
        both = bag[i] & bag[j]
        if both:
            w = lambda x: log(size[group[i]] / often[group[i]][x])
            n[k], rare[k] = len(both), sum(map(w, both)); part[k] = rare[k] / (sum(map(w, bag[i] | bag[j])) or 1)
    return n, rare, part
I, J, score, same = I[near], J[near], score[near], same[near]
wn, wr, wp = common(W, I, J); nn, nr, _ = common(N, I, J)
def say(name, hit): print(f"{name:60} right {(hit & same).sum():5} ({(hit & same).sum() / total:.1%}) wrong {(hit & ~same).sum():3} precision {(hit & same).sum() / max(1, hit.sum()):.1%}")
live = (score >= .94) & (wn >= 2)
# Needs no counts over other headlines: the shared words as a share of all, and of the shorter headline's.
jac = np.array([len(W[i] & W[j]) / max(1, len(W[i] | W[j])) for i, j in zip(I, J)])
least = np.array([len(W[i] & W[j]) / max(1, min(len(W[i]), len(W[j]))) for i, j in zip(I, J)])
print(len(rows), "headlines,", total, "pairs of one story"); say("LIVE", live)
for cut in (.93, .94, .95):
    for p in (.12, .16, .2, .25, .3): say(f".{round(cut * 100)}, 2 words, words shared of all {p}", (score >= cut) & (wn >= 2) & (jac >= p))
    for p in (.25, .3, .35, .4, .5): say(f".{round(cut * 100)}, 2 words, shared of the shorter {p}", (score >= cut) & (wn >= 2) & (least >= p))
for a, b in ((.94, .2), (.94, .25), (.93, .25), (.94, .3)): say(f".{round(a * 100)} and {b}, or .97 and .1", (wn >= 2) & (((score >= a) & (jac >= b)) | ((score >= .97) & (jac >= .1))))
grid = [(c, w, p) for c in np.arange(.9, .975, .01) for w in (2, 3, 4) for p in (0, .1, .12, .14, .16, .18, .2, .22, .25, .3)]
H = np.array([(score >= c) & (wn >= w) & (jac >= p) for c, w, p in grid])
for goal in (.98, .99):
    found, right, picks = [], [], Counter()
    for turn in range(40):
        half = np.random.default_rng(turn).random(story.max() + 1) < .5
        learn, tried = half[story[I]] & half[story[J]], ~half[story[I]] & ~half[story[J]]
        good, bad = (H & (learn & same)).sum(1), (H & (learn & ~same)).sum(1)
        g = int(np.where(good / np.maximum(1, good + bad) >= goal, good, -1).argmax()); h = H[g] & tried; picks[grid[g]] += 1
        found.append((h & same).sum() / sum(c * (c - 1) / 2 for q, c in Counter(story).items() if not half[q])); right.append((h & same).sum() / max(1, h.sum()))
    print(f"CHOSEN for {goal:.0%}: unseen stories {np.mean(right):.1%} right (worst {np.min(right):.1%}), finds {np.mean(found):.1%}", [(tuple(round(float(x), 2) for x in g), n) for g, n in picks.most_common(4)])
rule = (score >= .94) & (wn >= 2) & (jac >= .2)
print("each language at .94 and .2:", {str(l): f"{(rule & same & (lang[I] == l)).sum()} right {(rule & ~same & (lang[I] == l)).sum()} wrong" for l in sorted(set(lang))})
print("STILL WRONG at .94 and .2")
for k in np.argsort(-score):
    if rule[k] and not same[k]: print(f"  {score[k]:.3f} {jac[k]:.2f} [{lang[I[k]]}] {rows[I[k]]['title'][:100]} || {rows[J[k]]['title'][:100]}")
