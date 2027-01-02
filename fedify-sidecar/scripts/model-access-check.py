"""Which of the models can be reached with the keys saved here? Prints names and yes or no, never a key."""
import json, os, re, urllib.error, urllib.request
def ask(url, headers, body=None):
    r = urllib.request.Request(url, json.dumps(body).encode() if body else None, {"content-type": "application/json", "user-agent": "model-check/1.0", **headers})
    try: return 200, json.load(urllib.request.urlopen(r, timeout=60))
    except urllib.error.HTTPError as x: return x.code, re.sub(r"[A-Za-z0-9_-]{24,}", "…", x.read().decode("utf8", "replace"))[:300]
    except Exception as x: return 0, type(x).__name__
Q = "Do these two headlines report the same event? Answer yes or no.\n1: Strong earthquake hits northern Japan\n2: Magnitude 7 quake shakes Hokkaido"
found = {n[2:]: v.strip() for n, v in os.environ.items() if n.startswith("K_") and v.strip()}
print("RESULT names that are set:", sorted(found) or "none of those tried")
for n, key in found.items():
    c, a = ask("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {"x-goog-api-key": key})
    models = [m["name"].split("/")[-1] for m in a.get("models", [])] if c == 200 else []
    print("RESULT", n, "lists models:", c, [m for m in models if re.search("flash|decision|hydrogen|helium", m) and not re.search("image|tts|live|audio", m)] if models else a)
    for m in ("gemini-3.8-flash", "gemini-3.5-flash-lite"):
        if m in models:
            c, a = ask(f"https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent", {"x-goog-api-key": key}, {"contents": [{"parts": [{"text": Q}]}]})
            print("RESULT  ", m, c, json.dumps(a.get("candidates", [{}])[0].get("content", {}).get("parts"))[:200] + " " + str(a.get("usageMetadata", {}).get("serviceTier")) if c == 200 else a)
for m in ("deepseek-ai/deepseek-v4.1-flash-1214", "zai-org/glm-5.3-flash"):
    c, a = ask(f"https://api.cloudflare.com/client/v4/accounts/{os.environ['ACCOUNT'].strip()}/ai/v1/chat/completions", {"authorization": "Bearer " + os.environ["CLOUDFLARE"].strip()}, {"model": "@cf/" + m, "reasoning_effort": "none", "max_tokens": 20, "messages": [{"role": "user", "content": Q}]})
    print("RESULT", m, c, json.dumps(a.get("choices"))[:200] if c == 200 else a)
