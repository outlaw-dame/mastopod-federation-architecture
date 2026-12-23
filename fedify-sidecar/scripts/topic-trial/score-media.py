"""What seeing and hearing adds to naming a post's category. Prints totals only."""
import hashlib, json, sys
import numpy as np
from sklearn.linear_model import LogisticRegression

data = json.load(open(sys.argv[1]))
CATS = data["categories"]
vectors = {}
for path in sys.argv[2:]:
    vectors.update({int(k): v for k, v in json.load(open(path)).items()})
ids = sorted(vectors)
posts = [data["posts"][i] for i in ids]
y = np.array([CATS.index(p["label"]) for p in posts])
fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in posts])
kind = np.array([p["kind"] for p in posts])
net = np.array([p["net"] for p in posts])
few = np.array([p["few"] for p in posts])
bare = np.array([not p["alt"] for p in posts])
sound = np.array([bool(p["sound"]) for p in posts])
groups = {"all": np.ones(len(y), bool), "image": kind == "image", "video": kind == "video", "audio": kind == "audio",
          "at": net == "at", "ap": net == "ap", "few words": few, "no descr.": bare, "few+no d.": few & bare, "vid+sound": (kind == "video") & sound}
groups = {name: mask for name, mask in groups.items() if mask.sum() >= 10}
print("posts:", {name: int(mask.sum()) for name, mask in groups.items()})
print("categories:", {c: int((y == i).sum()) for i, c in enumerate(CATS)})
print("audio categories:", {c: int(((y == i) & (kind == "audio")).sum()) for i, c in enumerate(CATS)})

def unit(x):
    x = np.asarray(x, dtype=np.float32)
    return x / np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-9)

def judge(x):
    probs = np.zeros((len(y), len(CATS)))
    for k in range(5):
        if not (fold == k).any(): continue
        model = LogisticRegression(max_iter=2000, C=10, class_weight="balanced").fit(x[fold != k], y[fold != k])
        full = np.zeros(((fold == k).sum(), len(CATS)))
        full[:, model.classes_] = model.predict_proba(x[fold == k])
        probs[fold == k] = full
    return probs.argmax(1), probs.max(1)

names = list(vectors[ids[0]])
xs = {name: unit([vectors[i][name] for i in ids]) for name in names}
xs["Qwen3 text+description, Gemma2 media"] = np.hstack([xs["Qwen3 text+description"], xs["Gemma2 media only"]]) / np.sqrt(2)
results = {name: judge(x) for name, x in xs.items()}
head = f"{'':42s}" + "".join(f"{g:>12s}" for g in groups)
print("\nright when always answering, in %\n" + head)
words = np.array([CATS.index(p["words"]) if p["words"] else -1 for p in posts])
common = np.bincount(y).argmax()
print(f"{'always the commonest category':42s}" + "".join(f"{100*(y[m]==common).mean():12.1f}" for m in groups.values()))
for name, (top, sure) in results.items():
    print(f"{name:42s}" + "".join(f"{100*(top[m]==y[m]).mean():12.1f}" for m in groups.values()))
print("\nright among all / right when it answers, answering only when sure >= 0.7, in %\n" + head)
print(f"{'word lists (today)':42s}" + "".join(f"{100*(words[m]==y[m]).mean():7.1f}/{100*(words[m]==y[m]).sum()/max(1,(words[m]>=0).sum()):4.0f}" for m in groups.values()))
for name, (top, sure) in results.items():
    ok = sure >= .7
    print(f"{name:42s}" + "".join(f"{100*((top==y)&ok)[m].mean():7.1f}/{100*((top==y)&ok)[m].sum()/max(1,ok[m].sum()):4.0f}" for m in groups.values()))

rng = np.random.default_rng(0)
authors = np.array([p["author"] for p in posts])
unique = np.unique(authors)
where = {a: np.flatnonzero(authors == a) for a in unique}
draws = [np.concatenate([where[a] for a in rng.choice(unique, len(unique))]) for _ in range(500)]
base = "Qwen3 text+description"
print(f"\ndifference from {base} in points, always answering, with 95% interval")
for name, (top, _) in results.items():
    if name == base: continue
    d = (top == y).astype(float) - (results[base][0] == y).astype(float)
    parts = []
    for group in ("all", "image", "video", "audio", "few words"):
        if group not in groups: continue
        m = groups[group]
        low, high = np.nanpercentile([d[i][m[i]].mean() if m[i].any() else np.nan for i in draws], [2.5, 97.5])
        parts.append(f"{group} {100*d[m].mean():+.1f} ({100*low:+.1f} to {100*high:+.1f})")
    print(f"  {name:42s} " + "; ".join(parts))
