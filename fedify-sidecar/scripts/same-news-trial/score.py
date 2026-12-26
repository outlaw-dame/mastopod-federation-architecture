"""How many wrong pairs each line lets through, and how many right ones it finds."""
import json, re, sys
import numpy as np

folder = sys.argv[1]
rows = json.load(open(f"{folder}/news.json"))
parts = sorted((v for i in range(4) for v in json.load(open(f"{folder}/v{i}.json"))), key=lambda v: v["index"])
story = np.array([r["story"] for r in rows]); lang = np.array([r["lang"] for r in rows])
I, J = np.triu_indices(len(rows), 1)
keep = (lang[I] == lang[J]) & np.array([rows[i]["outlet"] != rows[j]["outlet"] for i, j in zip(I, J)])
I, J = I[keep], J[keep]
same = story[I] == story[J]
print(f"{same.sum()} pairs of one story, {(~same).sum()} of two")

def names(title, language):
    """What tells one event from another: names, numbers and long words (letter pairs where words aren't spaced)."""
    if language == "ja":
        plain = re.sub(r"\W", "", title); return {plain[k:k + 2] for k in range(len(plain) - 1)}
    return {w.lower() for w in re.findall(r"\w+", title) if len(w) > 3 or w.isdigit() or w.isupper()}
bags = [names(r["title"], r["lang"]) for r in rows]
shared = np.array([len(bags[i] & bags[j]) for i, j in zip(I, J)])
# Rare words count for more.
from collections import Counter
from math import log
seen = {l: Counter(w for b, r in zip(bags, rows) if r["lang"] == l for w in b) for l in set(lang)}
size = Counter(lang)
def weight(l, w): return log(size[l] / seen[l][w])
def overlap(i, j):
    l = rows[i]["lang"]; total = sum(weight(l, w) for w in bags[i] | bags[j])
    return sum(weight(l, w) for w in bags[i] & bags[j]) / total if total else 0
over = np.array([overlap(i, j) for i, j in zip(I, J)])

linked = json.load(open(f"{folder}/names.json"))
def common(kind):
    bag = [set(r[kind]) for r in linked]
    often = {l: Counter(x for b, r in zip(bag, rows) if r["lang"] == l for x in b) for l in set(lang)}
    n = np.array([len(bag[i] & bag[j]) for i, j in zip(I, J)])
    rare = np.array([sum(log(size[lang[i]] / often[lang[i]][x]) for x in bag[i] & bag[j]) for i, j in zip(I, J)])
    return n, rare
names_n, _ = common("names"); items_n, items_rare = common("items")
def report(name, score, cuts, also=None):
    for cut in cuts:
        hit = score >= cut
        if also is not None: hit &= also
        right, wrong = (hit & same).sum(), (hit & ~same).sum()
        print(f"{name:34} {cut:.2f}  right {right:5} ({right / same.sum():.0%})  wrong {wrong:4}  precision {right / max(1, right + wrong):.1%}")
for need in (1, 2, 3): report(f"{need}+ same names", names_n, [need]); report(f"{need}+ same Wikidata items", items_n, [need])
report("rarity of shared items", items_rare, [4, 6, 8, 10, 12])
report("words alone", over, [.15, .2, .25, .3, .4])
for prompt in parts[0]["vectors"]:
    v = np.array([p["vectors"][prompt] for p in parts], dtype=np.float32); v /= np.linalg.norm(v, axis=1, keepdims=True)
    score = (v[I] * v[J]).sum(1)
    order = np.argsort(-score); precision = np.cumsum(same[order]) / np.arange(1, len(order) + 1)
    for target in (.9, .95, .98, .99):
        good = np.nonzero(precision >= target)[0]
        k = good[-1] if len(good) else 0
        print(f"{prompt}: {target:.0%} right from {score[order[k]]:.3f}, finds {same[order[:k + 1]].sum() / same.sum():.0%}")
    span = np.quantile(score[same], [.2, .35, .5, .65, .8])
    report(prompt, score, span)
    report(prompt + " + 1 shared", score, span, shared >= 1)
    report(prompt + " + 2 shared", score, span, shared >= 2)
    report(prompt + " + 1 item", score, span, items_n >= 1)
    report(prompt + " + 2 items", score, span, items_n >= 2)
    report(prompt + " + rare items 4", score, span, items_rare >= 4)
    # Everything together, learned on half the stories and tried on the other half.
    X = np.stack([score, over, np.minimum(items_n, 4), items_rare, np.minimum(names_n, 4), np.minimum(shared, 5)], 1); X = (X - X.mean(0)) / X.std(0); X = np.c_[X, np.ones(len(X))]
    a, b = story[I] % 2, story[J] % 2
    learn, tried = (a == 0) & (b == 0), (a == 1) & (b == 1)
    w = np.zeros(X.shape[1])
    for _ in range(3000):
        p = 1 / (1 + np.exp(-X[learn] @ w)); w -= .5 * (X[learn].T @ (p - same[learn]) / learn.sum() + 1e-5 * w)
    s, y = X[tried] @ w, same[tried]; order = np.argsort(-s); precision = np.cumsum(y[order]) / np.arange(1, len(order) + 1)
    for target in (.9, .95, .98, .99):
        good = np.nonzero(precision >= target)[0]; k = good[-1] if len(good) else 0
        print(f"{prompt}, everything together, unseen stories: {target:.0%} right finds {y[order[:k + 1]].sum() / y.sum():.0%}")
    print("  weights", np.round(w, 2))
    report(prompt + " + overlap .08", score, span, over >= .08)
    print("each language at the middle line:", {l: f"{(hit := (score >= span[2]) & (shared >= 1) & (lang[I] == l)).sum()} pairs, {same[hit].mean():.0%} right" for l in sorted(set(lang))})
    wrong = [k for k in order if not same[k] and shared[k] >= 1][:25]
    for k in wrong: print(f"  {score[k]:.3f} {over[k]:.2f} [{rows[I[k]]['lang']}] {rows[I[k]]['title'][:110]}  ||  {rows[J[k]]['title'][:110]}")
    if prompt == list(parts[0]["vectors"])[-1]:
        # The closest calls for a language model: the best-placed pairs, from sure to doubtful.
        best = np.nonzero(tried)[0][np.argsort(-s)]
        picked = [int(best[k]) for k in np.unique(np.linspace(0, min(len(best) - 1, 3 * y.sum()), 160).astype(int))]
        json.dump([{"a": rows[I[k]]["title"], "b": rows[J[k]]["title"], "lang": rows[I[k]]["lang"], "same": bool(same[k]), "place": n} for n, k in enumerate(picked)], open(f"{folder}/pairs.json", "w"))
