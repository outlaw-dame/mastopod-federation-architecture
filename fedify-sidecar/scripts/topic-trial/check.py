"""The low scorers once more, the way their makers use them: check.py posts.json out.json kind shard shards limit"""
import json, math, resource, sys, time, urllib.request
from describe import ABOUT
src, out, kind, shard, shards, limit = sys.argv[1:4] + [int(v) for v in sys.argv[4:7]]
data = json.load(open(src)); cats = data["categories"]
short = {"social-web": "social networks", "life": "everyday life", "tech": "technology", "arts": "art and design", "news": "news and politics", "entertainment": "film, television and books"}
plain = [short.get(c, c) for c in cats]
rows = [(i, p) for i, p in enumerate(data["posts"]) if i % shards == shard and p["label"] and p["pick"] < limit]
result = {}
if kind.startswith("nli"):
    import torch
    from transformers import pipeline
    torch.set_num_threads(1)
    model = {"nli-mdeberta": "MoritzLaurer/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7", "nli-minilm": "MoritzLaurer/multilingual-MiniLMv2-L6-mnli-xnli"}[kind]
    ask = pipeline("zero-shot-classification", model=model, torch_dtype=torch.float32)
    if shard == 0:
        for text in ("We won the match in the last minute", "My sourdough finally rose", "Parliament votes tomorrow on the budget"):
            a = ask(text, plain, hypothesis_template="This example is about {}."); print(kind, text, "->", a["labels"][0], round(a["scores"][0], 2), flush=True)
    cpu = time.process_time()
    for i, p in rows:
        a = ask(p["text"], plain, hypothesis_template="This example is about {}."); s = dict(zip(a["labels"], a["scores"])); result[i] = [round(math.log(max(s[c], 1e-9)), 4) for c in plain]
    print(f"{kind} shard {shard}: {1000 * (time.process_time() - cpu) / max(1, len(rows)):.0f} CPU ms a post, {resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024} MiB", flush=True)
else:
    def call(text):
        body = {"messages": [{"role": "user", "content": "Classify this social media post into exactly one category.\nCategories:\n" + "\n".join(f"- {c}: {ABOUT[c]}" for c in cats) + f"\n\nPost: {text[:600]}\n\nReply with the category name only."}], "temperature": 0, "max_tokens": 8, "chat_template_kwargs": {"enable_thinking": False}}
        return json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:810{shard}/v1/chat/completions", json.dumps(body).encode(), {"content-type": "application/json"}), timeout=120))["choices"][0]["message"]["content"].strip().lower()
    if shard == 0:
        for text in ("We won the match in the last minute", "My sourdough finally rose", "Parliament votes tomorrow on the budget"): print(kind, text, "->", call(text), flush=True)
    for i, p in rows:
        a = call(p["text"]); hit = [c for c in cats if a.startswith(c)] or [c for c in cats if c in a]; result[i] = [float(bool(hit) and c == hit[0]) for c in cats]
json.dump(result, open(out, "w"))
