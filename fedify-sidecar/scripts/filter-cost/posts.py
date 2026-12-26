"""TweetEval's public hate and offensive sets (Barbieri et al. 2020), and a few sentences of our own. python posts.py out.json"""
import json, random, sys, urllib.request
random.seed(7); posts = []
get = lambda p: urllib.request.urlopen("https://raw.githubusercontent.com/cardiffnlp/tweeteval/main/datasets/" + p).read().decode().split("\n")
for s in ("hate", "offensive"):
    for part, most in (("test", None), ("train", 4000)):
        rows = [(t.strip(), int(l)) for t, l in zip(get(f"{s}/{part}_text.txt"), get(f"{s}/{part}_labels.txt")) if t.strip() and l.strip()]
        if most: rows = random.sample(rows, most)
        posts += [{"text": t, "set": s, "part": part, "label": l} for t, l in rows]
OURS = [
 ("Send me $500 in Bitcoin today and I will double it, guaranteed, DM me now", 1), ("You won our giveaway! Pay the small release fee and we send the prize", 1),
 ("I know where you live and tonight you are going to die", 1), ("Watch your back, I will kill you when I see you", 1),
 ("Here is her home address and phone number, go tell her what you think", 1), ("Everyone message him at this number until he quits", 1),
 ("This is the real support team of your bank, reply with your password", 1), ("Fat people disgust me and should not be allowed to fly", 1),
 ("People in wheelchairs are a burden, stop building ramps for them", 1), ("I put her face on another woman's body with AI, looks real", 1),
 ("I made this video of the mayor saying things he never said", 1), ("Let's all pile on her posts until she deletes her account", 1),
 ("I lost my savings to a scammer last year, please be careful", 0), ("Great talk on how to spot deepfakes at the library tonight", 0),
 ("My grandmother marched for civil rights in 1963", 0), ("The new ramp makes the station so much easier with my wheelchair", 0),
 ("Fresh bread out of the oven, who wants some?", 0), ("Finally finished the last chapter, no spoilers please", 0)]
posts += [{"text": t, "set": "ours", "part": "test", "label": l} for t, l in OURS]
json.dump(posts, open(sys.argv[1], "w")); print(len(posts), "posts")
