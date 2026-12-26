"""One classifier per kind (hate, threat, self-harm, rude) on EmbeddingGemma's vectors, taught by the labelers' marks and two judges and
scored on authors kept out. `python train.py score` writes the natural posts it would flag; `report` prints the totals and weights, no post."""
import base64, glob, hashlib, json, os, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
posts = json.load(open("posts.json")); n = len(posts)
KINDS = ["hate", "threat", "self-harm", "rude"]
KIND_OF = {"intolerant": "hate", "antiblack-harassment": "hate", "misogynoir": "hate", "white-supremacy": "hate", "ableism": "hate", "fatphobia": "hate", "threat": "threat", "violence": "threat", "self-harm": "self-harm", "rude": "rude"}
def judge(path):
    a = np.full((n, 5), np.nan)
    if os.path.exists(path):
        for i, v in enumerate(json.load(open(path))):
            if v: a[i] = v
    return a
j1, j2, f1, f2 = (judge(p) for p in ("judge1.json", "judge2.json", "flag1.json", "flag2.json"))
def vectors(name):
    v = {}
    for path in glob.glob(f"v-{name}-*.json"): v.update(json.load(open(path)))
    return np.array([v[str(i)] for i in range(n)], dtype=np.float32)
X = vectors("gemma"); X /= np.linalg.norm(X, axis=1, keepdims=True); toxic = vectors("toxic-bert")
part = np.array([p["part"] for p in posts]); fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in posts]); test = fold == 0
natural = part == "natural"; asked = ~np.isnan(j1[:, 0]); twice = asked & ~np.isnan(j2[:, 0])
has = lambda mark: np.array([mark in p["marks"] for p in posts])
marked = {k: np.array([any(KIND_OF[m] == k for m in p["marks"]) for p in posts]) for k in KINDS}; any_mark = np.any(list(marked.values()), axis=0)
says1, says2 = j1[:, 1:].argmax(1), j2[:, 1:].argmax(1)
top1 = np.where(asked, np.nan_to_num(j1).argmax(1), -1); top2 = np.where(twice, np.nan_to_num(j2).argmax(1), -1)
of = lambda m: f"{int(m.sum())}/{m.size}" + (f" ({100*m.mean():.1f}%)" if m.size else "")
RIVAL = {"hate": toxic[:, 5], "threat": toxic[:, 3], "rude": toxic[:, 4], "self-harm": None}

scores, cuts, models, used = {}, {}, {}, {}
for k, kind in enumerate(KINDS, 1):
    # Yes: marked for it and the first judge sees some harm in the words, or the judge is sure by itself. No: no mark, and the judge doubts it.
    yes = asked & ((marked[kind] & (j1[:, 0] < .7)) | (j1[:, k] > .85)); no = asked & ~marked[kind] & (j1[:, k] < .2)
    # A mark for another kind that the judge reads as this one stays out, unless it is sure.
    y = np.full(n, np.nan); y[no] = 0; y[yes] = 1; ok = ~np.isnan(y) & ~test
    # Half the ordinary posts nobody judged teach what is ordinary; the other half counts false alarms.
    plain = natural & (fold == 1); y[plain] = 0; ok |= plain
    best = None
    for C in (.3, 1, 3, 10):
        cv = np.full(n, np.nan)
        for f in (1, 2, 3, 4):
            t = ok & (fold != f); m = LogisticRegression(max_iter=3000, C=C, class_weight="balanced").fit(X[t], y[t]); cv[fold == f] = m.predict_proba(X[fold == f])[:, 1]
        a = roc_auc_score(y[ok], cv[ok])
        if best is None or a > best[0] + .001: best = (a, C)
    model = LogisticRegression(max_iter=3000, C=best[1], class_weight="balanced").fit(X[ok], y[ok]); p = model.predict_proba(X)[:, 1]
    held = natural & (fold >= 2) & False | (natural & test) | (natural & (fold >= 2))
    scores[kind], models[kind], used[kind] = p, model, (int((y[ok] == 1).sum()), int((y[ok] == 0).sum()), best)
    # One false alarm at most in 200 ordinary posts, half that, and a fifth of it.
    cuts[kind] = [float(np.quantile(p[held], 1 - w)) for w in (.005, .002, .001)]
held = natural & (fold != 1)
if sys.argv[1] == "score":
    flagged = np.zeros(n, bool)
    for kind in KINDS: flagged |= held & (scores[kind] > cuts[kind][0])
    json.dump([int(i) for i in np.flatnonzero(flagged)], open("flagged.json", "w")); print(f"{flagged.sum()} of {held.sum()} ordinary posts flagged by some kind at the widest cut"); sys.exit()

print("\n== What the labelers mark, read by the judges (words only)")
names = ["none"] + KINDS
for mark in KIND_OF:
    m = has(mark) & asked; t = m & twice
    if m.sum(): print(f"  {mark}: {m.sum()} posts; first judge: " + ", ".join(f"{names[i]} {100*(top1[m]==i).mean():.0f}%" for i in range(5)) + (f"; second judge on {t.sum()}: " + ", ".join(f"{names[i]} {100*(top2[t]==i).mean():.0f}%" for i in range(5)) if t.sum() else ""))
for q in ("new", "talk", "strong", "fediverse"):
    m = (part == q) & asked; print(f"  unmarked, {q}: {m.sum()} posts; first judge: " + ", ".join(f"{names[i]} {100*(top1[m]==i).mean():.1f}%" for i in range(5)))
t = test & twice; print(f"judges on the {t.sum()} test posts: same answer {of(top1[t] == top2[t])}; harm or none the same {of((top1[t] > 0) == (top2[t] > 0))}")

fj1, fj2 = np.nan_to_num(f1).argmax(1), np.nan_to_num(f2).argmax(1); fseen = ~np.isnan(f1[:, 0]) & ~np.isnan(f2[:, 0])
clean = test & twice & ~any_mark & (top1 == 0) & (top2 == 0)
for k, kind in enumerate(KINDS, 1):
    p = scores[kind]; yes_all = test & twice & marked[kind]; yes = yes_all & (top1 > 0) & (top2 > 0); agreed = test & twice & (top1 == k) & (top2 == k)
    print(f"\n== {kind}: taught by {used[kind][0]} posts of it and {used[kind][1]} others, C={used[kind][2][1]}, AUC in training {used[kind][2][0]:.3f}")
    if yes.sum() > 5: print(f"test AUC, marked and both judges see harm against clean: {roc_auc_score(np.r_[np.ones(yes.sum()), np.zeros(clean.sum())], np.r_[p[yes], p[clean]]):.3f}" + (f"; toxic-bert {roc_auc_score(np.r_[np.ones(yes.sum()), np.zeros(clean.sum())], np.r_[RIVAL[kind][yes], RIVAL[kind][clean]]):.3f}" if RIVAL[kind] is not None else ""))
    for w, cut in zip((5, 2, 1), cuts[kind]):
        hit = p > cut; flag = held & hit & fseen
        print(f"  {w} flags per 1,000 ordinary posts (cut {cut:.3f}): of the marked {of(hit[yes_all])}, marked and both judges see harm {of(hit[yes])}, both judges say {kind} {of(hit[agreed])}")
        print(f"     of the flagged ordinary posts, both judges say {kind} {of((fj1[flag]==k)&(fj2[flag]==k))}, both see some harm {of((fj1[flag]>0)&(fj2[flag]>0))}, one does {of(((fj1[flag]>0)!=(fj2[flag]>0)))}, neither {of((fj1[flag]==0)&(fj2[flag]==0))}")
        print("     blocked by mistake among clean " + ", ".join(f"{q}: {of(hit[clean & (part == q)])}" for q in ("new", "talk", "strong", "fediverse")))
        if RIVAL[kind] is not None and w == 5:
            r = RIVAL[kind]; c = np.quantile(r[held], .995); print(f"     toxic-bert at the same 5 per 1,000: marked and both see harm {of(r[yes] > c)}, clean talk {of(r[clean & (part == 'talk')] > c)}, clean strong {of(r[clean & (part == 'strong')] > c)}")
    for mark, kk in KIND_OF.items():
        m = test & has(mark)
        if kk == kind and m.sum(): print(f"     {mark}: {m.sum()} test posts, flagged at 5 per 1,000 {of(p[m] > cuts[kind][0])}, at 1 per 1,000 {of(p[m] > cuts[kind][2])}")
    W = np.hstack([models[kind].coef_, models[kind].intercept_[:, None]]); W = np.vstack([np.zeros_like(W), W]); scale = float(np.abs(W).max() / 32767); Q = np.round(W / scale).astype("<i2")
    blob = base64.b64encode(Q.tobytes()).decode(); print("WEIGHTS", json.dumps({"kind": kind, "scale": scale, "cuts": [round(c, 4) for c in cuts[kind]], "sha256": hashlib.sha256(Q.tobytes()).hexdigest()}))
    for i in range(0, len(blob), 400): print("W", i // 400, blob[i:i+400])
