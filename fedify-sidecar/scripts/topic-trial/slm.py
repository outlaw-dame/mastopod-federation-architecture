"""A small language model asked for the category's letter, through llama-server: slm.py posts.json out.json port shard shards limit"""
import json, math, sys, time, urllib.request
from describe import ABOUT
src, out, port, shard, shards, limit = sys.argv[1:3] + [int(v) for v in sys.argv[3:7]]
data = json.load(open(src)); cats = data["categories"]; letters = "ABCDEFGHIJKL"[:len(cats)]
menu = "\n".join(f"{l}. {c}: {ABOUT[c]}" for l, c in zip(letters, cats))
head = f"<|im_start|>user\nWhich one category fits this social media post best?\n{menu}\nAnswer with the letter only.\n\nPost: "
result, ms, odd = {}, 0.0, 0
for i, post in enumerate(data["posts"]):
    if i % shards != shard or not post["label"] or post["pick"] >= limit: continue
    prompt = head + post["text"][:600].replace("<|", "< |") + "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
    body = json.dumps({"prompt": prompt, "n_predict": 1, "n_probs": 60, "temperature": 0, "cache_prompt": True, "id_slot": 0}).encode()
    answer = json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/completion", body, {"content-type": "application/json"}), timeout=120))
    top = answer["completion_probabilities"][0]["top_logprobs"]
    found = {t["token"].strip(): t["logprob"] for t in reversed(top) if t["token"].strip() in letters and t["token"].strip()}
    odd += len(found) == 0
    ms += answer["timings"]["prompt_ms"] + answer["timings"]["predicted_ms"]
    result[i] = [round(found.get(l, -20.0), 3) for l in letters]
json.dump(result, open(out, "w"))
print(f"port {port} shard {shard}: {len(result)} posts, {ms/max(1,len(result)):.0f} ms a post on one thread, {odd} without a letter", flush=True)
