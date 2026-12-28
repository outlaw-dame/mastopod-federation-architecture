"""Totals only. `texts` picks what the browsers read; `score` sets each browser's scores beside the server's own model, and says what a private
warning would catch at stricter lines. Nothing of a post is printed."""
import base64, glob, hashlib, json, sys
import numpy as np
KIND = {"intolerant": "hate", "antiblack-harassment": "hate", "misogynoir": "hate", "white-supremacy": "hate", "ableism": "hate", "fatphobia": "hate", "threat": "threat", "violence": "threat", "self-harm": "self-harm", "rude": "rude", "live": "live"}
posts = [p for p in json.load(open("posts.json")) if p["group"] in KIND]
# As in the measuring before: marked posts only of authors kept out of all teaching.
posts = [p for p in posts if p["group"] == "live" or int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 > 2]
kind = np.array([KIND[p["group"]] for p in posts]); live = kind == "live"; rng = np.random.default_rng(1)
if sys.argv[1] == "texts":
    json.dump([{"text": p["text"]} for p in posts], open("items.json", "w"))
    pick = np.concatenate([rng.permutation(np.where(live)[0])[:200], np.where(~live)[0]]); pick = rng.permutation(pick)[:400]
    json.dump([[int(i), posts[i]["text"]] for i in pick], open("site/texts.json", "w")); print("posts", len(posts), {k: int((kind == k).sum()) for k in sorted(set(kind))}, "for the browsers", len(pick)); sys.exit()
q = json.load(open("site/harm.json"))["questions"]; names = list(q); cut = np.array([q[k]["cut"] for k in names]); v = {}
for path in glob.glob("v-*.json"): v.update(json.load(open(path)))
X = np.array([v[str(i)] for i in range(len(posts))]); X /= np.linalg.norm(X, axis=1, keepdims=True)
E = np.stack([X @ (np.frombuffer(base64.b64decode(q[k]["weights"]), dtype="<i2") * q[k]["scale"])[:-1] + np.frombuffer(base64.b64decode(q[k]["weights"]), dtype="<i2")[-1] * q[k]["scale"] for k in names], axis=1)
over = lambda s, c=cut: (s >= c).any(axis=1)
print("the server's model: suspect", int(over(E)[live].sum()), "of", int(live.sum()), "new;", {k: f"{int(over(E)[kind == k].sum())}/{int((kind == k).sum())}" for k in ("hate", "threat", "self-harm", "rude")})
for path in sorted(glob.glob("r-*.json")):
    r = json.load(open(path)); i = np.array([int(k) for k in r]); S = np.array([r[str(k)] for k in i]); a, b = over(E[i]), over(S)
    print(f"[{path[2:-5]}] {len(i)} texts: same verdict on {int((a == b).sum())}; only the server's suspects {int((a & ~b).sum())}, only the browser's {int((b & ~a).sum())}; correlation", [round(float(np.corrcoef(E[i, k], S[:, k])[0, 1]), 4) for k in range(5)], "mean difference", np.round((S - E[i]).mean(axis=0), 2).tolist())
if live.sum() > 2000:
    for per in (2, 5, 10, 20):
        # One strictness for every question, tightened until so many of 1,000 new posts would get a warning.
        steps = np.linspace(0, 6, 601); extra = next(x for x in steps if over(E, cut + x)[live].mean() <= per / 1000); hit = over(E, cut + extra)
        print(f"a warning on {int(hit[live].sum())} of {int(live.sum())} new posts ({per} in 1,000, lines +{extra:.2f}):", {k: f"{int(hit[kind == k].sum())}/{int((kind == k).sum())}" for k in ("hate", "threat", "self-harm", "rude")})
