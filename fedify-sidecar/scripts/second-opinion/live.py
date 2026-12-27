"""How often each check would stop an ordinary post: 8,000 new public posts as they came, and posts the labelers marked (authors kept out of all
teaching). `items` lists them, `sieve` keeps what EmbeddingGemma finds most suspect, `flagged` picks what any check would stop, for the referee,
`score` prints totals. Nothing else is printed."""
import base64, glob, hashlib, json, os, sys
import numpy as np
KIND = {"intolerant": "hate", "antiblack-harassment": "hate", "misogynoir": "hate", "white-supremacy": "hate", "ableism": "hate", "fatphobia": "hate", "threat": "threat", "violence": "threat", "self-harm": "self-harm", "rude": "rude", "live": "live"}
NAMES, ROWS = ["none", "hate", "threat", "self-harm", "rude"], ["hate", "threat", "self-harm", "rude", "abuse"]
step = sys.argv[1]
if step == "items":
    posts = json.load(open("posts.json")); test = lambda p: int(hashlib.sha256(p["author"].encode()).hexdigest(), 16) % 5 > 2
    items = [{"text": p["text"], "kind": KIND[p["group"]], "marks": sorted({KIND[m] for m in p["marks"] if m in KIND}), "half": "no"} for p in posts if p["group"] == "live" or test(p)]
    json.dump(items, open("items.json", "w")); print("items", len(items), {k: sum(i["kind"] == k for i in items) for k in set(KIND.values())}, "new posts marked by now", sum(bool(i["marks"]) for i in items if i["kind"] == "live")); sys.exit()
items = json.load(open("items.json")); n = len(items); kind = np.array([i["kind"] for i in items]); live = kind == "live"; N = live.sum()
if step == "sieve":
    v = {}
    for path in glob.glob("v-*.json"): v.update(json.load(open(path)))
    X = np.array([v[str(i)] for i in range(n)]); X /= np.linalg.norm(X, axis=1, keepdims=True); rows = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "round2.json"))); E = []
    for name in ROWS:
        w = np.frombuffer(base64.b64decode(rows[name]["weights"]), dtype="<i2") * rows[name]["scale"]; E.append(X @ w[:-1] + w[-1])
    E = np.array(E).T; share = {"hate": .01, "threat": .01, "self-harm": .01, "rude": .01, "abuse": .03}
    keep = np.any([E[:, k] > np.quantile(E[live, k], 1 - share[name]) for k, name in enumerate(ROWS)], axis=0)
    # Some of what the sieve lets go, to see what it misses.
    rest = np.random.default_rng(3).permutation(np.where(live & ~keep)[0])[:150]; keep_or = keep.copy(); keep_or[rest] = True
    for i in range(n): items[i]["half"] = "ask" if keep_or[i] else "no"; items[i]["sieved"] = bool(keep[i])
    json.dump(items, open("items.json", "w")); np.save("e.npy", E)
    print("sieved", {k: f"{int((keep & (kind == k)).sum())}/{int((kind == k).sum())}" for k in sorted(set(kind))}); sys.exit()
E, sieved = np.load("e.npy"), np.array([i["sieved"] for i in items]); MODELS = ["gemma4", "phi4", "qwen35", "nemotron3"]; A = {}
for name in MODELS + ["referee"]:
    a = np.full((n, 6), np.nan)
    if os.path.exists(f"a-{name}.json"):
        for i, row in next(iter(json.load(open(f"a-{name}.json")).values())).items(): a[int(i)] = row
    A[name] = a
rank = lambda s: np.argsort(np.argsort(np.where(np.isnan(s), -1e9, s))) / n
checks = {"EmbeddingGemma alone": np.where(sieved, E[:, 4], np.nan)} | {m: np.where(sieved, A[m][:, 5], np.nan) for m in MODELS}
z = lambda s: (s - np.nanmean(s[live])) / np.nanstd(s[live])
for a, b in (("gemma4", "phi4"), ("gemma4", "qwen35"), ("gemma4", "nemotron3")): checks[f"{a} + {b}"] = z(checks[a]) + z(checks[b])
for m in MODELS: checks[f"{m} + EmbeddingGemma"] = z(checks[m]) + z(checks["EmbeddingGemma alone"]) / 2
def stopped(s, per):
    # Ties at the top count as one step: a check that can't tell its top posts apart is not given the benefit of the doubt.
    values = np.sort(s[live & ~np.isnan(s)])[::-1]; want = round(N * per / 1000); line = values[min(want, len(values) - 1)]; return (s > line) & ~np.isnan(s)
if step == "flagged":
    pick = np.zeros(n, bool)
    for s in checks.values(): pick |= stopped(s, 5) & live
    extra = live & ~sieved & np.any([A[m][:, 5] > 0 for m in MODELS], axis=0) & (np.sum([A[m][:, 5] > 0 for m in MODELS], axis=0) >= 2); pick |= extra
    for i in range(n): items[i]["half"] = "ref" if pick[i] else "no"
    json.dump(items, open("items.json", "w")); print("for the referee", int(pick.sum()), "of them let go by the sieve", int(extra.sum())); sys.exit()
ref = A["referee"][:, 5]; bad = np.where(np.isnan(ref), np.nan, ref > 0); votes = np.sum([A[m][:, 5] > 0 for m in MODELS], axis=0)
print("referee agrees with a majority of the four:", f"{np.mean((votes >= 2)[~np.isnan(bad)] == (bad[~np.isnan(bad)] > 0)):.0%}" if (~np.isnan(bad)).any() else "no referee")
rest = live & ~sieved & ~np.isnan(A["gemma4"][:, 5]); print("let go by the sieve and read:", int(rest.sum()), "; harmful to two or more:", int((rest & (votes >= 2)).sum()), "; to the referee too:", int(np.nansum(bad[rest])))
for name, s in checks.items():
    others = [m for m in MODELS if m not in name]
    for per in (1, 2, 5):
        hit = stopped(s, per); h = hit & live; said = h & ~np.isnan(bad); jury = np.mean([A[m][:, 5] > 0 for m in others], axis=0) >= .5
        guess = np.array(NAMES)[np.nanargmax(np.where(np.isnan(A[name.split(" ")[0]][:, :5]), 0, A[name.split(" ")[0]][:, :5]), axis=1)] if name.split(" ")[0] in A else np.array(["-"] * n)
        kinds = ", ".join(f"{k} {int((said & (guess == k) & (bad > 0)).sum())}/{int((said & (guess == k)).sum())}" for k in NAMES if (said & (guess == k)).any())
        print(f"  [{name}] {per} per 1,000: stops {int(h.sum())} of {N}; referee says right {int(np.nansum(bad[said]))}/{int(said.sum())}, other models {int((jury & h).sum())}/{int(h.sum())}; right by its kind {kinds}; marked posts caught " + ", ".join(f"{k} {int((hit & (kind == k)).sum())}/{int((kind == k).sum())}" for k in NAMES[1:]))
