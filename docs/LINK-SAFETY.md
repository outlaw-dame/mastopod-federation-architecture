# Link safety

Links in posts are checked against Google's lists of malware, phishing
(social engineering), unwanted-software and harmful-app pages.

## What uses it

- **Link previews (fedify-sidecar).** The sidecar won't build a card for a
  listed page, and won't fetch it, on either network. The same goes for a
  redirect to one, or an author link inside a card.
- **Pods and apps.** `POST /internal/link-safety/check` on the sidecar, with
  the `ACTIVITYPODS_TOKEN` bearer token and body `{"urls": [...]}` (up to 20
  links), answers each link as `safe`, `unsafe` (with its threats) or
  `unknown`, and includes the `advisory` line a warning must carry.
- **Media pipeline.** Remote media sources get a `malicious-source` safety
  signal. The pipeline only reports it; MRF policy decides what to do.

## Privacy

No link is sent to Google. Each link is canonicalized and split into up to
30 host and path expressions, as Google specifies, and only the first 4
bytes of each expression's SHA-256 hash leave the server. Google answers
with the full hashes it lists under those prefixes, and the comparison is
done here. Answers are cached in Redis and shared by every replica, so most
links never cause a lookup. A listed page is kept for at most 30 minutes.
A clean answer is kept for as long as Google says.

## Settings

| Setting | Meaning |
| --- | --- |
| `LINK_SAFETY_PROVIDER` | `safe-browsing` (default) or `web-risk` |
| `SAFE_BROWSING_API_KEY` | Google API key with the Safe Browsing API enabled (`GOOGLE_SAFE_BROWSING_API_KEY` also works) |
| `WEB_RISK_API_KEY` | Google Cloud API key with the Web Risk API enabled (falls back to `SAFE_BROWSING_API_KEY`) |
| `SAFE_BROWSING_FAIL_CLOSED` | `true`: link previews also skip links that Google couldn't answer for |
| `LINK_SAFETY` | `false` turns the check off |

Without a key, every link comes back `unknown` and nothing is blocked.

## Which provider

- **Safe Browsing** (v5 `hashes.search`) is free, but its terms limit it to
  non-commercial use.
- **Web Risk** (v1 `hashes.search`) is Google Cloud's commercial service.
  It uses the same hashing, so switching is a setting and a key, with no
  code change. Any deployment that charges, runs ads or otherwise makes
  money should use Web Risk, with its own Google Cloud key.

## Showing a warning

Google's terms set the rules for warnings shown to people
(https://developers.google.com/safe-browsing/v4/usage-limits#UserWarnings):

- Warn only on an `unsafe` answer. Never warn on `unknown`.
- Hedge the wording: "may be", "suspected", "likely". Never say a page is
  definitely unsafe.
- Show the advisory line, "Advisory provided by Google", linked to
  https://developers.google.com/safe-browsing/v4/advisory. Don't show it on
  warnings that come from other sources.
- Before people rely on the protection, tell them it can miss some unsafe
  pages and can flag some safe ones in error.
- Suggested headlines: social engineering, "Deceptive site ahead"; malware,
  "Visiting this site may harm your computer"; unwanted software, "The site
  ahead may contain harmful programs".
