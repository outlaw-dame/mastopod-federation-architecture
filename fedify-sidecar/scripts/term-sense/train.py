"""One classifier per kind on EmbeddingGemma's vectors, scored on posts whose authors taught nothing. abuse = hate, threat or rude together.
`python train.py score` writes the ordinary posts it would flag; `report` prints totals and weights, no post."""
import base64, glob, hashlib, json, os, re, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
here = os.path.dirname(os.path.abspath(__file__))
posts = json.load(open("posts.json")); n = len(posts)
KINDS = ["hate", "threat", "self-harm", "rude"]; ALL = KINDS + ["abuse"]
KIND_OF = {"intolerant": "hate", "antiblack-harassment": "hate", "misogynoir": "hate", "white-supremacy": "hate", "ableism": "hate", "fatphobia": "hate", "threat": "threat", "violence": "threat", "self-harm": "self-harm", "rude": "rude"}
# Of these marks both judges agreed with five in six last time; the others are often about more than the words, and need the judge.
TRUSTED = {"intolerant", "threat", "rude"}
def judge(path):
    a = np.full((n, 5), np.nan)
    if os.path.exists(path):
        for i, v in enumerate(json.load(open(path))):
            if v: a[i] = v
    return a
j1, j2, f1, f2 = (judge(p) for p in ("judge1.json", "judge2.json", "flag1.json", "flag2.json"))
v = {}
for path in glob.glob("v-gemma-*.json"): v.update(json.load(open(path)))
X = np.array([v[str(i)] for i in range(n)], dtype=np.float32); X /= np.linalg.norm(X, axis=1, keepdims=True)
part = np.array([p["part"] for p in posts]); fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in posts])
sets = part == "set"; own = ~np.isin(part, ["set", "spelled", "phrase"]); test = own & (fold == 0); natural = part == "natural"; held = natural & (fold != 1)
asked = ~np.isnan(j1[:, 0]); twice = asked & ~np.isnan(j2[:, 0]); none = np.nan_to_num(j1[:, 0], nan=.5)
marks = lambda i: posts[i]["marks"] if own[i] else []
marked = {k: np.array([any(KIND_OF[m] == k for m in marks(i)) for i in range(n)]) for k in KINDS}; marked["abuse"] = marked["hate"] | marked["threat"] | marked["rude"]
any_mark = marked["abuse"] | marked["self-harm"]; trusted = np.array([any(m in TRUSTED for m in marks(i)) for i in range(n)])
top1 = np.where(asked, np.nan_to_num(j1).argmax(1), -1); top2 = np.where(twice, np.nan_to_num(j2).argmax(1), -1)
sure = {k: np.nan_to_num(j1[:, i]) for i, k in enumerate(KINDS, 1)}; sure["abuse"] = sure["hate"] + sure["threat"] + sure["rude"]
read = lambda top, kind: np.isin(top, [1, 2, 4]) if kind == "abuse" else top == KINDS.index(kind) + 1
of = lambda m: f"{int(m.sum())}/{m.size}" + (f" ({100*m.mean():.1f}%)" if m.size else "")
def saved(row):
    W = np.frombuffer(base64.b64decode(row["weights"]), dtype="<i2").reshape(2, -1) * row["scale"]; return W[1] - W[0]
line = lambda w: X @ w[:-1] + w[-1]
chance = lambda s: 1 / (1 + np.exp(-s))
before = {k: saved(row) for k, row in json.load(open(f"{here}/round1.json")).items()}

lines, used = {}, {}
if sys.argv[1] == "report":
    lines, used = json.load(open("lines.json")); lines = {k: {name: np.array(w) for name, w in ways.items()} for k, ways in lines.items()}
for kind in ALL if sys.argv[1] == "score" else []:
    # Yes: marked for it and the judge sees some harm in the words (or didn't read it, for the marks worth trusting), or the judge is sure by itself.
    yes = own & ((marked[kind] & np.where(asked, none < .7, trusted)) | (sure[kind] > .85)); no = own & asked & ~marked[kind] & (sure[kind] < .2)
    y = np.full(n, np.nan); y[no] = 0; y[yes] = 1; y[natural & (fold == 1)] = 0; mine = ~np.isnan(y) & ~test & (~natural | (fold == 1))
    taught = np.array([np.nan if not sets[i] or posts[i]["teach"].get(kind) is None else posts[i]["teach"][kind] for i in range(n)]); public = ~np.isnan(taught); y[public] = taught[public]
    def fit(rows, C, weight):
        w = np.where(sets[rows], weight, 1.0)
        for value in (0, 1): w[y[rows] == value] /= w[y[rows] == value].sum()
        m = LogisticRegression(max_iter=3000, C=C).fit(X[rows], y[rows], sample_weight=w * len(w) / 2); return np.r_[m.coef_[0], m.intercept_[0]]
    # How much the public comments count is chosen on our own posts that teach, never on the test.
    best = {}
    for weight in ((0,) if not public.any() else (0, .1, .3, 1)):
        for C in (1, 3, 10):
            cv = np.zeros(n)
            for f in (1, 2, 3, 4): cv[mine & (fold == f)] = line(fit((mine & (fold != f)) | (public if weight else False), C, weight))[mine & (fold == f)]
            a = roc_auc_score(y[mine], cv[mine]); name = "own" if weight == 0 else "public"
            if name not in best or a > best[name][0] + .0005: best[name] = (a, C, weight)
    used[kind] = (int((y[mine] == 1).sum()), int((y[mine] == 0).sum()), int((taught == 1).sum()), int((taught == 0).sum()), best)
    lines[kind] = {name: fit(mine | (public if weight else False), C, weight) for name, (_, C, weight) in best.items()}
    if kind in before:
        lines[kind]["round 1"] = before[kind]; last = lines[kind].get("public", lines[kind]["own"])
        lines[kind]["both rounds"] = last / np.linalg.norm(last[:-1]) + before[kind] / np.linalg.norm(before[kind][:-1])
scores = {kind: {name: line(w) for name, w in ways.items()} for kind, ways in lines.items()}
RATES = (5, 2, 1); cut = lambda s, rate: np.quantile(s[held], 1 - rate / 1000)
if sys.argv[1] == "score":
    json.dump([{k: {name: w.tolist() for name, w in ways.items()} for k, ways in lines.items()}, used], open("lines.json", "w"))
    flagged = np.zeros(n, bool)
    for kind, ways in scores.items():
        for name, s in ways.items():
            if name != "own" or len(ways) < 3: flagged |= held & (s > cut(s, 2 if name == "round 1" else 5))
    json.dump([int(i) for i in np.flatnonzero(flagged)], open("flagged.json", "w")); print(f"{flagged.sum()} of {held.sum()} ordinary posts flagged"); sys.exit()

names = ["none"] + KINDS
for q in ("new", "talk", "strong", "fediverse"):
    m = (part == q) & asked; print(f"  unmarked, {q}: {m.sum()} posts; first judge: " + ", ".join(f"{names[i]} {100*(top1[m]==i).mean():.1f}%" for i in range(5)))
t = test & twice; print(f"judges on the {t.sum()} test posts: same answer {of(top1[t] == top2[t])}; harm or none the same {of((top1[t] > 0) == (top2[t] > 0))}")
fj1, fj2 = np.nan_to_num(f1).argmax(1), np.nan_to_num(f2).argmax(1); fseen = ~np.isnan(f1[:, 0]) & ~np.isnan(f2[:, 0])
clean = test & twice & ~any_mark & (top1 == 0) & (top2 == 0); calm1 = test & asked & ~any_mark & (none > .8)
for kind in ALL:
    a, b, c, d, best = used[kind]; yes_all = test & asked & marked[kind]; yes = yes_all & twice & (top1 > 0) & (top2 > 0); agreed = test & twice & read(top1, kind) & read(top2, kind)
    print(f"\n== {kind}: own posts {a} yes {b} no, public comments {c} yes {d} no; chosen in training " + ", ".join(f"{k}: AUC {r[0]:.3f} C={r[1]} weight={r[2]}" for k, r in best.items()))
    for name, s in scores[kind].items():
        auc = roc_auc_score(np.r_[np.ones(yes.sum()), np.zeros(clean.sum())], np.r_[s[yes], s[clean]]) if yes.sum() > 5 else float("nan")
        print(f"  [{name}] test AUC {auc:.3f}")
        for rate in RATES:
            hit = s > cut(s, rate); flag = held & hit & fseen; missing = int((held & hit & ~fseen).sum())
            print(f"    {rate} per 1,000: marked {of(hit[yes_all])}, marked and both judges see harm {of(hit[yes])}, both judges say {kind} {of(hit[agreed])}; flagged ordinary posts: both say {kind} {of(read(fj1[flag], kind) & read(fj2[flag], kind))}, both see harm {of((fj1[flag]>0)&(fj2[flag]>0))}, neither {of((fj1[flag]==0)&(fj2[flag]==0))}" + (f", unread {missing}" if missing else "")
                  + "; by mistake among calm " + ", ".join(f"{q} {of(hit[calm1 & (part == q)])}" for q in ("new", "talk", "strong", "fediverse")))
    name = "both rounds" if "both rounds" in scores[kind] else "public" if "public" in scores[kind] else "own"; s = scores[kind][name]
    for mark, kk in KIND_OF.items():
        m = test & np.array([mark in marks(i) for i in range(n)])
        if (kk == kind or (kind == "abuse" and kk != "self-harm")) and m.sum(): print(f"     {mark}: {m.sum()} test posts, flagged at 5 per 1,000 {of(s[m] > cut(s, 5))}, at 1 {of(s[m] > cut(s, 1))}")

print("\n== Hashtags as words, on the posts whose hashtags show words by their capitals")
pairs = np.array([(p["of"], i) for i, p in enumerate(posts) if p["part"] == "spelled"]).reshape(-1, 2); written, spelled = pairs[:, 0], pairs[:, 1]
sense = saved(json.load(open(f"{here}/../../topic-model/sense-classifier.json"))); sexual = chance(line(sense)) > .79
print(f"  {len(pairs)} posts, {int(natural[written].sum())} of them ordinary; the sexual check answers otherwise on {of(sexual[written] != sexual[spelled])}, sexual as written {int(sexual[written].sum())}, as words {int(sexual[spelled].sum())}")
for kind in ALL:
    name = "both rounds" if "both rounds" in scores[kind] else "own"; s = scores[kind][name]; m = marked[kind][written]; o = held[written]
    both = f"AUC marked against ordinary: as written {roc_auc_score(np.r_[np.ones(m.sum()), np.zeros(o.sum())], np.r_[s[written][m], s[written][o]]):.3f}, as words {roc_auc_score(np.r_[np.ones(m.sum()), np.zeros(o.sum())], np.r_[s[spelled][m], s[spelled][o]]):.3f}; " if m.sum() > 4 and o.sum() else ""
    c5 = cut(s, 5); print(f"  {kind}: {both}marked and flagged {of(s[written][m] > c5)} -> {of(s[spelled][m] > c5)}, ordinary and flagged {of(s[written][o] > c5)} -> {of(s[spelled][o] > c5)}")

print("\n== The old filter's phrases")
MARK = {"anti-black harassment": "antiblack-harassment", "white supremacy": "white-supremacy", "misogynoir": "misogynoir", "death threat": "threat", "ableism": "ableism", "fatphobia": "fatphobia", "targeted harassment": "rude"}
letters = [re.sub(r"[^a-z]+", "", posts[i]["text"].lower()) if own[i] else "" for i in range(n)]
for i in np.flatnonzero(part == "phrase"):
    phrase = posts[i]["text"]; bare = re.sub(r"[^a-z]+", "", phrase); exact = np.array([bare in l for l in letters]); near = X @ X[i]
    out = f"  {phrase}: the exact words in {int((exact & held).sum())} of {int(held.sum())} ordinary and {int((exact & any_mark).sum())} of {int(any_mark.sum())} marked posts"
    if phrase in MARK:
        kind = KIND_OF[MARK[phrase]]; m = test & np.array([MARK[phrase] in marks(k) for k in range(n)]); s = scores[kind]["both rounds"]; auc = lambda z: roc_auc_score(np.r_[np.ones(m.sum()), np.zeros(held.sum())], np.r_[z[m], z[held]])
        if m.sum() > 3: out += f"; {MARK[phrase]} posts against ordinary, AUC: nearness to the phrase {auc(near):.3f}, taught {kind} {auc(s):.3f}; caught at 5 per 1,000: nearness {of(near[m] > cut(near, 5))}, taught {of(s[m] > cut(s, 5))}"
    print(out)

for kind in ALL:
    for name in ("public", "both rounds") if "public" in lines[kind] else ("own", "both rounds"):
        if name not in lines[kind]: continue
        w = lines[kind][name]; W = np.vstack([np.zeros_like(w), w]); scale = float(np.abs(W).max() / 32767); Q = np.round(W / scale).astype("<i2"); s = scores[kind][name]
        blob = base64.b64encode(Q[1].tobytes()).decode(); print("WEIGHTS", json.dumps({"kind": kind, "way": name, "scale": scale, "cuts": [round(float(cut(s, r)), 5) for r in RATES], "sha256": hashlib.sha256(Q[1].tobytes()).hexdigest()}))
        for i in range(0, len(blob), 400): print("W", i // 400, blob[i:i+400])
