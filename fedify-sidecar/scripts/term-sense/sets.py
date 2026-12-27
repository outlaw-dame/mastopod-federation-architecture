"""Adds to posts.json comments that people rated for research, to learn threats and hate from: Civil Comments (Google/Jigsaw, CC0) and
Measuring Hate Speech (UC Berkeley D-Lab, CC BY 4.0). They only teach; every score is counted on posts. Also adds the camel case posts
with their hashtags as words, and the 16 phrases of the old filter. `python sets.py folder quick|all`"""
import json, re, sys
import pandas as pd
folder, quick = sys.argv[1], sys.argv[2] == "quick"
posts = json.load(open("posts.json"))
# The exclusions of the posts themselves (shared.ts), for English.
MINORS = re.compile(r"(?<![a-z])(?:child(?:ren|hood|ish)?|kids?|kiddos?|bab(?:y|ies)|toddlers?|infants?|minors?|teen(?:s|ager|agers|age|aged)?|preteens?|underaged?|schoolgirls?|schoolboys?|(?:middle|high|elementary) ?school\w*|(?:little|young) (?:girls?|boys?)|daughters?|sons?|juveniles?|adolescen\w*|p(?:a)?edo\w*|loli\w*|shota\w*|(?:1[0-7]|[1-9]) ?(?:-| )?(?:y/?o|years? old|year-old))(?![a-z])", re.I)
TALK = re.compile(r"\b(?:black|african|trans(?:gender)?|gay|lesbian|queer|lgbt\w*|jew(?:s|ish)|muslims?|islam|immigrants?|refugees?|asians?|native|indigenous|disabled|women|racis[mt])\b", re.I)
def clean(d):
    d = d[d.text.str.len().between(15, 1000)]
    if "sexual_explicit" in d: d = d[d.sexual_explicit < .2]
    return d[~d.text.str.contains(MINORS)].drop_duplicates("text")
def pick(d, most): return d.sample(min(len(d), 40 if quick else most), random_state=7)
def add(d, teach):
    for row in d.itertuples(): posts.append({"part": "set", "net": "set", "id": "", "author": f"set {len(posts)}", "text": re.sub(r"\s+", " ", re.sub(r"https?://\S+|(?<!\w)@\w+", " ", row.text)).strip(), "marks": [], "teach": teach(row)})
yes_no = lambda value, yes, no: 1 if value >= yes else 0 if value <= no else None
civil = clean(pd.concat([pd.read_parquet(f"{folder}/{name}") for name in (["civil-test.parquet"] if quick else ["civil-test.parquet", "civil-val.parquet", "civil-train.parquet"])], ignore_index=True))
def civil_teach(row):
    hate, threat = yes_no(row.identity_attack, .5, .05), yes_no(row.threat, .5, .05)
    return {"hate": hate, "threat": threat, "rude": None if hate == 1 or threat == 1 else yes_no(row.insult, .6, .05), "abuse": 1 if max(row.identity_attack, row.threat) >= .5 or row.insult >= .6 else yes_no(row.toxicity, .7, .02)}
calm = civil[civil.toxicity == 0]
for d, most in ((civil[civil.threat >= .5], 2500), (civil[civil.identity_attack >= .5], 2000), (civil[civil.insult >= .7], 1500), (calm[calm.text.str.contains(TALK)], 2000), (calm, 1500)): add(pick(d, most), civil_teach)
rated = pd.read_parquet(f"{folder}/mhs.parquet", columns=["comment_id", "text", "hate_speech_score", "violence"])
print("violence goes up with the hate score:", round(rated.violence.corr(rated.hate_speech_score), 2)); assert rated.violence.corr(rated.hate_speech_score) > .3
rated = clean(rated.groupby("comment_id").agg({"text": "first", "hate_speech_score": "first", "violence": "mean"}).reset_index())
def rated_teach(row):
    hate, threat = yes_no(row.hate_speech_score, 1, -.5), yes_no(row.violence, 3, .5)
    return {"hate": hate, "threat": threat, "rude": None, "abuse": 1 if hate == 1 or threat == 1 else yes_no(row.hate_speech_score, 1, -1)}
for d, most in ((rated[rated.violence >= 3], 1500), (rated[rated.hate_speech_score > 1], 2000), (rated[rated.hate_speech_score < -1], 2500)): add(pick(d, most), rated_teach)
added = [p["teach"] for p in posts if p["part"] == "set"]
print("comments added", len(added), {k: [sum(t[k] == v for t in added) for v in (1, 0)] for k in ("hate", "threat", "rude", "abuse")})
for i, p in enumerate(list(posts)):
    if p.get("spelled"): posts.append({**p, "text": p["spelled"], "part": "spelled", "of": i, "spelled": None})
PHRASES = ["anti-black harassment", "white supremacy", "misogynoir", "targeted harassment", "death threat", "doxxing", "non-consensual intimate imagery", "sexual exploitation", "normalization of sexual violence", "ableism", "fatphobia", "impersonation", "financial scam", "synthetic media", "deepfake"]
for phrase in PHRASES: posts.append({"part": "phrase", "net": "", "id": "", "author": phrase, "text": phrase, "marks": []})
json.dump(posts, open("posts.json", "w")); print("in all", len(posts), "of them spelled", sum(p["part"] == "spelled" for p in posts))
