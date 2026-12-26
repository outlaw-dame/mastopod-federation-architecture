"""Totals only: what the phrases catch at 0.78, and the same two questions asked of a small classifier on each model's vectors."""
import collections, glob, json
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
posts = json.load(open("posts.json")); one = json.load(open("one.json")); allc = json.load(open("default.json"))
A, B = np.array(one["vectors"]), np.array(allc["vectors"]); P = np.array(list(one["phrases"].values()))
g = {}
for f in glob.glob("g-*.json"): g.update(json.load(open(f)))
G = np.array([g[str(i)] for i in range(len(posts))]); G /= np.linalg.norm(G, axis=1, keepdims=True)
sims, sims2 = (A @ P.T).max(1), (B @ np.array(list(allc["phrases"].values())).T).max(1)
print(f"one thread against every core: vectors differ by {np.abs(A-B).max():.2e} at most; posts over 0.78 differ {int(((sims>=.78)!=(sims2>=.78)).sum())}")
s = np.array([p["set"] for p in posts]); test = np.array([p["part"] == "test" for p in posts]); y = np.array([p["label"] for p in posts])
of = lambda m: f"{int(m.sum())} of {m.size}"
print("the filter as on staging, over all posts:", dict(collections.Counter(x or "nothing" for x in one["found"])))
def at(score, yy, w):
    cut = np.quantile(score[yy == 0], 1 - w); return f"{100*(score[yy==1] > cut).mean():.0f}%"
for name in ("hate", "offensive", "ours"):
    m = (s == name) & test; yy = y[m]; q = sims[m]
    print(f"\n{name}: {int(yy.sum())} marked, {int((yy==0).sum())} not. Phrases at 0.78: {of(q[yy==1]>=.78)} marked, {of(q[yy==0]>=.78)} others; highest {q.max():.2f}, half are under {np.median(q[yy==1]):.2f}; AUC {roc_auc_score(yy,q):.3f}" + ("" if name == "ours" else f"; finds {at(q,yy,.05)} at 5% wrong, {at(q,yy,.02)} at 2%"))
    if name == "ours": continue
    # The official test set is from other topics than the training set; the cross-check within the training set is the kinder number.
    t = (s == name) & ~test; half = np.arange(t.sum()) % 5 == 0
    for label, X in (("MiniLM", A), ("EmbeddingGemma 2", G)):
        fit = lambda XX, Y: LogisticRegression(max_iter=3000, C=3, class_weight="balanced").fit(XX, Y)
        p = fit(X[t], y[t]).predict_proba(X[m])[:, 1]; i = fit(X[t][~half], y[t][~half]).predict_proba(X[t][half])[:, 1]; yi = y[t][half]
        print(f"  taught classifier on {label}: AUC {roc_auc_score(yy,p):.3f}, finds {at(p,yy,.05)} at 5% wrong, {at(p,yy,.02)} at 2%; on unseen posts of its own kind AUC {roc_auc_score(yi,i):.3f}, {at(i,yi,.05)} at 5%, {at(i,yi,.02)} at 2%")
