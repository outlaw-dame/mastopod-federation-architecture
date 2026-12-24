"""Numbers the labelled posts in a fixed random order, so slower models can read the same part of them: pick.py posts.json"""
import json, random, sys
d = json.load(open(sys.argv[1])); known = [p for p in d["posts"] if p["label"]]
order = list(range(len(known))); random.Random(1).shuffle(order)
for p, n in zip(known, order): p["pick"] = n
json.dump(d, open(sys.argv[1], "w")); print("labelled", len(known))
