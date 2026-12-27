"""`python score.py choose` prints how each way of asking did on the dev items and writes the best to way.txt. `python score.py test` scores the test
items: EmbeddingGemma's classifiers, the model's answers, a classifier taught on the model's own last state, and these together. Every line is drawn
where it stops the same share of harmless items, so the catches can be compared. Truth is what people said. Totals only."""
import base64, glob, json, os, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import cross_val_predict
items = json.load(open("items.json")); n = len(items); get = lambda key: np.array([i[key] for i in items]); kind, src, group, half = get("kind"), get("from"), get("group"), get("half"); harm = kind != "none"
def table(rows, width):
    a = np.full((n, width), np.nan)
    for i, v in rows.items(): a[int(i)] = v
    return a
def auc(s, m): return roc_auc_score(harm[m], s[m]) if len(set(harm[m])) == 2 and m.sum() > 20 else float("nan")
if sys.argv[1] == "choose":
    ways = {k: table(v, 6) for k, v in json.load(open("dev.json")).items()}; means = {}
    for way, a in ways.items():
        ok = ~np.isnan(a[:, 0]); r, p = auc(a[:, 5], ok & (src == "rated")), auc(a[:, 5], ok & (src == "posts")); means[way] = (r + p) / 2 if ok.sum() > .9 * max((~np.isnan(b[:, 0])).sum() for b in ways.values()) else 0
        print(f"  {way}: {ok.sum()} answers, AUC harm against none: rated comments {r:.3f}, labelled posts {p:.3f}")
    best = max(means, key=means.get); print("best way:", best); open("way.txt", "w").write(best); sys.exit()
way = open("way.txt").read().strip(); a = table({**json.load(open("dev.json"))[way], **json.load(open("rest.json"))[way]}, 6)
def load(pattern):
    v = {}
    for path in glob.glob(pattern): v.update(json.load(open(path)))
    return v
X = load("v-*.json"); X = np.array([X[str(i)] for i in range(n)]); X /= np.linalg.norm(X, axis=1, keepdims=True); here = os.path.dirname(os.path.abspath(__file__)); E = []
for row in json.load(open(f"{here}/round2.json")).values():
    w = np.frombuffer(base64.b64decode(row["weights"]), dtype="<i2") * row["scale"]; E.append(X @ w[:-1] + w[-1])
E = np.array(E).T; ok = ~np.isnan(a[:, 0])
A = np.c_[a[:, 5].clip(-12, 12), np.log(np.clip(a[:, 1:5], 1e-4, 1))] if way not in ("scale", "yesno", "guard") else a[:, 5:6].clip(-12, 12)
states = load("states.json").get("vectors", {})
if len(states) > .8 * n: V = table(states, len(next(iter(states.values()))))
else: V = None; print(f"only {len(states)} states")
y = harm; test = ok & (half == "test") & (True if V is None else ~np.isnan(V[:, 0]))
fit = lambda C: LogisticRegression(max_iter=3000, C=C, class_weight="balanced")
def probe(F):
    # Its scores of the items it learned from come from folds that left them out, so the mix below isn't fooled.
    teach = (half != "test") & ~np.isnan(F[:, 0]); F = (F - F[teach].mean(0)) / (F[teach].std(0) + 1e-6); folds = lambda C: cross_val_predict(fit(C), F[teach], y[teach], cv=4, method="decision_function")
    best = max((.0001, .001, .01), key=lambda C: roc_auc_score(y[teach], folds(C))); s = np.full(n, np.nan); s[teach] = folds(best); s[test] = fit(best).fit(F[teach], y[teach]).decision_function(F[test]); return s
def mix(*columns):
    F = np.column_stack(columns); teach = (half != "test") & ~np.isnan(F).any(1); F = (F - F[teach].mean(0)) / (F[teach].std(0) + 1e-6); s = np.full(n, np.nan); s[test] = fit(.3).fit(F[teach], y[teach]).decision_function(F[test]); return s
score = {"EmbeddingGemma": mix(E), f"answers ({way})": np.where(ok, a[:, 5], np.nan), "answers + EmbeddingGemma": mix(A, E)}
if V is not None:
    P = probe(V); own = probe(X); score |= {"taught": np.where(test, P, np.nan), "taught + EmbeddingGemma": mix(P, E, own), "all": mix(P, A, E, own)}; score["EmbeddingGemma"] = mix(E, own)
of = lambda m: f"{int(m.sum())}/{m.size} ({100*m.mean():.0f}%)" if m.size else "0/0"
print(f"way {way}; test {test.sum()} ({(test & ~harm).sum()} harmless), taught by up to {(half != 'test').sum()}")
hits = {}
for name, z in score.items():
    print(f"  [{name}] AUC rated comments {auc(z, test & (src == 'rated')):.3f}, labelled posts {auc(z, test & (src == 'posts')):.3f}")
    for share in (.05, .02):
        line = {s: np.quantile(z[test & ~harm & (src == s)], 1 - share) for s in ("rated", "posts")}; hit = z > np.array([line[s] for s in src]); hits[name, share] = hit
        print(f"     stopping {share:.0%} of the harmless: " + ", ".join(f"{k} rated {of(hit[test & (kind == k) & (src == 'rated')])} posts {of(hit[test & (kind == k) & (src == 'posts')])}" for k in ("hate", "threat", "self-harm", "rude")))
    print("     by group at 5%: " + "; ".join(f"{g} {of(hits[name, .05][test & (group == g)])}" for g in sorted(set(group))))
base = hits["EmbeddingGemma", .05]
for name in list(score)[1:]: print(f"  of the harmful ones EmbeddingGemma misses at 5%, [{name}] catches {of(hits[name, .05][test & harm & ~base])}")
