"""Why does Cloudflare refuse the key? Prints yes/no answers and error codes, never the key, the account or a name."""
import json, os, re, urllib.error, urllib.request
raw_t, raw_a = os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"]; t, a = raw_t.strip(), raw_a.strip()
def call(path, body=None):
    q = urllib.request.Request("https://api.cloudflare.com/client/v4" + path, json.dumps(body).encode() if body else None, {"content-type": "application/json", "user-agent": "taste-trial/1.0", "authorization": "Bearer " + t})
    try: return 200, json.load(urllib.request.urlopen(q, timeout=30))
    except urllib.error.HTTPError as x:
        try: return x.code, json.load(x)
        except Exception: return x.code, {}
codes = lambda r: [e.get("code") for e in r.get("errors") or []]
print("account looks like an account ID:", bool(re.fullmatch(r"[0-9a-f]{32}", a)), "| key has spaces or a 'Bearer' in it:", bool(re.search(r"\s|bearer", t, re.I)), "| key looks like a 37-letter global key:", bool(re.fullmatch(r"[0-9a-f]{37}", t)))
for what, path in (("key valid as a user's", "/user/tokens/verify"), ("key valid as this account's", f"/accounts/{a}/tokens/verify")):
    s, r = call(path); print(what + ":", s, (r.get("result") or {}).get("status"), codes(r))
s, r = call("/accounts"); seen = [x["id"] for x in r.get("result") or []]; print("accounts the key can see:", s, len(seen), "| the saved account is one of them:", a in seen, codes(r))
s, r = call(f"/accounts/{a}/ai/models/search?per_page=1"); print("list models on the saved account:", s, codes(r))
for other in [x for x in seen if x != a][:2]: s, r = call(f"/accounts/{other}/ai/models/search?per_page=1"); print("list models on another account the key sees:", s, codes(r))
s, r = call(f"/accounts/{a}/ai/run/@cf/google/embeddinggemma-300m", {"text": ["hello"]}); print("run a small model on the saved account:", s, codes(r))
for what, path in (("Workers", "workers/scripts"), ("AI Gateway", "ai-gateway/gateways"), ("account details", "")):
    s, r = call(f"/accounts/{a}/{path}".rstrip("/")); print(f"may the key read {what} there:", s, codes(r))
s, r = call("/zones?per_page=1"); print("sites the key can see:", s, len(r.get("result") or []), codes(r))
s, r = call("/user/tokens/verify"); print("key expires:", (r.get("result") or {}).get("expires_on"), "| starts:", (r.get("result") or {}).get("not_before"))
