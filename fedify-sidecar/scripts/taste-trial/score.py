"""Scores (1) naming a post's subject, kind and tone from its vector, and (2) telling what made-up readers want from a few taps.
Posts scored are by authors never learned from, and only where both judges agree. Prints totals, no post."""
import glob, hashlib, json, sys, warnings
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import f1_score, roc_auc_score
warnings.filterwarnings("ignore")
quick = len(sys.argv) > 1
posts = json.load(open("posts.json")); n = len(posts)
j1, j2 = json.load(open("judge1.json")), json.load(open("judge2.json"))
def vectors(task):
    got = {}
    for path in glob.glob(f"v-{task}-*.json"): got.update(json.load(open(path)))
    x = np.array([got[str(i)] for i in range(n)]); return x / np.linalg.norm(x, axis=1, keepdims=True)
V = {task: vectors(task) for task in ("classification", "clustering")}
SIZES = dict(subject=13, kind=6, tone=4)
best = lambda j, q: np.array([int(np.argmax(a[q])) if q in a else -1 for a in j])
A, B = {q: best(j1, q) for q in SIZES}, {q: best(j2, q) for q in SIZES}
fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in posts])
net = np.array([p["net"] for p in posts]); english = np.array([p["lang"] == "en" for p in posts])
print("RESULT posts", n, "judged by both", int(sum(len(a) == 3 and len(b) == 3 for a, b in zip(j1, j2))))

P = {}  # the classifiers' chances for every post, each from classifiers that never saw its author
for q, size in SIZES.items():
    a, b = A[q], B[q]; both = (a >= 0) & (b >= 0); sure = both & (a == b)
    print(f"\nRESULT {q}: judges agree on {100*(a==b)[both].mean():.0f}% of {both.sum()}; shares", np.round(np.bincount(a[a >= 0], minlength=size) / max(1, (a >= 0).sum()), 2).tolist())
    P[q] = np.zeros((n, size)); x = V["classification"]
    for f in range(5):
        train, rest = (fold != f) & (a >= 0), fold == f
        if len(set(a[train])) < 2 or not rest.any(): continue
        m = LogisticRegression(C=3, max_iter=2000, class_weight="balanced").fit(x[train], a[train])
        P[q][np.ix_(rest, m.classes_)] = m.predict_proba(x[rest])
    guess = P[q].argmax(1); common = np.bincount(a[sure], minlength=size).argmax() if sure.any() else 0
    for name, mask in (("all", sure), ("fediverse", sure & (net == "ap")), ("ATProto", sure & (net == "at")), ("other languages", sure & ~english)):
        if mask.any(): print(f"RESULT {q} {name}: right {100*(guess==a)[mask].mean():.0f}% of {mask.sum()}, macro F1 {f1_score(a[mask], guess[mask], average='macro'):.2f}; always the commonest {100*(a[mask]==common).mean():.0f}%")
    for cut in (.6, .8):
        s = sure & (P[q].max(1) >= cut)
        if s.any(): print(f"RESULT {q} when at least {cut} sure: right {100*(guess==a)[s].mean():.0f}%, covers {100*s.sum()/sure.sum():.0f}%")

print("\n== Nearest posts")
known = (A["subject"] >= 0) & (A["subject"] != 12)
for task, x in V.items():
    i = np.where(known)[0]; s = x[i] @ x[i].T; np.fill_diagonal(s, -9); near = s.argmax(1); same = A["subject"][i] == A["subject"][i[near]]; top = s.max(1)
    print(f"RESULT {task}: the closest other post has the same subject {100*same.mean():.0f}%;", "closest tenth", f"{100*same[top >= np.quantile(top, .9)].mean():.0f}%", "farthest tenth", f"{100*same[top <= np.quantile(top, .1)].mean():.0f}%", "| by chance", f"{100*np.mean([(A['subject'][i]==c).mean()**2*1 for c in range(12)])*12:.0f}%")

print("\n== Made-up readers")
NEWS, SPORT, FILM, MUSIC, GAMES, TECH, SCI, ARTS, LIFE, ANIMALS, MONEY, SOCIAL = range(12)
S, K, T = A["subject"], A["kind"], A["tone"]
agree = lambda q: A[q] == B[q]
READERS = {  # what they mark more, what they mark less, which answers have to be certain when scoring
  "calm news, not angry news": ((S == NEWS) & (T == 3), (S == NEWS) & (T == 0), ("subject", "tone")),
  "facts, not opinions, in news": ((S == NEWS) & (K == 0), (S == NEWS) & (K == 1), ("subject", "kind")),
  "people's own stories, not promotion": (K == 4, K == 3, ("kind",)),
  "no sad posts, light ones": (T == 2, T == 1, ("tone",)),
  "no jokes, information": (K == 0, K == 2, ("kind",)),
  "arts and animals, not news": (np.isin(S, (ARTS, ANIMALS)), S == NEWS, ("subject",)),
  "games and tech, not sports": (np.isin(S, (GAMES, TECH)), S == SPORT, ("subject",)),
  "music, not film": (S == MUSIC, S == FILM, ("subject",)),
}
feats = np.hstack([P["subject"], P["kind"], P["tone"]])
x, c = V["classification"], V["clustering"]
def closest(v):
    def run(m, l, t, _): return np.sort(v[t] @ v[m].T, 1)[:, -3:].mean(1) - np.sort(v[t] @ v[l].T, 1)[:, -3:].mean(1)
    return run
def average(m, l, t, _): return x[t] @ x[m].mean(0) - x[t] @ x[l].mean(0)
def subject_only(m, l, t, _): return P["subject"][t] @ (P["subject"][m].mean(0) - P["subject"][l].mean(0))
def parts(m, l, t, _): return feats[t] @ (feats[m].mean(0) - feats[l].mean(0))
def personal(f, C):
    def run(m, l, t, _): return LogisticRegression(C=C, max_iter=500, class_weight="balanced").fit(f[np.r_[m, l]], np.r_[np.ones(len(m)), np.zeros(len(l))]).decision_function(f[t])
    return run
joined = np.hstack([x, feats])
def mix(m, l, t, r): z = lambda s: (s - s.mean()) / (s.std() + 1e-9); return z(closest(x)(m, l, t, r)) + z(parts(m, l, t, r))
def mixp(m, l, t, r): z = lambda s: (s - s.mean()) / (s.std() + 1e-9); return z(personal(x, 10)(m, l, t, r)) + z(parts(m, l, t, r))
WAYS = {"subject only": subject_only, "average of marked": average, "closest marked": closest(x), "closest marked (clustering)": closest(c), "subject+kind+tone": parts,
        "personal model": personal(x, 10), "personal model on all": personal(joined, 3), "closest + parts": mix, "personal + parts": mixp}
rng = np.random.default_rng(7); table = {}
for reader, (more, less, need) in READERS.items():
    certain = np.all([agree(q) for q in need], 0)
    for k in (1, 3, 5, 10, 20):
        got = {way: [] for way in WAYS}
        for _ in range(3 if quick else 40):
            # Taps and scored posts are by different authors.
            held = rng.permutation(5)[:2]; te = np.isin(fold, held)
            pm, pl = np.where(more & ~te)[0], np.where(less & ~te)[0]; tm, tl = np.where(more & te & certain)[0], np.where(less & te & certain)[0]
            if min(len(pm), len(pl)) < k or min(len(tm), len(tl)) < (1 if quick else 8): continue
            m, l, t = rng.choice(pm, k, False), rng.choice(pl, k, False), np.r_[tm, tl]; y = np.r_[np.ones(len(tm)), np.zeros(len(tl))]
            for way, run in WAYS.items(): got[way].append(roc_auc_score(y, run(m, l, t, rng)))
        for way, scores in got.items():
            if scores: table[(reader, k, way)] = (np.mean(scores), np.std(scores))
    print(f"RESULT reader \"{reader}\": {int(more.sum())} posts for more, {int(less.sum())} for less")
print("\nAverage over readers: chance that a wanted post ranks above an unwanted one (0.5 is a coin toss)")
for way in WAYS: print("RESULT", f"{way:30}", "  ".join(f"{k:2} each {np.mean([v[0] for (r, kk, w), v in table.items() if kk == k and w == way] or [0]):.3f}" for k in (1, 3, 5, 10, 20)))
for k in (3, 10):
    print(f"\nWith {k} taps each")
    for reader in READERS: print("RESULT", f"{reader:38}", "  ".join(f"{way}: {table[(reader, k, way)][0]:.2f}" for way in WAYS if (reader, k, way) in table))
