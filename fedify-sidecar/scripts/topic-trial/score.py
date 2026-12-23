"""Compares ways to name a post's category on what collect.ts kept. Prints totals only."""
import hashlib, json, resource, sys, time
import numpy as np
from sklearn.cluster import KMeans
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import normalized_mutual_info_score as nmi

data = json.load(open(sys.argv[1]))
CATS = data["categories"]
posts = data["posts"]
labelled = [p for p in posts if p["label"]]
rest = [p for p in posts if not p["label"]]
y = np.array([CATS.index(p["label"]) for p in labelled])
# Posts of one author are never on both sides.
fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in labelled])
net = np.array([p["net"] for p in labelled])
english = np.array([p["langs"] == ["en"] for p in labelled])
other = np.array([bool(p["langs"]) and "en" not in p["langs"] for p in labelled])
print(f"{len(labelled)} labelled posts, {len(rest)} without a telling hashtag")
print("per category:", {c: int((y == i).sum()) for i, c in enumerate(CATS)})
print("groups:", {"at": int((net == "at").sum()), "ap": int((net == "ap").sum()), "english": int(english.sum()), "other languages": int(other.sum())})

def unit(x):
    x = np.asarray(x, dtype=np.float32)
    return x / np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-9)

def row(name, right, said, falsely):
    """right: of all labelled posts; precise: of those it named; falsely: posts without a telling hashtag it named anyway."""
    def f(mask):
        n = mask.sum()
        s = said & mask
        return f"{100*(right & mask).sum()/max(1,n):5.1f}/{100*(right & s).sum()/max(1,s.sum()):5.1f}"
    every = np.ones(len(y), bool)
    print(f"{name:42s} all {f(every)}  at {f(net=='at')}  ap {f(net=='ap')}  en {f(english)}  other {f(other)}  named untagged {100*falsely:5.1f}%")

print("\nright / precise, in %, where a method may stay silent")
said = np.array([p["words"] is not None for p in labelled])
right = np.array([p["words"] == p["label"] for p in labelled])
row("word lists (today)", right, said, np.mean([p["words"] is not None for p in rest]) if rest else 0)

kept = {}
def evaluate(name, x, xrest, about):
    z = x @ about.T
    row(f"{name}, no examples", z.argmax(1) == y, np.ones(len(y), bool), 1)
    probs = np.zeros((len(y), len(CATS)))
    restp = []
    for k in range(5):
        model = LogisticRegression(max_iter=2000, C=10, class_weight="balanced").fit(x[fold != k], y[fold != k])
        full = np.zeros(((fold == k).sum(), len(CATS)))
        full[:, model.classes_] = model.predict_proba(x[fold == k])
        probs[fold == k] = full
        restp.append(model.predict_proba(xrest).max(1) if len(xrest) else np.zeros(1))
    top, sure = probs.argmax(1), probs.max(1)
    restp = np.mean(restp, axis=0)
    kept[name] = (top, sure)
    for floor in (0, .5, .7, .85):
        said = sure >= floor
        row(f"{name}, learned, sure >= {floor}", said & (top == y), said, (restp >= floor).mean())
    # Together with today's lists: the lists where they speak, the model where they don't.
    words = np.array([CATS.index(p["words"]) if p["words"] else -1 for p in labelled])
    both = np.where(words >= 0, words, np.where(sure >= .7, top, -1))
    row(f"word lists, then {name} >= 0.7", both == y, both >= 0, np.mean([(p["words"] is not None) or s >= .7 for p, s in zip(rest, restp)]) if rest else 0)
    only = english & (y >= 0)
    model = LogisticRegression(max_iter=2000, C=10, class_weight="balanced").fit(x[only], y[only])
    print(f"   learned from English alone, right in other languages: {100*np.mean(model.predict(x[other]) == y[other]):.1f}%")
    groups = [KMeans(len(CATS) * 3, n_init=3, random_state=s).fit_predict(x) for s in range(3)]
    print(f"   clusters without labels, agreement with categories (NMI): {np.mean([nmi(y, g) for g in groups]):.3f}")

is_labelled = np.array([bool(p["label"]) for p in posts])
def load(path, size=None):
    made = json.load(open(path))
    cut = lambda x: unit(np.asarray(x, dtype=np.float32)[:, :size])
    x = cut(made["vectors"])
    return x[is_labelled], x[~is_labelled], cut(made["about"])

# name=path or name=path:size, where size cuts the vectors.
for entry in sys.argv[2:]:
    name, path = entry.split("=", 1)
    path, _, size = path.partition(":")
    evaluate(name, *load(path, int(size) if size else None))
    print()

# How sure the differences are: the same authors drawn again and again.
rng = np.random.default_rng(0)
authors = np.array([p["author"] for p in labelled])
names = np.unique(authors)
where = {a: np.flatnonzero(authors == a) for a in names}
draws = [np.concatenate([where[a] for a in rng.choice(names, len(names))]) for _ in range(500)]
base = "Qwen3"
if base in kept:
    print(f"difference from {base} in points, with 95% interval: always answering / right among all when sure >= 0.7")
    for name, (top, sure) in kept.items():
        if name == base: continue
        out = []
        for floor in (0, .7):
            d = ((top == y) & (sure >= floor)).astype(float) - ((kept[base][0] == y) & (kept[base][1] >= floor)).astype(float)
            low, high = np.percentile([d[i].mean() for i in draws], [2.5, 97.5])
            out.append(f"{100*d.mean():+5.1f} ({100*low:+.1f} to {100*high:+.1f})")
        print(f"  {name:28s} " + "  /  ".join(out))
    # A small model first, Qwen3 only where the small one is unsure.
    for small in [n for n in kept if n != base]:
        t, s = kept[small]
        ask = s < .7
        both, sure = np.where(ask, kept[base][0], t), np.where(ask, kept[base][1], s)
        ok = sure >= .7
        print(f"  {small} first, then {base}: asks {base} for {100*ask.mean():.0f}%, right {100*((both==y)&ok).mean():.1f}, precise {100*((both==y)&ok).sum()/max(1,ok.sum()):.1f}")
