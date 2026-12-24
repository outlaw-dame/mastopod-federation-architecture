"""Trains the category classifier the sidecar uses, and prints its weights and totals. No post is printed."""
import base64, hashlib, json, sys
import numpy as np
from sklearn.linear_model import LogisticRegression

data = json.load(open(sys.argv[1]))
CATS, posts = data["categories"], data["posts"]
vectors = {}
for path in sys.argv[2:]:
    vectors.update(json.load(open(path)))
x = np.array([vectors[str(i)] for i in range(len(posts))], dtype=np.float32)
x /= np.linalg.norm(x, axis=1, keepdims=True)
known = np.array([bool(p["label"]) for p in posts])
sample = np.array([bool(p.get("sample")) for p in posts])
X, rest = x[known], x[~known & ~sample]
P = [p for p in posts if p["label"]]
y = np.array([CATS.index(p["label"]) for p in P])
words = np.array([CATS.index(p["words"]) if p["words"] else -1 for p in P])
fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in P])
other = np.array([bool(p["langs"]) and "en" not in p["langs"] for p in P])
few = np.array([bool(p.get("few")) for p in P])
if len(rest) == 0: rest = X
print(len(P), "labelled, few words:", int(few.sum()), "without label:", len(rest), "without a telling hashtag", {c: int((y == i).sum()) for i, c in enumerate(CATS)})
fit = lambda a, b, C: LogisticRegression(max_iter=4000, C=C, class_weight="balanced").fit(a, b)

def crossed(C, share=1.0):
    probs = np.zeros((len(y), len(CATS))); named = []
    rng = np.random.default_rng(1)
    for k in range(5):
        train = (fold != k) & (rng.random(len(y)) < share)
        m = fit(X[train], y[train], C)
        probs[fold == k] = m.predict_proba(X[fold == k])
        named.append(m.predict_proba(rest).max(1))
    return probs, np.mean(named, axis=0)

for C in (1, 3, 10, 30):
    p, named = crossed(C); top, sure = p.argmax(1), p.max(1)
    out = [f"always {100*(top==y).mean():.1f}, other languages {100*(top==y)[other].mean():.1f}"]
    for floor in (.5, .6, .7, .8):
        s = sure >= floor
        out.append(f">={floor}: {100*(s&(top==y)).mean():.1f}/{100*(top==y)[s].mean():.1f} untagged named {100*(named>=floor).mean():.0f}%")
    print(f"C={C}", " | ".join(out))
    s = sure >= .7
    print(f"   few words: always {100*(top==y)[few].mean():.1f}, >=0.7 {100*(s&(top==y))[few].mean():.1f}/{100*(top==y)[few&s].mean():.1f}")
    for floor in (.6, .7):
        s = sure >= floor
        for name, both in (("lists then model", np.where(words >= 0, words, np.where(s, top, -1))), ("model then lists", np.where(s, top, words))):
            print(f"   {name} >={floor}: {100*(both==y).mean():.1f}/{100*(both==y)[both>=0].mean():.1f}")
for share in (.25, .5, .75):
    p, _ = crossed(10, share); print(f"with {share} of the posts to learn from: {100*(p.argmax(1)==y).mean():.1f}")
p, _ = crossed(10); top, sure = p.argmax(1), p.max(1)
for i, c in enumerate(CATS):
    s = (sure >= .7) & (top == i); print(f"   {c}: found {100*(s&(y==i)).sum()/max(1,(y==i).sum()):.0f}%, right when named {100*(s&(y==i)).sum()/max(1,s.sum()):.0f}% of {s.sum()}")

final = fit(X, y, 10)
assert list(final.classes_) == list(range(len(CATS)))
W = np.hstack([final.coef_, final.intercept_[:, None]])
scale = float(np.abs(W).max() / 32767)
Q = np.round(W / scale).astype("<i2")
def soft(z): e = np.exp(z - z.max(1, keepdims=True)); return e / e.sum(1, keepdims=True)
a, b = soft(X @ W[:, :-1].T + W[:, -1]), soft(X @ (Q * scale)[:, :-1].T + (Q * scale)[:, -1])
print("most the rounding changes a probability:", float(np.abs(a - b).max()))
for i in np.flatnonzero(sample):
    z = soft(x[i:i+1] @ W[:, :-1].T + W[:, -1])[0]; print("sample", posts[i]["text"], "->", CATS[z.argmax()], round(float(z.max()), 3))
blob = base64.b64encode(Q.tobytes()).decode()
print("WEIGHTS", json.dumps({"categories": CATS, "dims": X.shape[1], "scale": scale, "sha256": hashlib.sha256(Q.tobytes()).hexdigest(), "posts": len(P), "chunks": -(-len(blob) // 400)}))
for i in range(0, len(blob), 400): print("W", i // 400, blob[i:i+400])
