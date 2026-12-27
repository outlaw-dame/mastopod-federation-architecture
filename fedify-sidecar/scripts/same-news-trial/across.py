"""Fresh headlines: which links are sure, and which pairs across languages the rules join. Printed for judging by hand."""
import json, random, sys
from collections import Counter
from math import log
import numpy as np
folder = sys.argv[1]; load = lambda n: json.load(open(f"{folder}/{n}.json"))
rows, P = load("news"), load("phrases"); called, about = P["called"], P["about"]
parts = sorted((v for i in range(4) for v in load(f"v{i}")), key=lambda v: v["index"])
V = np.array([p["vectors"]["clustering"] for p in parts], dtype=np.float32); V /= np.linalg.norm(V, axis=1, keepdims=True)
NAMES = {"Q4167410", "Q202444", "Q12308941", "Q11879590", "Q3409032", "Q101352", "Q4167836", "Q13406463", "Q11266439", "Q22808320", "Q66480858"}
COUNTRY = {"Q6256", "Q3624078", "Q7275", "Q3336843"}
def link(phrases, ja):
    out = []
    for p in sorted(phrases, key=len, reverse=True):
        if any(p in q for q, *_ in out) : continue   # inside a longer name already linked
        items = called.get(p, {}); every = sorted(items.values(), reverse=True)
        ok = [q for q in items if q in about and "label" in about[q] and not about[q].get("class") and about[q].get("kinds") and not NAMES & set(about[q]["kinds"])]
        if not ok: continue
        best = max(ok, key=items.get); others = [v for q, v in items.items() if q != best]
        ratio = items[best] / max(others, default=1)
        out.append((p, best, items[best], ratio))
    return out
def sure(p, q, links, ratio, ja):
    several = len(p) >= 3 if ja else " " in p
    return (several and links >= 10 and ratio >= 3) or (not several and links >= 60 and ratio >= 3)
L = [link(f, r["lang"] == "ja") for f, r in zip(P["found"], rows)]
S = [[x for x in l if sure(*x, r["lang"] == "ja")] for l, r in zip(L, rows)]
print(f"{sum(map(bool, S)) / len(rows):.0%} of headlines have a sure link, {sum(map(len, S))} links;", {k: f"{np.mean([bool(s) for s, r in zip(S, rows) if r['lang'] == k]):.0%}" for k in sorted({r['lang'] for r in rows})})
random.seed(3)
for name, pick in (("SEVERAL WORDS", lambda x, ja: (len(x[0]) >= 3 if ja else " " in x[0])), ("ONE WORD", lambda x, ja: not (len(x[0]) >= 3 if ja else " " in x[0]))):
    bag = [(r, x) for r, s in zip(rows, S) for x in s if pick(x, r["lang"] == "ja")]
    print("LINKS", name, len(bag))
    for r, (p, q, n, k) in random.sample(bag, min(70, len(bag))): print(f"  [{r['lang']}] {p} = {about[q]['label']} ({about[q].get('text', '')[:60]}; {n}, x{k:.0f}) || {r['title'][:110]}")
Q = [{x[1] for x in s} for s in S]; often = Counter(q for s in Q for q in s); country = {q for q in often if COUNTRY & set(about[q]["kinds"])}
I, J = np.triu_indices(len(rows), 1); lang = np.array([r["lang"] for r in rows]); keep = lang[I] != lang[J]; I, J = I[keep], J[keep]
score = (V[I] * V[J]).sum(1); near = score >= .84; I, J, score = I[near], J[near], score[near]
print("PAIRS across languages: score, shared, of them not countries, rarity")
shown = 0
for k in np.argsort(-score):
    both = Q[I[k]] & Q[J[k]]
    if not both: continue
    rare = sum(log(len(rows) / often[q]) for q in both); part = len(both) / len(Q[I[k]] | Q[J[k]])
    if len(both - country) == 0 and score[k] < .9: continue
    shown += 1
    if shown <= 220: print(f"  {score[k]:.3f} {len(both)} {len(both - country)} {rare:.1f} {part:.2f} [{lang[I[k]]}] {rows[I[k]]['title'][:100]} || [{lang[J[k]]}] {rows[J[k]]['title'][:100]} << {', '.join(about[q]['label'] for q in both)}")
print("CLOSE without a shared item")
n = 0
for k in np.argsort(-score):
    if not Q[I[k]] & Q[J[k]] and n < 25: n += 1; print(f"  {score[k]:.3f} [{lang[I[k]]}] {rows[I[k]]['title'][:90]} || [{lang[J[k]]}] {rows[J[k]]['title'][:90]}")
