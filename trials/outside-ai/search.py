"""Search by words, by meaning with the model the sidecar already has, by meaning with Gemini's, and both together, on questions and answers that people
wrote in forums (FiQA, BEIR). search.py items writes the texts; search.py score reads the vectors of embed.mjs and asks Gemini for its own."""
import collections, io, json, math, random, re, sys, time
import numpy as np
import pyarrow.parquet as pq
from common import get, google

QUERIES, TEXTS = 150, 1500


def table(path):
    return pq.read_table(io.BytesIO(get("https://huggingface.co/datasets/" + path))).to_pylist()


if sys.argv[1] == "items":
    meta = lambda repo: [s["rfilename"] for s in json.loads(get(f"https://huggingface.co/api/datasets/{repo}"))["siblings"]]
    find = lambda repo, *parts: next(f for f in meta(repo) if all(p in f for p in parts))
    repo, tsv = "BeIR/fiqa", get("https://huggingface.co/datasets/BeIR/fiqa-qrels/resolve/main/test.tsv").decode().splitlines()[1:]
    corpus = {str(r["_id"]): r["text"] for r in table(f"{repo}/resolve/main/" + find(repo, "corpus", ".parquet")) if r["text"].strip()}
    asked = {str(r["_id"]): r["text"] for r in table(f"{repo}/resolve/main/" + find(repo, "queries", ".parquet"))}
    good = collections.defaultdict(list)
    for q, d, _ in (l.split("\t") for l in tsv):
        if d in corpus:
            good[q].append(d)
    rng = random.Random(7)
    picked = rng.sample(sorted(good), QUERIES)
    right = {d for q in picked for d in good[q]}
    texts = sorted(right) + rng.sample(sorted(set(corpus) - right), TEXTS - len(right))
    json.dump({"queries": [asked[q] for q in picked], "texts": [corpus[d][:1500] for d in texts], "good": [[texts.index(d) for d in good[q]] for q in picked]}, open("items.json", "w"))
    print(len(picked), "questions,", len(texts), "answers,", len(right), "of them right")
    sys.exit()

data = json.load(open("items.json"))
queries, texts, good = data["queries"], data["texts"], data["good"]


def report(name, scores):
    order, hit, first, ndcg = np.argsort(-scores, axis=1), 0, 0, 0
    for o, g in zip(order, good):
        top = [int(d) in g for d in o[:10]]
        hit += sum(top) / len(g); first += next((1 / (i + 1) for i, t in enumerate(top) if t), 0)
        ndcg += sum(t / math.log2(i + 2) for i, t in enumerate(top)) / sum(1 / math.log2(i + 2) for i in range(min(10, len(g))))
    n = len(good)
    print(f"RESULT {name}: {100 * hit / n:.0f}% of right answers in the first ten, nDCG@10 {ndcg / n:.3f}, first right one {first / n:.3f}", flush=True)


def words(text):
    return [re.sub(r"(ing|ed|es|s)$", "", w) if len(w) > 4 else w for w in re.findall(r"\w+", text.lower())]


docs = [collections.Counter(words(t)) for t in texts]
size, among = [sum(d.values()) for d in docs], collections.Counter(w for d in docs for w in d)
mean = sum(size) / len(size)
bm25 = np.array([[sum(math.log(1 + (len(docs) - among[w] + .5) / (among[w] + .5)) * d[w] * 2.2 / (d[w] + 1.2 * (.25 + .75 * s / mean)) for w in set(words(q)) if w in d) for d, s in zip(docs, size)] for q in queries])


def both(a, b):
    rank = lambda s: np.argsort(np.argsort(-s, axis=1), axis=1)
    return 1 / (60 + rank(a)) + 1 / (60 + rank(b))


def near(q, d, size=None):
    q, d = (np.array(x)[:, :size] for x in (q, d))
    return (q / np.linalg.norm(q, axis=1, keepdims=True)) @ (d / np.linalg.norm(d, axis=1, keepdims=True)).T


report("words alone (BM25)", bm25)
ours = [json.load(open(f"v-{i}.json")) for i in range(4)]
vectors = {int(k): v for part in ours for k, v in part["vectors"].items()}
d, q = ([vectors[i] for i in r] for r in (range(len(texts)), range(len(texts), len(texts) + len(queries))))
print("EmbeddingGemma 2:", sum(p["ms"] for p in ours) / len(vectors), "ms of one thread a text,", sum(p["tokens"] for p in ours), "tokens")
for n in (768, 256):
    report(f"meaning, EmbeddingGemma 2, {n} numbers", near(q, d, n)); report(f"words and meaning, EmbeddingGemma 2, {n} numbers", both(bm25, near(q, d, n)))
names = [m["name"].removeprefix("models/") for m in google("models?pageSize=1000")["models"] if "batchEmbedContents" in json.dumps(m) or "embed" in m["name"]]
print("Gemini's:", names)
model = next((m for m in ("gemini-embedding-2", "gemini-embedding-001") if m in names), None)
if model:
    try:
        out, began = [], time.time()
        everything = [f"title: none | text: {t}" for t in texts] + [f"task: search result | query: {t}" for t in queries]
        for i in range(0, len(everything), 50):
            if time.time() - began > 1500:
                raise RuntimeError("took too long")
            out += [e["values"] for e in google(f"models/{model}:batchEmbedContents", {"requests": [{"model": f"models/{model}", "content": {"parts": [{"text": t}]}, "outputDimensionality": 768} for t in everything[i:i + 50]]}, 8)["embeddings"]]
        g, a = near(out[len(texts):], out[:len(texts)]), time.time() - began
        report(f"meaning, {model}, 768 numbers", g); report(f"words and meaning, {model}", both(bm25, g)); print(f"{a:.0f} s")
    except RuntimeError as e:
        print(model, "not finished:", str(e)[:200], len(out), "done")
