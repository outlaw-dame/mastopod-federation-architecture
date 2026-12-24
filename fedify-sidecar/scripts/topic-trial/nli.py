"""A natural language inference model asked, for each category, whether the post is about it: nli.py posts.json out.json repo file shard shards limit"""
import json, os, resource, sys, time
import numpy as np, onnxruntime as ort
from huggingface_hub import hf_hub_download
from tokenizers import Tokenizer
from describe import ABOUT
src, out, repo, file, shard, shards, limit = sys.argv[1:4] + [sys.argv[4]] + [int(v) for v in sys.argv[5:8]]
data = json.load(open(src))
config = json.load(open(hf_hub_download(repo, "config.json")))
entail = next(int(i) for i, name in config["id2label"].items() if name.lower().startswith("entail"))
tok = Tokenizer.from_file(hf_hub_download(repo, "tokenizer.json"))
tok.enable_truncation(256, strategy="only_first"); tok.enable_padding(pad_id=config["pad_token_id"])
options = ort.SessionOptions(); options.intra_op_num_threads = 1; options.inter_op_num_threads = 1
session = ort.InferenceSession(hf_hub_download(repo, file), options)
names = {i.name for i in session.get_inputs()}
hypotheses = [f"This post is about {ABOUT[c]}." for c in data["categories"]]
result, cpu = {}, 0.0
for i, post in enumerate(data["posts"]):
    if i % shards != shard or not post["label"] or post["pick"] >= limit: continue
    start = time.process_time()
    enc = tok.encode_batch([(post["text"], h) for h in hypotheses])
    feed = {"input_ids": np.array([e.ids for e in enc]), "attention_mask": np.array([e.attention_mask for e in enc]), "token_type_ids": np.array([e.type_ids for e in enc])}
    logits = session.run(None, {k: v.astype(np.int64) for k, v in feed.items() if k in names})[0]
    cpu += time.process_time() - start
    result[i] = [round(float(v), 4) for v in (logits[:, entail] - np.delete(logits, entail, 1).max(1))]
json.dump(result, open(out, "w"))
print(f"{repo} shard {shard}: {len(result)} posts, {1000*cpu/max(1,len(result)):.0f} CPU ms a post, {resource.getrusage(resource.RUSAGE_SELF).ru_maxrss//1024} MiB", flush=True)
