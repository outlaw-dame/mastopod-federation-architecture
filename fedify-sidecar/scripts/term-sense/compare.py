"""Today's classifier against a retrained one, on posts newer than either learned from, and Blacksky's marks by hand. Prints totals only."""
import base64, glob, json, sys
import numpy as np
from sklearn.metrics import roc_auc_score
posts = json.load(open("posts.json")); n = len(posts)
num = lambda path: np.array([np.nan if v is None else v for v in json.load(open(path))], dtype=float)
j1, j2 = num("judge1.json"), num("judge2.json")
v = {}
for path in glob.glob("v-gemma-*.json"): v.update(json.load(open(path)))
X = np.array([v[str(i)] for i in range(n)], dtype=np.float32); X /= np.linalg.norm(X, axis=1, keepdims=True)
def score(path):
    c = json.load(open(path)); w = np.frombuffer(base64.b64decode(c["weights"]), "<i2").reshape(2, 769) * c["scale"]
    z = X @ (w[1, :-1] - w[0, :-1]) + w[1, -1] - w[0, -1]; return 1 / (1 + np.exp(-z)), c["cut"]
models = {"today": score(sys.argv[1]), "retrained": score(sys.argv[2])}
term = np.array([p["term"] for p in posts]); new = np.array([p["source"] == "new" for p in posts]); at = np.array([p["net"] == "at" for p in posts]); picture = np.array([p["picture"] for p in posts])
has = lambda who, *values: np.array([any(x in values for x in p[who]) for p in posts])
marked = has("bluesky", "porn", "sexual")
FIFTEEN = "cum furry cock pussy femboy femboys femboi femboyz futa incest gaysex pegging scat gooner goonerz".split(); mine = np.isin(term, FIFTEEN)
both = ~np.isnan(j1) & ~np.isnan(j2); y1, y2 = j1 >= .5, j2 >= .5
words = np.full(n, np.nan); words[both & y1 & y2] = 1; words[both & ~y1 & ~y2] = 0
of = lambda m: f"{int(m.sum())}/{m.size}" + (f" ({100*m.mean():.1f}%)" if m.size else "")
print(f"{new.sum()} new posts, {both.sum()} answered by both judges; they agree on {of((y1 == y2)[both & new])}")
rng = np.random.default_rng(1)
for title, m in (("all words", new), ("the 15 words", new & mine)):
    k = m & ~np.isnan(words); t = words[k] == 1
    print(f"\n== {title}: {t.sum()} sexual, {(~t).sum()} everyday")
    for name, (s, cut) in models.items():
        print(f"{name}: AUC {roc_auc_score(t, s[k]):.4f}; at its cut {cut}: caught {of(s[k][t] > cut)}, wrong {of(s[k][~t] > cut)}")
        for wrong in (.01, .02, .03, .05):
            c = np.quantile(s[k][~t], 1 - wrong, method="higher"); print(f"    {100*wrong:g}% wrong: cut {c:.3f}, caught {100*(s[k][t] > c).mean():.1f}%")
        for c in (.7, .75, .8, .85, .9): print(f"    cut {c}: caught {of(s[k][t] > c)}, wrong {of(s[k][~t] > c)}")
        print(f"    each judge alone, at its cut: first: caught {of(s[m & y1 & both] > cut)}, wrong {of(s[m & ~y1 & both] > cut)}; second: caught {of(s[m & y2 & both] > cut)}, wrong {of(s[m & ~y2 & both] > cut)}")
    a, b = models["today"][0][k], models["retrained"][0][k]; diffs = []
    for _ in range(1000):
        i = rng.integers(0, len(t), len(t))
        if 0 < t[i].sum() < len(i): diffs.append(roc_auc_score(t[i], b[i]) - roc_auc_score(t[i], a[i]))
    print(f"retrained minus today, AUC: {np.mean(diffs):+.4f}, 95% between {np.quantile(diffs, .025):+.4f} and {np.quantile(diffs, .975):+.4f}")
print("\nper word: sexual caught today / retrained, everyday wrong today / retrained")
for t in FIFTEEN:
    a, b = new & (term == t) & (words == 1), new & (term == t) & (words == 0)
    print(f"  {t}: of {a.sum()} caught " + " / ".join(str(int((s[a] > c).sum())) for s, c in models.values()) + f"; of {b.sum()} wrong " + " / ".join(str(int((s[b] > c).sum())) for s, c in models.values()))

print("\n== Bluesky's marks on new posts with the 15 words")
k = new & at & mine & both; whole = (words == 1) | marked
print(f"{k.sum()} posts, {of(picture[k])} with a picture, {of(marked[k])} marked porn or sexual")
for name, (s, cut) in models.items():
    print(f"{name}: sexual words or picture {of((s > cut)[k & whole])} caught by the words; words or mark {of(((s > cut) | marked)[k & whole])}")
late = np.array([p["markedAfter"] for p in posts if p["markedAfter"] is not None and p["source"] == "new"], dtype=float)
if late.size: print("seconds from the post to its mark: " + ", ".join(f"{q}% within {np.quantile(late, q/100):.0f}" for q in (10, 25, 50, 75, 90, 95, 99)) + f" ({late.size} posts)")

print("\n== Blacksky's marks by hand")
for val in ("porn", "sexual", "nudity"):
    m = has("blacksky", val)
    if not m.any(): continue
    print(f"{val}: {m.sum()} posts, {of(picture[m])} with a picture; Bluesky marks porn {has('bluesky','porn')[m].sum()}, sexual {has('bluesky','sexual')[m].sum()}, nudity {has('bluesky','nudity')[m].sum()}, suggestive art {has('bluesky','sexual-figurative')[m].sum()}, none of them {(~has('bluesky','porn','sexual','nudity','sexual-figurative'))[m].sum()}")
    q = m & both
    print(f"   words sexual by the first judge {of(y1[q])}, the second {of(y2[q])}, both {of((y1 & y2)[q])}; " + ", ".join(f"{name} blocks {of((s > c)[q])}" for name, (s, c) in models.items()) + f"; of those both judges call sexual: " + ", ".join(f"{name} {of((s > c)[q & (words == 1)])}" for name, (s, c) in models.items()))
