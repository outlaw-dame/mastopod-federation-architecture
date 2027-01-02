"""Scores every translation with COMET (wmt22-comet-da, Apache 2.0: a model trained on people's ratings of meaning) and chrF (shared letters). The prompt is chosen on the 'choose' posts, shown on the test posts."""
import collections, glob, json, os, re
import torch
from comet import download_model, load_from_checkpoint


def chrf(hyp, ref, n=6, beta=2):
    h, r, ps, rs = re.sub(r"\s+", "", hyp), re.sub(r"\s+", "", ref), [], []
    for k in range(1, n + 1):
        a, b = (collections.Counter(s[i:i + k] for i in range(len(s) - k + 1)) for s in (h, r))
        if a and b:
            both = sum((a & b).values()); ps.append(both / sum(a.values())); rs.append(both / sum(b.values()))
    p, q = (sum(x) / len(x) if x else 0 for x in (ps, rs))
    return 100 * (1 + beta**2) * p * q / (beta**2 * p + q) if p + q else 0


rows = list({(r["way"], r["variant"], r["pair"], r["i"]): r for f in sorted(glob.glob("out/**/*.json", recursive=True), key=lambda f: "/g-" in f) for r in [json.load(open(f))] if isinstance(r, list) for r in r if "way" in r}.values())
rows = [r for r in rows if re.search(os.environ.get("WAYS", "."), r["way"])]
done = [r for r in rows if r["answer"]]
print(len(rows), "translations,", len(rows) - len(done), "not answered", flush=True)
model = load_from_checkpoint(download_model("Unbabel/wmt22-comet-da"))
unique = sorted({(r["post"], r["answer"], r["people"]) for r in done}, key=lambda x: len(x[0]))
torch.set_num_threads(4)
scores = dict(zip(unique, model.predict([{"src": s, "mt": m, "ref": r} for s, m, r in unique], batch_size=16, gpus=0, progress_bar=False, num_workers=2).scores))
table = collections.defaultdict(list)
for r in done:
    r["comet"], r["chrf"] = 100 * scores[r["post"], r["answer"], r["people"]], chrf(r["answer"], r["people"])
    table[r["way"], r["variant"], r["part"], r["pair"]].append(r)
mean = lambda rs, k: sum(r[k] for r in rs) / len(rs)
ways = collections.defaultdict(list)
for w, v, *_ in table:
    if v not in ways[w]:
        ways[w].append(v)
for w, vs in ways.items():
    def chosen(v):
        sets = [mean(x, "comet") for (a, b, c, _), x in table.items() if (a, b, c) == (w, v, "choose")]
        return sum(sets) / len(sets) if sets else 0
    for v in vs:
        pairs = {p: x for (a, b, c, p), x in table.items() if (a, b, c) == (w, v, "test")}
        low = [r for x in pairs.values() for r in x]
        print(f"RESULT {w} | {v}{' | CHOSEN' if v == max(vs, key=chosen) else ''} | choose {chosen(v):.1f} | test meaning {sum(mean(x, 'comet') for x in pairs.values()) / max(len(pairs), 1):.1f} letters {sum(mean(x, 'chrf') for x in pairs.values()) / max(len(pairs), 1):.1f} | "
              + ", ".join(f"{p} {mean(x, 'comet'):.1f}/{mean(x, 'chrf'):.1f} ({len(x)})" for p, x in sorted(pairs.items())) + f" | bad posts (under 60) {sum(r['comet'] < 60 for r in low)} of {len(low)} | {mean(low, 's') if low else 0:.1f} s a post", flush=True)
best = {w: max(vs, key=lambda v: sum(r["comet"] for r in done if (r["way"], r["variant"], r["part"]) == (w, v, "choose"))) for w, vs in ways.items()}
for pair in ("ja>en", "en>ja", "de>en"):
    for i in range(30, 60, 4):
        these = [r for r in done if r["pair"] == pair and r["i"] == i and r["variant"] == best[r["way"]]]
        if these:
            print(f"--- {pair} #{i}\n  post: {these[0]['post']!r}\n  people: {these[0]['people']!r}")
            for r in these:
                print(f"  {r['way']} ({r['comet']:.0f}): {r['answer']!r}")
