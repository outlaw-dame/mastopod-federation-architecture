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
print(len(rows), "headlines,", total, "pairs of one story"); say("LIVE", live)
for cut in (.95, .96, .97): say(f"LIVE at {cut}", (score >= cut) & (wn >= 2))
for p in (.1, .15, .2, .25, .3): say(f"LIVE and words overlap {p}", live & (wp >= p))
for r in (4, 6, 8): say(f"LIVE and shared names rarity {r}", live & (nr >= r))
for r in (6, 8, 10, 12, 15): say(f"LIVE and shared words rarity {r}", live & (wr >= r))
# meaning, overlap of words, rarity of shared words, rarity of shared names or items; one way without names, one with
grid = [(c, p, r, 0) for c in np.arange(.88, .975, .01) for p in (0, .08, .12, .16, .2, .25, .3) for r in (0, 6, 8, 10, 12, 15)]
withn = grid + [(c, p, r, q) for c, p, r, _ in grid for q in (3, 4, 5, 7)]
hits = {g: (score >= g[0]) & (wp >= g[1]) & (wr >= g[2]) & (nr >= g[3]) & (wn >= 2) for g in withn}
H = np.array([hits[g] for g in withn])
for goal in (.98, .99):
    for name, count in (("words", len(grid)), ("words and names", len(withn))):
        found, right, picks = [], [], Counter()
        for turn in range(30):
            half = np.random.default_rng(turn).random(story.max() + 1) < .5
            learn, tried = half[story[I]] & half[story[J]], ~half[story[I]] & ~half[story[J]]
            good, bad = (H[:count] & (learn & same)).sum(1), (H[:count] & (learn & ~same)).sum(1)
            ok = np.where(good / np.maximum(1, good + bad) >= goal, good, -1); g = int(ok.argmax()); h = H[g] & tried; picks[withn[g]] += 1
            every = sum(c * (c - 1) / 2 for s, c in Counter(story).items() if not half[s])
            found.append((h & same).sum() / every); right.append((h & same).sum() / max(1, h.sum()))
        print(f"CHOSEN for {goal:.0%} on {name}: unseen stories {np.mean(right):.1%} right (worst {np.min(right):.1%}), finds about {np.mean(found):.1%};", [tuple(round(float(x), 2) for x in g) for g, _ in picks.most_common(3)])
wrong = [k for k in np.argsort(-score) if live[k] and not same[k]]
print("WRONG BY THE LIVE RULE", len(wrong), dict(Counter(lang[I[k]] for k in wrong)))
for k in wrong[:90]: print(f"  {score[k]:.3f} {wp[k]:.2f} {wr[k]:.0f} {nr[k]:.0f} [{lang[I[k]]}] {rows[I[k]]['title'][:100]} || {rows[J[k]]['title'][:100]}")
# Across languages: two shared things, neither too common
far = (V[A] * V[B]).sum(1); k9 = far >= .88; A, B, far = A[k9], B[k9], far[k9]
an, ar, ap = common([{q for q in b if q in label} for b in N], A, B, False)
print("ACROSS", {(c, r): int(((far >= c) & (ar >= r)).sum()) for c in (.88, .9, .92) for r in (5, 7, 9, 11)})
for name, hit in ((".92 and rarity 4", (far >= .92) & (ar >= 4)), (".90 and rarity 7, not above", (far >= .9) & (ar >= 7) & ~((far >= .92) & (ar >= 4))), (".88 to .90 and rarity 10", (far < .9) & (ar >= 10))):
    picked = np.nonzero(hit)[0]; print(name, len(picked)); np.random.default_rng(1).shuffle(picked)
    for k in picked[:45]: print(f"  {far[k]:.3f} {ar[k]:.0f} [{lang[A[k]]}] {rows[A[k]]['title'][:90]} || [{lang[B[k]]}] {rows[B[k]]['title'][:90]} | {', '.join(label[q] for q in N[A[k]] & N[B[k]] if q in label)[:50]}")
