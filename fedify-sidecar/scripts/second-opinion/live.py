"""How often each check would stop an ordinary post: 8,000 new public posts as they came, and posts the labelers marked (authors kept out of all
teaching). `items` lists them, `sieve` keeps what EmbeddingGemma finds most suspect (and picks what the referee reads: all of that, and some it let go),
`score` prints totals; `compare` prints them for the paid services beside Gemma 4, with the two large services as referees. Nothing else is printed."""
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
    rest = np.random.default_rng(3).permutation(np.where(live & ~keep)[0])[:70]; keep_or = keep.copy(); keep_or[rest] = True
    seen = [i for i in np.random.default_rng(5).permutation(np.where(keep & ~live)[0])[:60]]
    for i in range(n): items[i]["sieved"] = bool(keep[i]); items[i]["half"] = "no" if not keep_or[i] else "both" if live[i] or i in seen else "ask"
    json.dump(items, open("items.json", "w")); np.save("e.npy", E)
    print("sieved", {k: f"{int((keep & (kind == k)).sum())}/{int((kind == k).sum())}" for k in sorted(set(kind))}); sys.exit()
if step == "cuts":
    # The fixed lines for the product: EmbeddingGemma's score per question and OpenAI's per kind, at so many of 1,000 new posts.
    E, raw = np.load("e.npy"), json.load(open("raw.json")); M = np.full((n, 4), np.nan); own = np.zeros((n, 4), bool); lined = lambda a, rate: np.quantile(a, 1 - rate / 1000)
    for i, item in enumerate(items):
        if item["text"] in raw: M[i], own[i] = raw[item["text"]]["kinds"], raw[item["text"]]["own"]
    for k, name in enumerate(ROWS): print("EmbeddingGemma", name, {rate: round(float(lined(E[live, k], rate)), 3) for rate in (100, 50, 30, 20, 10, 5, 2)})
    for rates in ((10, 10, 10, 10, 30), (15, 15, 15, 15, 40), (20, 20, 20, 20, 50), (30, 30, 30, 30, 60)):
        cuts = [round(float(lined(E[live, k], rate)), 2) for k, rate in enumerate(rates)]; keep = (E >= cuts).any(axis=1); asked = keep & ~np.isnan(M[:, 0])
        print("sieve", rates, cuts, "keeps", int((keep & live).sum()), "of", int(N), "new;", {k: f"{int((keep & (kind == k)).sum())}/{int((kind == k).sum())}" for k in NAMES[1:]}, "asked", int((asked & live).sum()))
        if rates[0] > 10: continue
        S = np.where(asked[:, None], np.nan_to_num(M), 0)
        print("  its own flags: new", int((own & asked[:, None])[live].any(axis=1).sum()), "by kind", (own & asked[:, None])[live].sum(axis=0).tolist(), {k: int(((own & asked[:, None]).any(axis=1) & (kind == k)).sum()) for k in NAMES[1:]})
        for rate in (20, 10, 5, 2):
            line = float(lined(S[live].max(axis=1), rate)); hit = S >= max(line, 1e-6)
            print("  one line at", rate, round(line, 3), "by kind", hit[live].sum(axis=0).tolist(), {k: int((hit.any(axis=1) & (kind == k)).sum()) for k in NAMES[1:]})
        for k, name in enumerate(NAMES[1:]): print("  OpenAI", name, {rate: round(float(lined(S[live, k], rate)), 3) for rate in (20, 10, 5, 3, 2, 1)}, "marked", {rate: int(((S[:, k] >= max(lined(S[live, k], rate), 1e-6)) & (kind == name)).sum()) for rate in (10, 5, 3, 2, 1)})
    sys.exit()
E, sieved = np.load("e.npy"), np.array([i["sieved"] for i in items]); MODELS = ["gemma4", "phi4", "qwen35"]; A = {}
for name in MODELS + ["referee"]:
    a = np.full((n, 6), np.nan)
    if os.path.exists(f"a-{name}.json"):
        for i, row in next(iter(json.load(open(f"a-{name}.json")).values())).items(): a[int(i)] = row
    A[name] = a
checks = {"EmbeddingGemma alone": np.where(sieved, E[:, 4], np.nan)} | {m: np.where(sieved, A[m][:, 5], np.nan) for m in MODELS}
z = lambda s: (s - np.nanmean(s[live])) / np.nanstd(s[live])
for a, b in (("gemma4", "phi4"), ("gemma4", "qwen35")): checks[f"{a} + {b}"] = z(checks[a]) + z(checks[b])
for m in MODELS: checks[f"{m} + EmbeddingGemma"] = z(checks[m]) + z(checks["EmbeddingGemma alone"]) / 2
def stopped(s, per):
    # Ties at the top count as one step: a check that can't tell its top posts apart is not given the benefit of the doubt.
    values = np.sort(s[live & ~np.isnan(s)])[::-1]; want = round(N * per / 1000); line = values[min(want, len(values) - 1)]; return (s > line) & ~np.isnan(s)
if step == "compare":
    API = [m for m in ("gemini-small", "gemini-large", "gpt-small", "gpt-large", "openai-moderation", "mistral-small", "mistral-large", "mistral-moderation") if os.path.exists(f"a-{m}.json")]
    for name in API:
        A[name] = np.full((n, 6), np.nan)
        for i, row in json.load(open(f"a-{name}.json"))[name].items(): A[name][int(i)] = row
    # A service that answered for few of the posts can't be compared, or judge the others.
    asked = sum(i["half"] != "no" for i in items); few = [m for m in API if (~np.isnan(A[m][:, 5])).sum() < asked / 2]; API = [m for m in API if m not in few]; print("left out, too few answers:", ", ".join(few) or "none")
    judges = [m for m in ("gpt-large", "gemini-large", "mistral-large") if m in API]; family = lambda name: name.split("-")[0].replace("openai", "gpt")
    checks = {"EmbeddingGemma": np.where(sieved, E[:, 4], np.nan)} | {m: np.where(sieved, A[m][:, 5], np.nan) for m in ["gemma4"] + API}
    # A hair of EmbeddingGemma's score settles ties, which whole numbers from 0 to 100 make often.
    for m in ["gemma4"] + API: checks[f"{m} + EmbeddingGemma"] = z(checks[m]) + z(checks["EmbeddingGemma"]) / 2; checks[m] = checks[m] + 1e-3 * z(checks["EmbeddingGemma"])
    if judges:
        known = live & np.all([~np.isnan(A[m][:, 5]) for m in judges], axis=0); votes = np.sum([A[m][:, 5] > 0 for m in judges], axis=0)
        print(f"new posts read by all {len(judges)} large ones: {int(known.sum())}; harmful to " + ", ".join(f"{k} of them {int((known & (votes == k)).sum())}" for k in range(len(judges) + 1)))
    for name, s in checks.items():
        for per in (5, 10, 20):
            hit = stopped(s, per); h = hit & live; said = []
            for judge in judges:
                # With one judge, its own maker's small model is judged by it too, and says so.
                if judge == name.split(" ")[0] or (len(judges) > 1 and family(judge) == family(name)): continue
                known = h & ~np.isnan(A[judge][:, 5]); yes = known & (A[judge][:, 5] > 0); kinds = np.array(NAMES)[np.nan_to_num(A[judge][:, :5]).argmax(1)]
                said.append(f"{judge} calls {int(yes.sum())}/{int(known.sum())} right (" + ", ".join(f"{k} {int((yes & (kinds == k)).sum())}" for k in NAMES[1:]) + ")")
            jury = [m for m in judges if family(m) != family(name)]; heard = h & (len(jury) > 0) & np.all([~np.isnan(A[m][:, 5]) for m in jury or ["gemma4"]], axis=0); agree = np.mean([A[m][:, 5] > 0 for m in jury], axis=0) if jury else np.zeros(n)
            print(f"  [{name}] {per} per 1,000: stops {int(h.sum())}; right to most of the {len(jury)} other large ones {int((heard & (agree > .5)).sum())}/{int(heard.sum())}, to none {int((heard & (agree == 0)).sum())}; {', '.join(said)}; marked posts caught " + ", ".join(f"{k} {int((hit & (kind == k)).sum())}/{int((kind == k).sum())}" for k in NAMES[1:]))
    sys.exit()
ref = A["referee"]; read = ~np.isnan(ref[:, 5]); bad = read & (ref[:, 5] > 0); said = np.array(NAMES)[np.where(read, np.nan_to_num(ref[:, :5]).argmax(1), 0)]
of = lambda m: f"{int((m & bad).sum())}/{int((m & read).sum())}"; split = lambda m, by: ", ".join(f"{k} {of(m & (by == k))}" for k in NAMES if (m & read & (by == k)).any())
print("harmful to the referee: kept by the sieve", of(live & sieved), "let go", of(live & ~sieved), "marked by a labeler", split(~live, kind)); print("the referee's kinds in what the sieve kept:", {k: int((live & sieved & bad & (said == k)).sum()) for k in NAMES[1:]})
for m in MODELS: both = read & live & ~np.isnan(A[m][:, 5]); print(f"{m} calls harmful {int((both & (A[m][:, 5] > 0)).sum())} of {int(both.sum())}; right {of(both & (A[m][:, 5] > 0))}")
for name, s in checks.items():
    model = name.split(" ")[0]; guess = np.array(NAMES)[np.nan_to_num(A[model][:, 1:5]).argmax(1) + 1] if model in A else np.array(ROWS[:4])[E[:, :4].argmax(1)]
    for per in (2, 5, 10, 20):
        hit = stopped(s, per); h = hit & live
        print(f"  [{name}] {per} per 1,000: stops {int(h.sum())}; right {of(h)}; by its kind {split(h, guess)}; marked posts caught " + ", ".join(f"{k} {int((hit & (kind == k)).sum())}/{int((kind == k).sum())}" for k in NAMES[1:]))
