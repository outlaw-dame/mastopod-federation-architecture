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

def report(name, score, cuts, also=None):
    for cut in cuts:
        hit = score >= cut
        if also is not None: hit &= also
        right, wrong = (hit & same).sum(), (hit & ~same).sum()
        print(f"{name:34} {cut:.2f}  right {right:5} ({right / same.sum():.0%})  wrong {wrong:4}  precision {right / max(1, right + wrong):.1%}")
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
    report(prompt + " + overlap .08", score, span, over >= .08)
    print("each language at the middle line:", {l: f"{(hit := (score >= span[2]) & (shared >= 1) & (lang[I] == l)).sum()} pairs, {same[hit].mean():.0%} right" for l in sorted(set(lang))})
    wrong = [k for k in order if not same[k] and shared[k] >= 1][:25]
    for k in wrong: print(f"  {score[k]:.3f} {over[k]:.2f} [{rows[I[k]]['lang']}] {rows[I[k]]['title'][:110]}  ||  {rows[J[k]]['title'][:110]}")
