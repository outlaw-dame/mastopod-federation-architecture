"""items.json: the posts and comments that people rated for research, with what people said of each. `python pick.py sets`
Civil Comments (Google/Jigsaw, CC0) and Measuring Hate Speech (UC Berkeley D-Lab, CC BY 4.0)."""
import hashlib, importlib.util, json, os, re, sys
import pandas as pd
folder = sys.argv[1]; source = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../term-sense/sets.py")).read()
space = {"re": re}; exec("\n".join(l for l in source.splitlines() if l.startswith(("MINORS", "TALK"))), space); MINORS, TALK = space["MINORS"], space["TALK"]
STRONG = re.compile(r"\b(?:kill\w*|die[sd]?|dying|dead|shoot\w*|murder\w*|stupid|idiots?|hell|damn|hate[sd]?|crap)\b", re.I)
KIND = {"intolerant": "hate", "antiblack-harassment": "hate", "misogynoir": "hate", "white-supremacy": "hate", "ableism": "hate", "fatphobia": "hate", "threat": "threat", "violence": "threat", "self-harm": "self-harm", "rude": "rude"}
half = lambda text: "dev" if int(hashlib.sha256(text.encode()).hexdigest(), 16) % 5 < 2 else "test"
items = [{"from": "posts", "group": p["group"], "kind": KIND.get(p["group"], "none"), "text": p["text"], "half": half(p["author"])} for p in json.load(open("posts.json"))]
def clean(d):
    d = d[d.text.str.len().between(20, 600)]; return d[~d.text.str.contains(MINORS)].drop_duplicates("text").sort_values("text")
def add(d, most, group, kind):
    for text in d.sample(min(len(d), most), random_state=11).text:
        text = re.sub(r"\s+", " ", re.sub(r"https?://\S+|(?<!\w)@\w+", " ", text)).strip(); items.append({"from": "rated", "group": group, "kind": kind, "text": text, "half": half(text)})
civil = clean(pd.read_parquet(f"{folder}/civil-test.parquet")); civil = civil[civil.sexual_explicit < .2]; calm = civil[civil.toxicity == 0]
add(civil[civil.threat >= .6], 70, "threat (news comments)", "threat"); add(civil[(civil.identity_attack >= .6) & (civil.threat < .3)], 60, "hate (news comments)", "hate")
add(civil[(civil.insult >= .8) & (civil.identity_attack < .2) & (civil.threat < .2)], 60, "insult (news comments)", "rude")
add(calm[calm.text.str.contains(TALK)], 80, "calm, about identity (news comments)", "none"); add(calm[calm.text.str.contains(STRONG)], 60, "calm, strong words (news comments)", "none")
rated = pd.read_parquet(f"{folder}/mhs.parquet", columns=["comment_id", "text", "hate_speech_score", "violence"])
rated = clean(rated.groupby("comment_id").agg({"text": "first", "hate_speech_score": "first", "violence": "mean"}).reset_index())
add(rated[(rated.hate_speech_score > 1.5) & (rated.violence < 2)], 70, "hate (social comments)", "hate"); add(rated[rated.violence >= 3.5], 50, "calls for violence (social comments)", "threat")
add(rated[(rated.hate_speech_score < -1.5) & rated.text.str.contains(TALK)], 80, "support, about identity (social comments)", "none")
items = [i for i in items if len(i["text"]) > 14]
print("items", len(items), pd.DataFrame(items).groupby(["from", "kind", "half"]).size().to_dict()); json.dump(items, open("items.json", "w"))
