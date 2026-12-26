"""Trains the sense classifier on the teacher's answers and prints its weights and totals. No collected post is printed."""
import base64, collections, glob, hashlib, json, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score

posts = json.load(open("posts.json")); labels = json.load(open("labels.json"))
hand = [l.rstrip("\n").split("\t") for l in open(sys.argv[1], encoding="utf-8") if l.strip() and not l.startswith("#")]
hy = np.array([int(h[2]) for h in hand]); n = len(posts)
teacher = np.array([np.nan if l is None else l for l in labels], dtype=float)
known = ~np.isnan(teacher); y = (teacher >= .5).astype(int); clear = known & ((teacher >= .8) | (teacher <= .2))
fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in posts])
adult = np.array([p["adult"] for p in posts]); term = np.array([p["term"] for p in posts]); net = np.array([p["net"] for p in posts]); lang = np.array([p["lang"] for p in posts])
print(f"{n} posts, {known.sum()} labelled, {clear.sum()} clear, {y[known].sum()} sexual by the teacher")
print(f"labelled adult by author or moderators: {(adult&known).sum()}, of those sexual by the teacher {100*y[adult&known].mean():.0f}%; of the others {100*y[~adult&known].mean():.0f}%")

def fit(x, t, C): return LogisticRegression(max_iter=4000, C=C, class_weight="balanced").fit(x, t)
def at(score, truth, wrong):
    cut = np.quantile(score[truth == 0], 1 - wrong, method="higher"); return cut, (score[truth == 1] > cut).mean()
best = None
for name in ("minilm", "gemma", "gemma-ask"):
    v = {}
    for path in glob.glob(f"v-{name}-*.json"): v.update(json.load(open(path)))
    x = np.array([v[str(i)] for i in range(n + len(hand))], dtype=np.float32); x /= np.linalg.norm(x, axis=1, keepdims=True)
    X, H = x[:n], x[n:]
    for C in (1, 3, 10, 30):
        p = np.zeros(n)
        for k in range(5): p[fold == k] = fit(X[clear & (fold != k)], y[clear & (fold != k)], C).predict_proba(X[fold == k])[:, 1]
        m = fit(X[clear], y[clear], C); h = m.predict_proba(H)[:, 1]
        rows = [f"{100*w:g}% wrong: cut {at(p[known], y[known], w)[0]:.3f} catches {100*at(p[known], y[known], w)[1]:.1f}%" for w in (.01, .02, .05)]
        print(f"RESULT {name} C={C}: real posts AUC {roc_auc_score(y[known], p[known]):.3f}, " + ", ".join(rows) + f" | hand-written AUC {roc_auc_score(hy, h):.3f}")
        score = at(p[known], y[known], .02)[1]
        if best is None or score > best[0] + .003: best = (score, name, C, p, h, m, X, H)
_, name, C, p, h, m, X, H = best
print("BEST", name, C)
for w in (.01, .02, .03, .05):
    cut = at(p[known], y[known], w)[0]
    print(f"cut {cut:.3f}: hand-written missed {((h<=cut)&(hy==1)).sum()} of {hy.sum()}, blocked by mistake {((h>cut)&(hy==0)).sum()} of {(hy==0).sum()}")
cut = at(p[known], y[known], .02)[0]
print("per word at 2%: sexual posts caught / everyday posts blocked by mistake")
for t, c in collections.Counter(term[known]).most_common(80):
    k = known & (term == t); s, e = k & (y == 1), k & (y == 0)
    print(f"  {t}: {(p[s]>cut).sum()}/{s.sum()} | {(p[e]>cut).sum()}/{e.sum()}")
for what, values in (("net", net), ("lang", lang)):
    for t, c in collections.Counter(values[known]).most_common(10):
        k = known & (values == t); s, e = k & (y == 1), k & (y == 0)
        print(f"  {what} {t or '?'}: caught {100*(p[s]>cut).mean() if s.any() else 0:.0f}% of {s.sum()}, mistakes {100*(p[e]>cut).mean() if e.any() else 0:.1f}% of {e.sum()}")
print("most a mistake costs: teacher sure it is everyday (<=0.05) and blocked:", f"{100*(p[known&(teacher<=.05)]>cut).mean():.2f}% of {(known&(teacher<=.05)).sum()}")
for i in np.flatnonzero((h > cut) != (hy == 1)): print(f"  hand-written wrong {h[i]:.2f} should be {hy[i]}: {hand[i][3][:110]}")
for share in (.25, .5, .75):
    q = np.zeros(n); rng = np.random.default_rng(1)
    for k in range(5):
        t = clear & (fold != k) & (rng.random(n) < share); q[fold == k] = fit(X[t], y[t], C).predict_proba(X[fold == k])[:, 1]
    print(f"with {share} of the posts to learn from: catches {100*at(q[known], y[known], .02)[1]:.1f}% at 2%")
W = np.hstack([m.coef_, m.intercept_[:, None]]); scale = float(np.abs(W).max() / 32767); Q = np.round(W / scale).astype("<i2")
sig = lambda z: 1 / (1 + np.exp(-z))
print("most the rounding changes:", float(np.abs(sig(X @ W[0, :-1] + W[0, -1]) - sig(X @ (Q[0, :-1] * scale) + Q[0, -1] * scale)).max()))
blob = base64.b64encode(Q.tobytes()).decode()
print("WEIGHTS", json.dumps({"name": name, "dims": X.shape[1], "scale": scale, "cut": round(float(cut), 3), "sha256": hashlib.sha256(Q.tobytes()).hexdigest(), "posts": int(clear.sum())}))
for i in range(0, len(blob), 400): print("W", i // 400, blob[i:i+400])
