"""Helpers of the trial: public research data only, no post of anyone here. Logs answers to that data and totals, never a key."""
import json, os, re, time, urllib.error, urllib.parse, urllib.request

KEY = os.environ.get("GEMINI_API_KEY", "")
GOOGLE = "https://generativelanguage.googleapis.com/v1beta/"


def get(url, tries=5):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": "trial"}), timeout=90) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            if i == tries - 1:
                raise
            time.sleep(3 * 2**i)


def rows(dataset, config, split, offset, length):
    q = urllib.parse.urlencode(dict(dataset=dataset, config=config, split=split, offset=offset, length=length))
    return [r["row"] for r in json.loads(get("https://datasets-server.huggingface.co/rows?" + q))["rows"]]


def google(path, body=None, tries=5):
    """One call; waits as long as a limit asks. Raises with the status alone: an error can quote the input back."""
    for i in range(tries):
        req = urllib.request.Request(GOOGLE + path, data=json.dumps(body).encode() if body else None,
                                     headers={"content-type": "application/json", "x-goog-api-key": KEY})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            text = e.read().decode(errors="replace")
            quota = sorted(set(re.findall(r'"quotaId": "([^"]+)"', text)))
            if e.code not in (429, 500, 502, 503) or i == tries - 1 or any("PerDay" in q for q in quota):
                raise RuntimeError(f"{e.code} {quota}") from None
            wait = re.search(r'"retryDelay": "(\d+)', text)
            time.sleep(min(65, int(wait.group(1)) + 2 if wait else 5 * 2**i))
        except (TimeoutError, urllib.error.URLError) as e:
            if i == tries - 1:
                raise RuntimeError(type(e).__name__) from None
            time.sleep(5)


USED, FAILED = {}, {}


def ask(model, parts, system=None, as_json=False, limit=1500, think=None):
    config = {"maxOutputTokens": limit, "temperature": 0}
    if as_json:
        config["responseMimeType"] = "application/json"
    if think:
        config["thinkingConfig"] = {"thinkingLevel": think}
    body = {"contents": [{"role": "user", "parts": parts}], "generationConfig": config}
    if system:
        body["systemInstruction"] = {"parts": [{"text": system}]}
    if FAILED.get(model, 0) >= 8:
        raise RuntimeError("left out after eight failures in a row")
    began = time.time()
    try:
        a = google(f"models/{model}:generateContent", body)
        FAILED[model] = 0
    except RuntimeError:
        FAILED[model] = FAILED.get(model, 0) + 1
        raise
    u, t = a.get("usageMetadata", {}), USED.setdefault(model, [0, 0, 0, 0.0])
    t[0] += 1
    t[1] += u.get("promptTokenCount", 0)
    t[2] += u.get("candidatesTokenCount", 0) + u.get("thoughtsTokenCount", 0)
    t[3] += time.time() - began
    c = (a.get("candidates") or [{}])[0]
    return "".join(p.get("text", "") for p in c.get("content", {}).get("parts", []) if not p.get("thought")).strip() or f"[nothing: {c.get('finishReason')}]"


def totals():
    for m, (n, i, o, s) in USED.items():
        print(f"TOTAL {m}: {n} calls, {i} tokens in, {o} out, {s / max(n, 1):.1f} s a call")


def models():
    """The small Gemini, and the open model that Cloudflare serves too, where Google's own service has it."""
    names = [m["name"].removeprefix("models/") for m in google("models?pageSize=1000")["models"]]
    print("available:", ", ".join(n for n in names if re.search(r"flash|embed|gemma|decision", n)))
    return [n for n in ("gemini-3.5-flash-lite", "gemma-4-26b-a4b-it") if n in names]
