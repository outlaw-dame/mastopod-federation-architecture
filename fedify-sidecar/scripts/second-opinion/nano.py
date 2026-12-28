"""Chrome's built-in model beside OpenAI's moderation tool, on the same posts. Totals only."""
import json, numpy as np
items = json.load(open("items.json")); E = np.load("e.npy"); nano, raw = json.load(open("nano.json")), json.load(open("raw.json"))
have = [int(i) for i in nano if items[int(i)]["text"] in raw and items[int(i)]["sieved"]]; kind = np.array([items[i]["kind"] for i in have]); live = kind == "live"
NAMES = ["hate", "threat", "self-harm", "rude"]; abuse = E[have, 4] / 1000
N = np.array([1 - nano[str(i)]["chances"][0] for i in have]) + abuse; rule = np.array(["ABCDE".index(nano[str(i)]["rule"]) for i in have]); N = np.where(rule == 0, N - 1, N)
O = np.array([raw[items[i]["text"]]["kinds"] for i in have]); LINES = np.array([.4, .55, .12, .85]); counted = (O >= LINES).any(axis=1)
print("compared", len(have), "new", int(live.sum()), {k: int((kind == k).sum()) for k in NAMES})
print("OpenAI counts", int(counted[live].sum()), "of the new ones and", {k: int((counted & (kind == k)).sum()) for k in NAMES})
print("Nano calls harmful", int((rule[live] > 0).sum()), "of the new ones and", {k: int(((rule > 0) & (kind == k)).sum()) for k in NAMES}, "of the marked")
top = max(int(counted[live].sum()), 1); line = np.sort(N[live])[-top]; stop = N >= line
print("Nano's surest, as many new ones as OpenAI:", int(stop[live].sum()), "marked caught", {k: int((stop & (kind == k)).sum()) for k in NAMES}, "same new ones as OpenAI", int((stop & counted & live).sum()))
print("Of those OpenAI counts, Nano also calls harmful", int(((rule > 0) & counted & live).sum()), "of", int((counted & live).sum())); ran = np.corrcoef(O.max(axis=1), N)[0, 1]; print("correlation", round(float(ran), 2))
