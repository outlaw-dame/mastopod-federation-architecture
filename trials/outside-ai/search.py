"""Search on forum questions and answers (FiQA, BEIR), before and after tuning. search.py items <split> writes the texts, rerank <split> asks a second model about the first 30, score tunes on dev and shows test."""
import collections, io, json, math, random, re, sys, time
import numpy as np
from common import get

ASKS = ["task: search result | query: ", "task: question answering | query: ", "task: question answering | query: A forum question: "]


def items(split):
    import pyarrow.parquet as pq
    table = lambda path: pq.read_table(io.BytesIO(get("https://huggingface.co/datasets/" + path))).to_pylist()
    files = [s["rfilename"] for s in json.loads(get("https://huggingface.co/api/datasets/BeIR/fiqa"))["siblings"]]
    find = lambda part: "BeIR/fiqa/resolve/main/" + next(f for f in files if part in f and f.endswith(".parquet"))
    corpus = {str(r["_id"]): r["text"] for r in table(find("corpus")) if r["text"].strip()}
    asked = {str(r["_id"]): r["text"] for r in table(find("queries"))}
    good = collections.defaultdict(list)
    for q, d, _ in (l.split("\t") for l in get(f"https://huggingface.co/datasets/BeIR/fiqa-qrels/resolve/main/{split}.tsv").decode().splitlines()[1:]):
        if d in corpus:
            good[q].append(d)
    rng, size, most = random.Random(7), *((150, 1500) if split == "test" else (120, 1100))
    picked = rng.sample(sorted(good), size); right = {d for q in picked for d in good[q]}
    texts = sorted(right) + rng.sample(sorted(set(corpus) - right), most - len(right))
    queries = [asked[q] for q in picked]
    json.dump({"all": [f"title: none | text: {corpus[d][:1500]}" for d in texts] + [a + q for a in ASKS for q in queries], "queries": queries, "texts": [corpus[d][:1500] for d in texts], "good": [[texts.index(d) for d in good[q]] for q in picked]}, open("items.json", "w"))
    print(split, len(picked), "questions,", len(texts), "answers,", len(right), "right")


def words(text):
    return [re.sub(r"(ing|ed|es|s)$", "", w) if len(w) > 4 else w for w in re.findall(r"\w+", text.lower())]


def load(folder):
    data = json.load(open(f"{folder}/items.json")); texts, queries = data["texts"], data["queries"]
    docs = [collections.Counter(words(t)) for t in texts]; size, among = [sum(d.values()) for d in docs], collections.Counter(w for d in docs for w in d); mean = sum(size) / len(size)
    bm = np.array([[sum(math.log(1 + (len(docs) - among[w] + .5) / (among[w] + .5)) * d[w] * 2.2 / (d[w] + 1.2 * (.25 + .75 * s / mean)) for w in set(words(q)) if w in d) for d, s in zip(docs, size)] for q in queries])
    v = {int(k): x for i in range(4) for k, x in json.load(open(f"{folder}/v-{i}.json"))["vectors"].items()}
    m = np.array([v[i] for i in range(len(v))], dtype=np.float32); d = m[:len(texts)]; n = len(queries)
    near = [(lambda a, b: (a / np.linalg.norm(a, axis=1, keepdims=True)) @ (b / np.linalg.norm(b, axis=1, keepdims=True)).T)(m[len(texts) + j * n:len(texts) + (j + 1) * n], d) for j in range(len(ASKS))]
    return data, bm, near


rank = lambda s: np.argsort(np.argsort(-s, axis=1), axis=1)
first = lambda bm, near: 1 / (60 + rank(bm)) + 1 / (60 + rank(near[0]))


def measure(scores, good):
    hit = ndcg = one = 0
    for o, g in zip(np.argsort(-scores, axis=1), good):
        top = [int(d) in g for d in o[:10]]; hit += sum(top) / len(g); one += next((1 / (i + 1) for i, t in enumerate(top) if t), 0)
        ndcg += sum(t / math.log2(i + 2) for i, t in enumerate(top)) / sum(1 / math.log2(i + 2) for i in range(min(10, len(g))))
    n = len(good); return 100 * hit / n, ndcg / n, one / n


def rerank():
    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer
    data, bm, near = load("."); name = "BAAI/bge-reranker-base"
    tok, model = AutoTokenizer.from_pretrained(name), AutoModelForSequenceClassification.from_pretrained(name).eval()
    pool = [sorted(set(a[:20]) | set(b[:20])) for a, b in zip(np.argsort(-first(bm, near), axis=1).tolist(), np.argsort(-near[0], axis=1).tolist())]
    pairs = [(q, d) for q, ds in enumerate(pool) for d in ds]; pairs.sort(key=lambda p: len(data["texts"][p[1]])); out, began = {}, time.time()
    with torch.inference_mode():
        for i in range(0, len(pairs), 16):
            part = pairs[i:i + 16]
            x = tok([data["queries"][q] for q, _ in part], [data["texts"][d] for _, d in part], truncation=True, max_length=384, padding=True, return_tensors="pt")
            out.update({f"{q},{d}": float(s) for (q, d), s in zip(part, model(**x).logits.view(-1))})
    json.dump(out, open("rerank.json", "w")); print(len(pairs), "pairs,", round((time.time() - began) / len(data["queries"]), 2), "s a question")


def score():
    def ways(folder):
        data, bm, near = load(folder); z = lambda s: (s - s.mean(1, keepdims=True)) / s.std(1, keepdims=True)
        r = np.full(bm.shape, -np.inf)
        for k, s in json.load(open(f"{folder}/rerank.json")).items():
            q, d = map(int, k.split(",")); r[q, d] = s
        out = {"words alone": bm, "FIRST: words and meaning": first(bm, near)}
        for j in range(len(ASKS)):
            for w in (0, .1, .2, .3, .4, .5, .7):
                mix = (1 - w) * z(near[j]) + w * z(bm); out[f"TUNED mix: prompt {j}, words {w}"] = mix
                for u in (.3, .6, 1):
                    p = 1 / (1 + np.exp(-np.where(np.isinf(r), -20, r))); out[f"TUNED second look: prompt {j}, words {w}, second {u}"] = np.where(np.isinf(r), -100, 0) + (1 - u) * mix / 3 + u * p * 3
        return {k: measure(s, data["good"]) for k, s in out.items()}
    dev, test = ways("dev"), ways("test")
    show = lambda k: print(f"RESULT {k}: dev {dev[k][0]:.0f}% / {dev[k][1]:.3f}, test {test[k][0]:.1f}% of right answers in the first ten, nDCG@10 {test[k][1]:.3f}, first right one {test[k][2]:.3f}")
    for k in ("words alone", "FIRST: words and meaning"):
        show(k)
    for start in ("TUNED mix", "TUNED second look"):
        show(max((k for k in dev if k.startswith(start)), key=lambda k: dev[k][1]))


{"items": lambda: items(sys.argv[2]), "rerank": rerank, "score": score}[sys.argv[1]]()
