"""Totals of the check: score_check.py posts.json name=prefix..."""
import collections, glob, json, sys
d = json.load(open(sys.argv[1])); C = d["categories"]
for spec in sys.argv[2:]:
    name, prefix = spec.split("="); S = {}
    for f in glob.glob(prefix + "[0-9].json"): S.update({int(k): v for k, v in json.load(open(f)).items()})
    said = {i: C[max(range(len(C)), key=lambda k: s[k])] if max(s) != min(s) else None for i, s in S.items()}
    print(f"{name}: {len(S)} posts, right {100*sum(said[i]==d['posts'][i]['label'] for i in S)/max(1,len(S)):.1f}%, no answer {sum(v is None for v in said.values())}, says {collections.Counter(said.values()).most_common(5)}")
