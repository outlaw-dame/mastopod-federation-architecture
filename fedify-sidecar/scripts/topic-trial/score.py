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

evaluate("MiniLM", *load(sys.argv[2]))
print()
evaluate("Granite 97M", *load(sys.argv[4]))
print()
evaluate("Qwen3 0.6B", *load(sys.argv[3]))
print()
evaluate("Qwen3 0.6B cut to 256", *load(sys.argv[3], 256))

from model2vec import StaticModel
before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
potion = StaticModel.from_pretrained("minishlab/potion-multilingual-128M")
texts = [p["text"] for p in labelled]
started = time.process_time()
x = unit(potion.encode(texts))
print(f"\nPotion: {1000*(time.process_time()-started)/len(texts):.2f} CPU ms a post, about {(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss-before)//1024} MiB more memory")
evaluate("Potion", x, unit(potion.encode([p["text"] for p in rest])) if rest else x[:0], unit(potion.encode(data["about"])))

# GSDMM (Yin and Wang, 2014): collapsed Gibbs sampling, one topic a post.
import re
def gsdmm(docs, k, rounds=15, alpha=.1, beta=.1, seed=0):
    rng = np.random.default_rng(seed)
    size = 1 + max(max(d) for d in docs if d)
    z = rng.integers(k, size=len(docs)); m = np.zeros(k); n = np.zeros(k); nw = np.zeros((k, size))
    for d, c in zip(docs, z):
        m[c] += 1; n[c] += len(d); np.add.at(nw[c], d, 1)
    for _ in range(rounds):
        for i, d in enumerate(docs):
            c = z[i]; m[c] -= 1; n[c] -= len(d); np.add.at(nw[c], d, -1)
            seen, logp = {}, np.log(m + alpha)
            for j, w in enumerate(d):
                logp += np.log(nw[:, w] + beta + seen.get(w, 0)) - np.log(n + size * beta + j)
                seen[w] = seen.get(w, 0) + 1
            p = np.exp(logp - logp.max()); c = rng.choice(k, p=p / p.sum())
            z[i] = c; m[c] += 1; n[c] += len(d); np.add.at(nw[c], d, 1)
    return z
tokens = [re.findall(r"[^\W\d_]{3,}", t.lower()) for t in texts]
count = {}
for t in tokens:
    for w in set(t): count[w] = count.get(w, 0) + 1
vocab = {w: i for i, w in enumerate(w for w, c in count.items() if 3 <= c <= len(texts) * .05)}
docs = [[vocab[w] for w in t if w in vocab] for t in tokens]
started = time.time()
print(f"\nGSDMM, agreement with categories (NMI): {np.mean([nmi(y, gsdmm(docs, len(CATS)*3, seed=s)) for s in range(2)]):.3f} ({(time.time()-started)/2:.0f} s a run)")
