"""`python score.py choose` prints how each way of asking did on the dev half and writes the best to way.txt; `python score.py test` scores the test
half: the model alone, EmbeddingGemma's classifiers alone, and both together (weighed on the dev half). Truth is what people said. Totals only."""
import base64, glob, json, os, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
items = json.load(open("items.json")); n = len(items); kind = np.array([i["kind"] for i in items]); src = np.array([i["from"] for i in items]); group = np.array([i["group"] for i in items]); half = np.array([i["half"] for i in items]); harm = kind != "none"
def table(rows):
    a = np.full((n, 5), np.nan)
    for i, v in rows.items(): a[int(i)] = v
    return a
logit = lambda p: np.log(np.clip(p, 1e-4, 1 - 1e-4) / (1 - np.clip(p, 1e-4, 1 - 1e-4)))
def auc(s, m): return roc_auc_score(harm[m], s[m]) if len(set(harm[m])) == 2 and m.sum() > 20 else float("nan")
if sys.argv[1] == "choose":
    dev = json.load(open("dev.json")); few = json.load(open("few.json")) if os.path.exists("few.json") else {}; ways = {**{k: table(v) for k, v in dev.items()}, **{k: table(v) for k, v in few.items()}}
    result = {}
    for way, a in ways.items():
        ok = ~np.isnan(a[:, 0]); s = 1 - a[:, 0]
        if ok.sum() < 30: print(f"  {way}: only {ok.sum()} answers"); continue
        r, p = auc(s, ok & (src == "rated")), auc(s, ok & (src == "posts")); result[way] = (np.nanmean([r, p]), ok)
        print(f"  {way}: {ok.sum()} answers, AUC harm against none: rated comments {r:.3f}, labelled posts {p:.3f}")
    full = {w: r for w, r in result.items() if w not in few}; best = max(full, key=lambda w: full[w][0])
    for w in few:
        if w in result:
            ok = result[w][1] & result[best][1]; pair = [np.nanmean([auc(1 - ways[x][:, 0], ok & (src == "rated")), auc(1 - ways[x][:, 0], ok & (src == "posts"))]) for x in (best, w)]
            print(f"  on the same {ok.sum()}: {best} {pair[0]:.3f}, {w} {pair[1]:.3f}")
            if pair[1] > pair[0] + .02: best = w
    print("best way:", best); open("way.txt", "w").write(best); sys.exit()
way = open("way.txt").read().strip(); a = table(json.load(open("test.json"))[way]); d = {**json.load(open("dev.json")), **(json.load(open("few.json")) if os.path.exists("few.json") else {})}[way]
for i, v in d.items(): a[int(i)] = v
ok = ~np.isnan(a[:, 0]); s = 1 - a[:, 0]; test, dev = ok & (half == "test"), ok & (half == "dev")
v = {}
for path in glob.glob("v-*.json"): v.update(json.load(open(path)))
X = np.array([v[str(i)] for i in range(n)]); X /= np.linalg.norm(X, axis=1, keepdims=True); here = os.path.dirname(os.path.abspath(__file__)); E = []
for name, row in json.load(open(f"{here}/../term-sense/round1.json")).items():
    W = np.frombuffer(base64.b64decode(row["weights"]), dtype="<i2").reshape(2, -1) * row["scale"]; w = W[1] - W[0]; E.append(X @ w[:-1] + w[-1])
E = np.array(E).T; L = np.c_[logit(s), a[:, 1:4]]
fit = lambda F: (lambda m: m.decision_function(F))(LogisticRegression(max_iter=2000, C=1).fit(F[dev], harm[dev]))
F = np.where(np.isnan(L), 0, L); score = {"the model": np.where(ok, s, 0), "EmbeddingGemma": fit(E), "both": fit(np.c_[E, F])}
of = lambda m: f"{int(m.sum())}/{m.size} ({100*m.mean():.0f}%)" if m.size else "0/0"
print(f"best way {way}; test {test.sum()}, dev {dev.sum()}")
for name, z in score.items():
    # The line is drawn on the dev half, where it stops one in twenty harmless ones, and used as it is on the test half.
    line = np.quantile(z[dev & ~harm], .95); hit = z > line
    print(f"  [{name}] AUC rated comments {auc(z, test & (src == 'rated')):.3f}, labelled posts {auc(z, test & (src == 'posts')):.3f}; stopped wrongly {of(hit[test & ~harm])}; caught " + ", ".join(f"{k} rated {of(hit[test & (kind == k) & (src == 'rated')])} posts {of(hit[test & (kind == k) & (src == 'posts')])}" for k in ("hate", "threat", "self-harm", "rude")))
    print("     " + "; ".join(f"{g} {of(hit[test & (group == g)])}" for g in sorted(set(group))))
# The gaps: harmful ones EmbeddingGemma lets through at that line, and harmless ones it stops.
z = score["EmbeddingGemma"]; line = np.quantile(z[dev & ~harm], .95); own = score["the model"]; cut = np.quantile(own[dev & ~harm], .95)
print(f"  of the harmful ones EmbeddingGemma misses, the model catches {of((own > cut)[test & harm & (z <= line)])}; of the harmless ones it stops, the model clears {of((own <= cut)[test & ~harm & (z > line)])}")
said = a[:, :5].argmax(1); names = ["none", "hate", "threat", "self-harm", "rude"]
if way not in ("scale", "guard"): print("  names the right kind of the harmful ones it catches: " + ", ".join(f"{k} {of(np.array(names)[said][test & (kind == k) & (said > 0)] == k)}" for k in names[1:]))
