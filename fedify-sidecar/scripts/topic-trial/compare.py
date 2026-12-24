"""Compares sorters on the same posts, and what a second model adds to the first. Prints totals only: compare.py posts.json live.json vectors-prefix name=prefix..."""
import base64, glob, hashlib, json, sys, warnings
import numpy as np
from sklearn.cluster import KMeans
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import f1_score
from sklearn.neural_network import MLPClassifier
from sklearn.svm import SVC
from lightgbm import LGBMClassifier
warnings.filterwarnings("ignore")
data = json.load(open(sys.argv[1])); CATS = data["categories"]; K = len(CATS)
def read(prefix):
    v = {}
    for f in glob.glob(prefix + "[0-9].json"): v.update({int(k): x for k, x in json.load(open(f)).items()})
    return v
V = read(sys.argv[3])
ids = [i for i, p in enumerate(data["posts"]) if p["label"]]
P = [data["posts"][i] for i in ids]
X = np.array([V[i] for i in ids], dtype=np.float32); X /= np.linalg.norm(X, axis=1, keepdims=True)
y = np.array([CATS.index(p["label"]) for p in P]); at = np.array([p["net"] == "at" for p in P])
en = np.array([not p["langs"] or "en" in p["langs"] for p in P])
fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in P])
fold2 = np.array([int(hashlib.sha256(("b" + p["author"]).encode()).hexdigest(), 16) % 5 for p in P])
soft = lambda z: np.exp(z - z.max(1, keepdims=True)) / np.exp(z - z.max(1, keepdims=True)).sum(1, keepdims=True)
TARGET = .89
def reach(prob, t):
    """The largest share named while at least TARGET of the named are right."""
    top, sure = prob.argmax(1), prob.max(1); order = np.argsort(-sure); right = np.cumsum((top == t)[order]); n = np.arange(1, len(t) + 1)
    good = np.flatnonzero((right / n >= TARGET) & (n >= 30)); return 100 * (good[-1] + 1) / len(t) if len(good) else 0
def row(name, prob, mask=None):
    m = np.ones(len(y), bool) if mask is None else mask; p, t = prob[m], y[m]; top, sure = p.argmax(1), p.max(1); ok = top == t
    ece = sum(abs(ok[b].mean() - sure[b].mean()) * b.mean() for b in [(sure > a) & (sure <= a + .1) for a in np.arange(0, 1, .1)] if b.any())
    top3 = (np.argsort(-p, 1)[:, :3] == t[:, None]).any(1).mean(); s = sure >= .7
    sub = lambda q: f"{100*ok[q[m]].mean():.1f}" if q[m].any() else "-"
    print(f"{name:44s} n={m.sum()} right {100*ok.mean():.1f} | top3 {100*top3:.1f} | macroF1 {100*f1_score(t, top, average='macro'):.1f} | at {sub(at)} ap {sub(~at)} | en {sub(en)} other {sub(~en)} | calib {100*ece:.1f} | >=.7 named {100*s.mean():.1f} right {100*ok[s].mean() if s.any() else 0:.1f} | named at 89% right {reach(p, t):.1f}", flush=True)
def crossed(make, Z, folds=fold):
    out = np.zeros((len(y), K))
    for k in range(5):
        m = make().fit(Z[folds != k], y[folds != k]); out[np.ix_(folds == k, m.classes_)] = m.predict_proba(Z[folds == k])
    return out
LR = lambda C=10: LogisticRegression(max_iter=3000, C=C, class_weight="balanced")
class Prototypes:
    def __init__(s, n): s.n = n
    def fit(s, A, b):
        s.classes_ = np.arange(K); s.c = [KMeans(min(s.n, max(1, (b == k).sum())), n_init=3, random_state=1).fit(A[b == k]).cluster_centers_ if (b == k).any() else np.zeros((1, A.shape[1])) for k in range(K)]
        s.c = [c / np.maximum(1e-9, np.linalg.norm(c, axis=1, keepdims=True)) for c in s.c]; return s
    def predict_proba(s, A): return soft(20 * np.stack([(A @ c.T).max(1) for c in s.c], 1))
print(len(P), "labelled;", {c: int((y == i).sum()) for i, c in enumerate(CATS)}, "atproto", int(at.sum()))
live = json.load(open(sys.argv[2])); W = np.frombuffer(base64.b64decode(live["weights"]), "<i2").reshape(K, -1) * live["scale"]; assert live["categories"] == CATS
L = soft(X @ W[:, :-1].T + W[:, -1]); row("live sorter, trained earlier", L); row("  atproto only (none seen in training)", L, at)
print("-- other classifiers on the same vectors, 5-fold by author")
base = crossed(LR, X); row("logistic regression (as live)", base)
row("svm, linear", crossed(lambda: SVC(kernel="linear", C=3, probability=True, class_weight="balanced"), X)); row("svm, curved", crossed(lambda: SVC(C=5, probability=True, class_weight="balanced"), X))
row("small neural network", crossed(lambda: MLPClassifier((128,), alpha=1e-2, early_stopping=True, max_iter=200, random_state=1), X))
row("lightgbm", crossed(lambda: LGBMClassifier(n_estimators=150, num_leaves=15, min_child_samples=10, colsample_bytree=.3, class_weight="balanced", verbose=-1, n_jobs=4), X))
for n in (1, 4, 10): row(f"{n} examples points a category", crossed(lambda: Prototypes(n), X))
extra = np.hstack([X, np.eye(K)[[CATS.index(p["words"]) if p["words"] else 0 for p in P]] * np.array([[1.0 if p["words"] else 0] for p in P]), at[:, None], en[:, None]])
row("logistic regression + word lists, network", crossed(LR, extra))
print("-- second models: alone, then joined to the first (second training on other folds); same posts in each group")
scores = {}
for spec in sys.argv[4:]:
    name, prefix = spec.split("="); S = read(prefix); m = np.array([i in S for i in ids])
    if m.sum() < 50: print(name, "too few", m.sum()); continue
    Z = np.zeros((len(y), K)); Z[m] = [S[i] for i in np.array(ids)[m]]; scores[name] = (Z, m)
def joined(parts, m):
    F = np.hstack([np.log(base + 1e-6)] + [z - z.mean(1, keepdims=True) for z in parts]); out = np.zeros((len(y), K))
    for k in range(5):
        a, b = m & (fold2 != k), m & (fold2 == k); c = LogisticRegression(max_iter=3000, C=.1).fit(F[a], y[a]); out[np.ix_(b, c.classes_)] = c.predict_proba(F[b])
    return out
for name, (Z, m) in scores.items():
    row(f"[{name}] first model alone", base, m); row(f"[{name}] first, retrained the same way", joined([], m), m); row(f"[{name}] alone, no examples seen", soft(Z), m)
    j = joined([Z], m); row(f"[{name}] joined", j, m)
    for floor in (.5, .7):
        unsure = m & (base.max(1) < floor); c = np.where(unsure[:, None], j, base); row(f"[{name}] asked only below {floor} ({100*unsure.sum()/m.sum():.0f}%)", c, m)
