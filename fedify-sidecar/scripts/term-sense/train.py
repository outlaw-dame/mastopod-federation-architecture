"""Trains the sense classifier on two judges and two labelers, and scores it on authors kept out of all training. Prints totals and weights, no post."""
import base64, collections, glob, hashlib, json, sys
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.neural_network import MLPClassifier
from sklearn.metrics import roc_auc_score

posts = json.load(open("posts.json")); n = len(posts)
hand = [l.rstrip("\n").split("\t") for l in open(sys.argv[1], encoding="utf-8") if l.strip() and not l.startswith("#")]
old = json.load(open(sys.argv[2]))
num = lambda path: np.array([np.nan if v is None else v for v in json.load(open(path))], dtype=float)
j1, j2 = num("judge1.json"), num("judge2.json")
hy = np.array([int(h[2]) for h in hand])
fold = np.array([int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 for p in posts])
term = np.array([p["term"] for p in posts]); source = np.array([p["source"] for p in posts]); net = np.array([p["net"] for p in posts])
picture = np.array([p["picture"] for p in posts]); learned = np.array([p["learned"] for p in posts])
has = lambda who, *values: np.array([any(v in values for v in p[who]) for p in posts])
ADULT = ("porn", "sexual")
FIFTEEN = "cum furry cock pussy femboy femboys femboi femboyz futa incest gaysex pegging scat gooner goonerz".split()
mine = np.isin(term, FIFTEEN)
pct = lambda a, b: f"{100*a/b:.0f}% of {b}" if b else "none"
rate = lambda mask: f"{100*mask.mean():.1f}% of {mask.size}" if mask.size else "none"

# Bluesky's labeler looks at every picture and at no words. Unmarked says "not adult" for a picture, nothing for words.
bsky, black = has("bluesky", *ADULT), has("blacksky", *ADULT)
label = np.full(n, np.nan)
label[picture & (net == "at")] = 0
label[has("blacksky", "nudity")] = 0
label[has("bluesky", "sexual-figurative")] = np.nan
label[bsky | black] = 1
yes = lambda j: j >= .5
both = ~np.isnan(j1) & ~np.isnan(j2)

print("\n== How far they agree")
print(f"two judges on {both.sum()} posts: same answer {rate((yes(j1) == yes(j2))[both])}; both sexual {(yes(j1)&yes(j2)&both).sum()}, only the first {(yes(j1)&~yes(j2)&both).sum()}, only the second {(~yes(j1)&yes(j2)&both).sum()}")
for name, m in (("new posts", source == "new"), ("all posts", source != "x")):
    k = m & picture & (net == "at") & ~np.isnan(j1) & ~np.isnan(label)
    a, b = yes(j1[k]), label[k] == 1
    print(f"words (first judge) and picture (labelers), {name} with a picture: same {rate(a == b)}; both sexual {(a&b).sum()}, only the words {(a&~b).sum()}, only the picture {(~a&b).sum()}, neither {(~a&~b).sum()}")
k = picture & (net == "at") & has("blacksky", "porn", "sexual", "nudity")
print(f"marked by Blacksky's people, with a picture: {k.sum()}, of those Bluesky marks something adult or nude {rate(has('bluesky','porn','sexual','nudity','sexual-figurative')[k])}")
for v in ("porn", "sexual", "nudity"):
    m = k & has("blacksky", v); print(f"  Blacksky {v}: Bluesky says " + ", ".join(f"{b} {(m & has('bluesky', b)).sum()}" for b in ("porn", "sexual", "nudity", "sexual-figurative")) + f", nothing {(m & ~has('bluesky','porn','sexual','nudity','sexual-figurative')).sum()}")

v = {}
for path in glob.glob("v-gemma-*.json"): v.update(json.load(open(path)))
x = np.array([v[str(i)] for i in range(n + len(hand))], dtype=np.float32); x /= np.linalg.norm(x, axis=1, keepdims=True)
X, H = x[:n], x[n:]
raw = np.frombuffer(base64.b64decode(old["weights"]), "<i2").reshape(len(old["categories"]), old["dims"] + 1) * old["scale"]
row = raw[old["categories"].index("sexual")]
sig = lambda z: 1 / (1 + np.exp(-z))
now, now_hand, now_cut = sig(X @ row[:-1] + row[-1]), sig(H @ row[:-1] + row[-1]), old["cut"]

test = fold == 0; train = ~test & ~np.isnan(j1)
words = np.full(n, np.nan); words[both & yes(j1) & yes(j2)] = 1; words[both & ~yes(j1) & ~yes(j2)] = 0
whole = words.copy(); whole[label == 1] = 1; whole[(words == 0) & has("bluesky", "sexual-figurative")] = np.nan
# What to learn: the first judge where it is sure, the second where it isn't.
sure = (j1 >= .8) | (j1 <= .2)
judges = np.where(sure, j1, np.where(np.isnan(j2), np.nan, (j1 + j2) / 2)); judges[(judges > .35) & (judges < .65)] = np.nan
t_sure = np.where(sure, j1, np.nan)
t_ties = np.where(np.isnan(judges) & ~np.isnan(label), label, judges)
t_drop = np.where(~np.isnan(judges) & (judges < .5) & (label == 1), np.nan, judges)
t_drop = np.where(~np.isnan(t_drop) & (t_drop >= .5) & (label == 0) & ~np.isnan(j2) & (j2 < .5), np.nan, t_drop)
t_whole = np.where(label == 1, 1, judges)
targets = {"first judge": t_sure, "two judges": judges, "labels break ties": t_ties, "disputed left out": t_drop, "marked means sexual": t_whole}
print(f"\n{train.sum()} posts to learn from, {(test & ~np.isnan(words)).sum()} test posts both judges agree on ({(test & (words==1)).sum()} sexual), {(test & both & np.isnan(words)).sum()} they don't; learned from before: {(test & learned).sum()}")

def lr(C): return lambda a, t: LogisticRegression(max_iter=4000, C=C, class_weight="balanced").fit(a, t)
def net_(a, t): return MLPClassifier((64,), alpha=3e-2, early_stopping=True, max_iter=200, random_state=1).fit(a, t)
def cut_at(score, everyday, wrong): return float(np.quantile(score[everyday], 1 - wrong, method="higher"))
def line(score, cut, m=slice(None)):
    out = []
    for name, truth in (("words", words), ("whole post", whole)):
        t = np.zeros(n, bool); t[m] = True; t &= test
        out.append(f"{name}: caught {rate((score > cut)[t & (truth == 1)])}, wrong {rate((score > cut)[t & (truth == 0)])}")
    return "; ".join(out)
auc = lambda score, truth, m: roc_auc_score(truth[m & ~np.isnan(truth)], score[m & ~np.isnan(truth)])
everyday_train = train & (judges < .5) & ~(label == 1)

print("\n== On the test posts (cut set on training authors, 2% of everyday posts wrong)")
fresh = ~learned
print(f"NOW cut {now_cut}: AUC {auc(now, words, test):.3f} | {line(now, now_cut)}\n   fresh posts: {line(now, now_cut, fresh)}")
results = {}
for name, target in targets.items():
    ok = train & ~np.isnan(target); t = (target >= .5).astype(int)
    for kind, make in (("C=3", lr(3)), ("C=10", lr(10)), ("C=30", lr(30)), ("small network", net_)):
        cv = np.full(n, np.nan)
        for f in (1, 2, 3, 4): cv[fold == f] = make(X[ok & (fold != f)], t[ok & (fold != f)]).predict_proba(X[fold == f])[:, 1]
        cut = cut_at(cv, everyday_train, .02)
        m = make(X[ok], t[ok]); p = m.predict_proba(X)[:, 1]
        good = train & (judges >= .5)
        results[name, kind] = (float((cv[good] > cut).mean()), cut, p, m, cv, ok.sum())
        print(f"{name}, {kind} ({ok.sum()} posts): cut {cut:.3f}, training authors caught {100*results[name,kind][0]:.1f}% | AUC {auc(p, words, test):.3f} | {line(p, cut)} | hand-written AUC {roc_auc_score(hy, m.predict_proba(H)[:, 1]):.3f}")

def details(title, score, cut, h):
    print(f"\n== {title}, cut {cut:.3f}")
    print("all: " + line(score, cut)); print("the 15 words: " + line(score, cut, mine)); print("the 15 words, fresh posts: " + line(score, cut, mine & fresh))
    k = test & mine & ~np.isnan(j1); print(f"the 15 words, first judge alone (as measured before): caught {rate((score > cut)[k & yes(j1)])}, wrong {rate((score > cut)[k & ~yes(j1)])}")
    k = test & (j1 <= .05) & (j2 <= .05); print(f"both judges sure it is everyday, still blocked: {rate((score > cut)[k])}")
    k = test & both & np.isnan(words); print(f"judges disagree: blocked {rate((score > cut)[k])}")
    for t in FIFTEEN:
        a, b = test & (term == t) & (words == 1), test & (term == t) & (words == 0)
        print(f"  {t}: caught {(score[a] > cut).sum()}/{a.sum()}, wrong {(score[b] > cut).sum()}/{b.sum()}")
    for who in ("bluesky", "blacksky"):
        for val in ("porn", "sexual", "nudity", "sexual-figurative"):
            m = (test if who == "bluesky" else (test | (source == "blacksky"))) & has(who, val)
            if m.sum(): print(f"  {who} {val}: blocked {rate((score > cut)[m])}; words sexual by both judges: blocked {rate((score > cut)[m & (words == 1)])}, everyday: {rate((score > cut)[m & (words == 0)])}")
    for name, m in (("words only", ~picture), ("with a picture", picture), ("fediverse", net == "ap"), ("bluesky", net == "at")): print(f"  {name}: {line(score, cut, m)}")
    print(f"  hand-written: missed {((h <= cut) & (hy == 1)).sum()} of {hy.sum()}, wrong {((h > cut) & (hy == 0)).sum()} of {(hy == 0).sum()}")
details("NOW", now, now_cut, now_hand)
(name, kind), best = max(results.items(), key=lambda r: r[1][0] if r[0][1] != "small network" else -1)
(nname, nkind), nbest = max(results.items(), key=lambda r: r[1][0] if r[0][1] == "small network" else -1)
for title, (score, cut, p, m, cv, k) in ((f"BEST {name}, {kind}", best), (f"BEST NETWORK {nname}", nbest)): details(title, p, cut, m.predict_proba(H)[:, 1])
_, cut, p, model, cv, used = best
for wrong in (.01, .03, .05):
    c = cut_at(cv, everyday_train, wrong); print(f"best at {100*wrong:g}% wrong: cut {c:.3f}, {line(p, c)} | the 15 words: {line(p, c, mine)}")
print("\n== If the filter also read the labelers' marks on the post")
k = test & mine & (source == "new") & (net == "at") & ~np.isnan(j1)
print(f"new Bluesky posts with one of the 15 words: {k.sum()}, with a picture {rate(picture[k])}, marked porn or sexual {rate((label == 1)[k])}; of the marked, the words alone are blocked {rate((p > cut)[k & (label == 1)])}")
rng = np.random.default_rng(1); ok = train & ~np.isnan(targets[name]); t = (targets[name] >= .5).astype(int); C = int(kind[2:])
for share in (.33, .66):
    s = ok & (rng.random(n) < share); q = lr(C)(X[s], t[s]).predict_proba(X)[:, 1]
    print(f"with {share} of the posts to learn from: test AUC {auc(q, words, test):.3f}")
W = np.hstack([model.coef_, model.intercept_[:, None]]); W = np.vstack([np.zeros_like(W), W]); scale = float(np.abs(W).max() / 32767); Q = np.round(W / scale).astype("<i2")
blob = base64.b64encode(Q.tobytes()).decode()
print("WEIGHTS", json.dumps({"target": name, "kind": kind, "dims": X.shape[1], "scale": scale, "cut": round(cut, 3), "sha256": hashlib.sha256(Q.tobytes()).hexdigest(), "posts": int(used)}))
for i in range(0, len(blob), 400): print("W", i // 400, blob[i:i+400])
