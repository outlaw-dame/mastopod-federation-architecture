import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, rename, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalizeUrl,
  LinkSafetyChecker,
  localPhishingUrlHash,
  linkSafetyFromEnv,
  memoryLinkSafetyCache,
  sha256,
  urlExpressions,
} from "./linkSafety.js";

// Google's canonicalization examples
// (https://developers.google.com/safe-browsing/v4/urls-hashing).
const GOOGLE_EXAMPLES: Array<[string, string]> = [
  ["http://host/%25%32%35", "http://host/%25"],
  ["http://host/%25%32%35%25%32%35", "http://host/%25%25"],
  ["http://host/%2525252525252525", "http://host/%25"],
  ["http://host/asdf%25%32%35asd", "http://host/asdf%25asd"],
  ["http://host/%%%25%32%35asd%%", "http://host/%25%25%25asd%25%25"],
  ["http://www.google.com/", "http://www.google.com/"],
  [
    "http://%31%36%38%2e%31%38%38%2e%39%39%2e%32%36/%2E%73%65%63%75%72%65/%77%77%77%2E%65%62%61%79%2E%63%6F%6D/",
    "http://168.188.99.26/.secure/www.ebay.com/",
  ],
  [
    "http://195.127.0.11/uploads/%20%20%20%20/.verify/.eBaysecure=updateuserdataxplimnbqmn-xplmvalidateinfoswqpcmlx=hgplmcx/",
    "http://195.127.0.11/uploads/%20%20%20%20/.verify/.eBaysecure=updateuserdataxplimnbqmn-xplmvalidateinfoswqpcmlx=hgplmcx/",
  ],
  [
    "http://host%23.com/%257Ea%2521b%2540c%2523d%2524e%25f%255E00%252611%252A22%252833%252944_55%252B",
    "http://host%23.com/~a!b@c%23d$e%25f^00&11*22(33)44_55+",
  ],
  ["http://3279880203/blah", "http://195.127.0.11/blah"],
  ["http://www.google.com/blah/..", "http://www.google.com/"],
  ["www.google.com/", "http://www.google.com/"],
  ["www.google.com", "http://www.google.com/"],
  ["http://www.evil.com/blah#frag", "http://www.evil.com/blah"],
  ["http://www.GOOgle.com/", "http://www.google.com/"],
  ["http://www.google.com.../", "http://www.google.com/"],
  ["http://www.google.com/foo\tbar\rbaz\n2", "http://www.google.com/foobarbaz2"],
  ["http://www.google.com/q?", "http://www.google.com/q?"],
  ["http://www.google.com/q?r?", "http://www.google.com/q?r?"],
  ["http://www.google.com/q?r?s", "http://www.google.com/q?r?s"],
  ["http://evil.com/foo#bar#baz", "http://evil.com/foo"],
  ["http://evil.com/foo;", "http://evil.com/foo;"],
  ["http://evil.com/foo?bar;", "http://evil.com/foo?bar;"],
  ["http://notrailingslash.com", "http://notrailingslash.com/"],
  ["http://www.gotaport.com:1234/", "http://www.gotaport.com/"],
  ["  http://www.google.com/  ", "http://www.google.com/"],
  ["http:// leadingspace.com/", "http://%20leadingspace.com/"],
  ["http://%20leadingspace.com/", "http://%20leadingspace.com/"],
  ["%20leadingspace.com/", "http://%20leadingspace.com/"],
  ["https://www.securesite.com/", "https://www.securesite.com/"],
  ["http://host.com/ab%23cd", "http://host.com/ab%23cd"],
  ["http://host.com//twoslashes?more//slashes", "http://host.com/twoslashes?more//slashes"],
  // Google's list writes this host as raw bytes 0x01 0x80; links arrive as
  // text, where U+0080 is the UTF-8 bytes C2 80.
  ["http://\x01\x80.com/", "http://%01%C2%80.com/"],
];

describe("canonicalization", () => {
  it.each(GOOGLE_EXAMPLES)("%s", (input, expected) => {
    expect(canonicalizeUrl(input)?.url).toBe(expected);
  });

  it("normalizes IPv6 hosts, and IPv4-mapped and NAT64 ones to IPv4 (v5 rules)", () => {
    expect(canonicalizeUrl("http://[2001:0db8:0000::1]/")?.url).toBe("http://[2001:db8::1]/");
    expect(canonicalizeUrl("http://[::ffff:1.2.3.4]/")?.url).toBe("http://1.2.3.4/");
    expect(canonicalizeUrl("http://[64:ff9b::1.2.3.4]/")?.url).toBe("http://1.2.3.4/");
    expect(canonicalizeUrl("http://[::ffff:0102:0304]:8080/x")?.url).toBe("http://1.2.3.4/x");
  });

  it("reads other IPv4 spellings and checks internationalized names in Punycode", () => {
    expect(canonicalizeUrl("http://0x7f.1/")?.url).toBe("http://127.0.0.1/");
    expect(canonicalizeUrl("http://0300.0250.1.1/")?.url).toBe("http://192.168.1.1/");
    expect(canonicalizeUrl("http://user:pw@exämple.com/")?.url).toBe("http://xn--exmple-cua.com/");
  });

  it("converts internationalized names before normalizing dots, so Unicode dots can't dodge a listing", () => {
    expect(canonicalizeUrl("https://evil.example\u3002/")?.url).toBe("https://evil.example/");
    expect(canonicalizeUrl("https://evil\u3002example/")?.url).toBe("https://evil.example/");
    expect(canonicalizeUrl("https://evil.example\uFF0E/")?.url).toBe("https://evil.example/");
    expect(canonicalizeUrl("https://\uFF0Eevil\u3002example\u3002\u3002/")?.url).toBe("https://evil.example/");
    expect(canonicalizeUrl("https://\uFF11\uFF12\uFF17\u3002\uFF10\u3002\uFF10\u3002\uFF11/")?.url).toBe("https://127.0.0.1/");
  });

  it("resolves dot segments as a browser does before unescaping, so encoded delimiters can't hide the path", () => {
    expect(canonicalizeUrl("https://evil.example/a%3fb/../c")?.url).toBe("https://evil.example/c");
    expect(canonicalizeUrl("https://evil.example/a%2fb/../c")?.url).toBe("https://evil.example/c");
    expect(canonicalizeUrl("https://evil.example/a/%2e%2E/c")?.url).toBe("https://evil.example/c");
    expect(canonicalizeUrl("https://evil.example/a/./b/.")?.url).toBe("https://evil.example/a/b/");
    expect(canonicalizeUrl("https://evil.example/a%3fb?x=%3f")?.url).toBe("https://evil.example/a?b?x=?");
  });

  it("trims only what a browser trims, so trailing Unicode spaces stay in the path", () => {
    expect(canonicalizeUrl("https://evil.example/login\u00a0")?.url).toBe("https://evil.example/login%C2%A0");
    expect(canonicalizeUrl("https://evil.example/a\u2003?q=\u3000")?.url).toBe("https://evil.example/a%E2%80%83?q=%E3%80%80");
    expect(canonicalizeUrl("  \t https://evil.example/a \n")?.url).toBe("https://evil.example/a");
  });

  it("unescapes until no escape is left, however deeply nested, so nesting can't dodge a listing", () => {
    const deep = "https://evil.example/%" + "25".repeat(1100);
    expect(canonicalizeUrl(deep)?.url).toBe("https://evil.example/%25");
    expect(canonicalizeUrl("https://evil.example/?q=%" + "25".repeat(4000))?.url).toBe("https://evil.example/?q=%25");
    expect(canonicalizeUrl("https://evil.example/%%32%35%2535")?.url).toBe("https://evil.example/%255");
  });

  it("reads links as a browser does, so the host checked is the host visited", () => {
    expect(canonicalizeUrl("https://evil.example\\@good.example/")?.url).toBe("https://evil.example/@good.example/");
    expect(canonicalizeUrl("https:evil.example/x")?.url).toBe("https://evil.example/x");
    expect(canonicalizeUrl("HTTP:\\\\evil.example\\a\\b?c\\d")?.url).toBe("http://evil.example/a/b?c\\d");
    expect(canonicalizeUrl("https:///evil.example/")?.url).toBe("https://evil.example/");
    expect(canonicalizeUrl("evil.example:8443/x")?.url).toBe("http://evil.example/x");
    expect(canonicalizeUrl("https:123.example/path")?.url).toBe("https://123.example/path");
    expect(canonicalizeUrl("https://safe.example%2f@evil.example/")?.url).toBe("https://evil.example/");
    expect(canonicalizeUrl("\u0001\u0000https://evil.example/\u0002")?.url).toBe("https://evil.example/");
    expect(canonicalizeUrl("https://safe.example%40evil.example/")).toBeNull();
    expect(canonicalizeUrl("https://evil.example%3a8080%2fx/")).toBeNull();
    expect(canonicalizeUrl("https://evil.example%3a8080/")).toBeNull();
    expect(canonicalizeUrl("http:8080/x")?.url).toBe("http://0.0.31.144/x");
  });

  it("only checks web links", () => {
    for (const link of ["mailto:a@b.c", "javascript:alert(1)", "ftp://x.example/", "data:text/html,hi"]) {
      expect(canonicalizeUrl(link)).toBeNull();
    }
  });
});

describe("expressions", () => {
  const expressions = (url: string) => urlExpressions(canonicalizeUrl(url)!);

  it("matches Google's worked examples", () => {
    expect(expressions("http://a.b.c/1/2.html?param=1")).toEqual([
      "a.b.c/1/2.html?param=1",
      "a.b.c/1/2.html",
      "a.b.c/",
      "a.b.c/1/",
      "b.c/1/2.html?param=1",
      "b.c/1/2.html",
      "b.c/",
      "b.c/1/",
    ]);
    // v4 stops at the last five labels; v5 (eTLD+1 plus four) also reaches
    // b.c.d.e.f.g, which is checked too.
    expect(expressions("http://a.b.c.d.e.f.g/1.html")).toEqual(
      expect.arrayContaining([
        "a.b.c.d.e.f.g/1.html",
        "a.b.c.d.e.f.g/",
        "b.c.d.e.f.g/1.html",
        "c.d.e.f.g/1.html",
        "c.d.e.f.g/",
        "d.e.f.g/1.html",
        "e.f.g/",
        "f.g/1.html",
        "f.g/",
      ]),
    );
    expect(expressions("http://1.2.3.4/1/")).toEqual(["1.2.3.4/1/", "1.2.3.4/"]);
  });

  it("covers v5's eTLD+1-relative suffixes under multi-label public suffixes", () => {
    expect(expressions("http://example.co.uk/1")).toEqual(
      expect.arrayContaining(["example.co.uk/1", "example.co.uk/"]),
    );
    // eTLD+1 example.co.uk plus four labels reaches b.c.d.example.co.uk.
    expect(expressions("https://a.b.c.d.example.co.uk/")).toEqual(
      expect.arrayContaining(["b.c.d.example.co.uk/", "c.d.example.co.uk/", "example.co.uk/"]),
    );
    // Bounded: at most 10 host suffixes plus the host, 6 paths each.
    const deep = expressions("http://l1.l2.l3.l4.l5.l6.l7.l8.l9.l10.l11.l12.example/1/2/3/4/5/6.html?q=1");
    expect(deep.length).toBeLessThanOrEqual(11 * 6);
  });

  it("hashes with SHA-256 (FIPS 180-2 vector)", () => {
    expect(sha256("abc").toString("hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

const EVIL = "http://evil.example/login.html";
const evilHash = sha256("evil.example/login.html");

function safeBrowsingStub(answer: (prefixes: string[]) => unknown, status = 200) {
  const requests: URL[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url);
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("k");
    const prefixes = url.searchParams.getAll("hashPrefixes");
    return new Response(JSON.stringify(answer(prefixes)), { status });
  }) as unknown as typeof fetch;
  return { requests, fetchImpl };
}

describe("LinkSafetyChecker (Safe Browsing v5)", () => {
  it("sends only 4-byte hash prefixes and flags a listed page", async () => {
    const { requests, fetchImpl } = safeBrowsingStub(() => ({
      fullHashes: [{ fullHash: evilHash.toString("base64"), fullHashDetails: [{ threatType: "SOCIAL_ENGINEERING" }] }],
      cacheDuration: "300s",
    }));
    const checker = new LinkSafetyChecker({ provider: "safe-browsing", apiKey: "k", fetchImpl });
    expect(await checker.check(EVIL)).toEqual({ verdict: "unsafe", threats: ["SOCIAL_ENGINEERING"] });

    const [request] = requests;
    expect(request!.origin + request!.pathname).toBe("https://safebrowsing.googleapis.com/v5/hashes:search");
    expect(request!.search).not.toContain("evil");
    for (const prefix of request!.searchParams.getAll("hashPrefixes")) {
      expect(Buffer.from(prefix, "base64url")).toHaveLength(4);
    }
  });

  it("caches answers: a second check makes no request", async () => {
    const { requests, fetchImpl } = safeBrowsingStub(() => ({ cacheDuration: "600s" }));
    const checker = new LinkSafetyChecker({ provider: "safe-browsing", apiKey: "k", fetchImpl });
    expect((await checker.check("https://news.example/story")).verdict).toBe("safe");
    expect((await checker.check("https://news.example/story")).verdict).toBe("safe");
    expect(requests).toHaveLength(1);
  });

  it("compares full hashes: a prefix collision alone is not a match", async () => {
    const collision = Buffer.concat([evilHash.subarray(0, 4), Buffer.alloc(28, 7)]);
    const { fetchImpl } = safeBrowsingStub(() => ({
      fullHashes: [{ fullHash: collision.toString("base64"), fullHashDetails: [{ threatType: "MALWARE" }] }],
    }));
    const checker = new LinkSafetyChecker({ provider: "safe-browsing", apiKey: "k", fetchImpl });
    expect((await checker.check(EVIL)).verdict).toBe("safe");
  });

  it("ignores unknown threat types and details with attributes (canary, frame only)", async () => {
    const { fetchImpl } = safeBrowsingStub(() => ({
      fullHashes: [
        {
          fullHash: evilHash.toString("base64"),
          fullHashDetails: [{ threatType: "SOMETHING_NEW" }, { threatType: "MALWARE", attributes: ["CANARY"] }],
        },
      ],
    }));
    const checker = new LinkSafetyChecker({ provider: "safe-browsing", apiKey: "k", fetchImpl });
    expect((await checker.check(EVIL)).verdict).toBe("safe");
  });

  it("keeps a positive answer at most 30 minutes, whatever the cache duration", async () => {
    let now = 0;
    const { requests, fetchImpl } = safeBrowsingStub(() => ({
      fullHashes: [{ fullHash: evilHash.toString("base64"), fullHashDetails: [{ threatType: "MALWARE" }] }],
      cacheDuration: "86400s",
    }));
    const checker = new LinkSafetyChecker({
      provider: "safe-browsing",
      apiKey: "k",
      fetchImpl,
      now: () => now,
      cache: memoryLinkSafetyCache(100, () => now),
    });
    await checker.check(EVIL);
    now = 29 * 60_000;
    await checker.check(EVIL);
    const before = requests.length;
    now = 31 * 60_000;
    expect((await checker.check(EVIL)).verdict).toBe("unsafe");
    expect(requests.length).toBeGreaterThan(before);
  });

  it("says unknown, not safe, when Google can't answer, and nothing is cached", async () => {
    const { requests, fetchImpl } = safeBrowsingStub(() => ({}), 503);
    const checker = new LinkSafetyChecker({ provider: "safe-browsing", apiKey: "k", fetchImpl });
    expect(await checker.check(EVIL)).toEqual({ verdict: "unknown", threats: [], reason: "provider-error" });
    await checker.check(EVIL);
    expect(requests).toHaveLength(2);
  });

  it("without a key it asks nobody", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const checker = new LinkSafetyChecker({ provider: "safe-browsing", apiKey: "", fetchImpl });
    expect((await checker.check(EVIL)).reason).toBe("no-key");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("LinkSafetyChecker (Web Risk)", () => {
  it("a prefix with a listed hash is kept no longer than the answer for the others under it", async () => {
    let now = 0;
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      const prefix = Buffer.from(new URL(String(input)).searchParams.get("hashPrefix")!, "base64url");
      return new Response(
        JSON.stringify(
          prefix.equals(evilHash.subarray(0, 4))
            ? {
                threats: [{ threatTypes: ["MALWARE"], hash: evilHash.toString("base64"), expireTime: "1970-01-01T00:30:00Z" }],
                negativeExpireTime: "1970-01-01T00:01:00Z",
              }
            : { negativeExpireTime: "1970-01-01T01:00:00Z" },
        ),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const checker = new LinkSafetyChecker({
      provider: "web-risk",
      apiKey: "k",
      fetchImpl,
      now: () => now,
      cache: memoryLinkSafetyCache(100, () => now),
    });
    await checker.check(EVIL);
    const first = calls.length;
    now = 2 * 60_000; // past the negative expiry, before the match's
    await checker.check(EVIL);
    const asked = calls.map((url) => new URL(url).searchParams.get("hashPrefix"));
    // Only the listed hash's prefix is asked again; the others are still fresh.
    expect(asked.slice(first)).toEqual([evilHash.subarray(0, 4).toString("base64url")]);
  });

  it("asks one prefix per request with the threat lists, and honours expiry times", async () => {
    const requests: URL[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url);
      const prefix = Buffer.from(url.searchParams.get("hashPrefix")!, "base64url");
      const hit = prefix.equals(evilHash.subarray(0, 4));
      return new Response(
        JSON.stringify(
          hit
            ? { threats: [{ threatTypes: ["MALWARE"], hash: evilHash.toString("base64"), expireTime: "1970-01-01T00:10:00Z" }] }
            : { negativeExpireTime: "1970-01-01T01:00:00Z" },
        ),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const checker = new LinkSafetyChecker({ provider: "web-risk", apiKey: "k", fetchImpl, now: () => 0 });
    expect(await checker.check(EVIL)).toEqual({ verdict: "unsafe", threats: ["MALWARE"] });
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.origin + request.pathname).toBe("https://webrisk.googleapis.com/v1/hashes:search");
      expect(request.searchParams.getAll("threatTypes")).toEqual(["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE"]);
      expect(Buffer.from(request.searchParams.get("hashPrefix")!, "base64url")).toHaveLength(4);
    }
  });
});

describe("linkSafetyFromEnv", () => {
  it("is off without a key, Safe Browsing by default, Web Risk by setting", () => {
    expect(linkSafetyFromEnv({})).toBeNull();
    expect(linkSafetyFromEnv({ SAFE_BROWSING_API_KEY: "a" })?.provider).toBe("safe-browsing");
    expect(linkSafetyFromEnv({ LINK_SAFETY_PROVIDER: "web-risk", WEB_RISK_API_KEY: "b" })?.provider).toBe("web-risk");
    expect(linkSafetyFromEnv({ SAFE_BROWSING_API_KEY: "a", LINK_SAFETY: "false" })).toBeNull();
  });
});

describe("offline phishing snapshot", () => {
  it("matches only exact listed URLs without egress and expires unavailable data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "local-phishing-"));
    const file = join(dir, "snapshot.json");
    let now = 1_000_000;
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const listed = "https://listed.example/login?x=1";
    const snapshot = { version: 1, source: "Phishing.Database", createdAt: now,
      expiresAt: now + 180_000, hashes: [localPhishingUrlHash(listed)] };
    const checker = linkSafetyFromEnv({ LINK_SAFETY_PROVIDER: "local-phishing",
      LINK_SAFETY_SNAPSHOT_PATH: file, SAFE_BROWSING_API_KEY: "not-used" }, { now: () => now, fetchImpl })!;
    try {
      expect(await checker.check(listed)).toEqual({ verdict: "unknown", threats: [], reason: "snapshot-unavailable" });
      await writeFile(file, JSON.stringify(snapshot));
      now += 60_000;
      expect(await checker.check(listed + "#ignored")).toEqual({ verdict: "unsafe", threats: ["SOCIAL_ENGINEERING"] });
      for (const u of ["https://listed.example/other", "http://listed.example/login?x=1",
        "https://listed.example/login?x=2", "https://listed.example:8443/login?x=1",
        "https://sub.listed.example/login?x=1"]) expect(await checker.check(u)).toEqual({ verdict: "unknown", threats: [], reason: "not-listed" });
      await writeFile(file + ".next", JSON.stringify({ ...snapshot, expiresAt: snapshot.expiresAt + 60_000,
        hashes: [localPhishingUrlHash("https://other.example/")] }));
      await rename(file + ".next", file);
      now += 60_000;
      expect((await checker.check(listed)).verdict).toBe("unsafe");
      await writeFile(file + ".next", "invalid");
      await rename(file + ".next", file);
      now += 60_000;
      expect((await checker.check(listed)).reason).toBe("snapshot-unavailable");
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("does not fall back to Google on missing local settings or invalid selection", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const checker = linkSafetyFromEnv({ LINK_SAFETY_PROVIDER: "local-phishing", SAFE_BROWSING_API_KEY: "k" }, { fetchImpl })!;
    expect((await checker.check("https://example.com")).reason).toBe("snapshot-unavailable");
    expect(linkSafetyFromEnv({ LINK_SAFETY_PROVIDER: "typo", SAFE_BROWSING_API_KEY: "k" })).toBeNull();
    const relative = linkSafetyFromEnv({ LINK_SAFETY_PROVIDER: "local-phishing", LINK_SAFETY_SNAPSHOT_PATH: "relative.json" }, { fetchImpl })!;
    expect((await relative.check("https://example.com")).reason).toBe("snapshot-unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(localPhishingUrlHash("https://user:secret@example.com")).toBeNull();
  });
});

describe("offline phishing snapshot compilation", () => {
  it("publishes only checksum-matching, fresh source data atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "local-phishing-build-"));
    const input = join(dir, "input.txt"), output = join(dir, "output.json");
    const rows = "https://listed.example/login\nhttps://listed.example/login\n# comment\n";
    const checksum = createHash("sha256").update(rows).digest("hex");
    const publication = new Date(Date.now() - 1000).toISOString();
    const run = (sha: string, stamp: string) => promisify(execFile)(process.execPath,
      ["--import", "tsx", "scripts/build-local-phishing-snapshot.ts", input, output, sha, stamp],
      { timeout: 10_000 });
    try {
      await writeFile(input, rows);
      await run(checksum, publication);
      const before = await readFile(output, "utf8");
      expect(JSON.parse(before).hashes).toEqual([localPhishingUrlHash("https://listed.example/login")]);
      await expect(run("0".repeat(64), publication)).rejects.toThrow();
      await expect(run(checksum, "2000-01-01T00:00:00.000Z")).rejects.toThrow();
      expect(await readFile(output, "utf8")).toBe(before);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 20_000);
});

describe("operator-attested snapshot publication", () => {
  it("verifies the source attestation and preserves the committed generation across invocations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "local-phishing-attestation-"));
    const input = join(dir, "input.txt"), output = join(dir, "output.json");
    const manifest = join(dir, "manifest.json"), keyFile = join(dir, "public.pem");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const run = (mode = "--attested") => promisify(execFile)(process.execPath,
      ["--import", "tsx", "scripts/build-local-phishing-snapshot.ts", input, output, mode, manifest, keyFile],
      { timeout: 10_000 });
    const now = Date.now(), publication = new Date(now - 1000).toISOString();
    const source = "Phishing.Database";
    const attest = async (rows: string, stamp: string, valid = true) => {
      await writeFile(input, rows);
      const sha256 = createHash("sha256").update(rows).digest("hex");
      const signature = sign(null, Buffer.from(JSON.stringify(["papel-phishing-publication-v1", source, stamp, sha256])), privateKey);
      await writeFile(manifest, JSON.stringify({version: 1, source, sha256, publication: stamp,
        signature: valid ? signature.toString("base64") : Buffer.alloc(64).toString("base64")}));
    };
    try {
      await writeFile(keyFile, publicKey.export({type: "spki", format: "pem"}));
      const original = "https://listed.fixture.invalid/\n";
      await attest(original, publication);
      const published=JSON.parse((await run()).stdout);
      const before = await readFile(output, "utf8");
      expect(published.snapshotSha256).toBe(createHash("sha256").update(before).digest("hex"));
      expect(published.attestationSha256).toBe(createHash("sha256").update(await readFile(manifest)).digest("hex"));
      expect(published.operatorKeySha256).toBe(createHash("sha256").update(publicKey.export({type:"spki",format:"der"})).digest("hex"));
      const verified=JSON.parse((await run("--verify-attested")).stdout);
      expect(verified).toMatchObject({snapshotSha256:published.snapshotSha256,sourceSha256:published.sourceSha256,
        attestationSha256:published.attestationSha256,operatorKeySha256:published.operatorKeySha256,verificationOnly:true,unchanged:true});
      expect(await readFile(output, "utf8")).toBe(before);
      await expect(readFile(output+".publish.lock")).rejects.toMatchObject({code:"ENOENT"});
      await writeFile(output, JSON.stringify({...JSON.parse(before),hashes:[localPhishingUrlHash("https://different.fixture.invalid/")]}));
      await expect(run("--verify-attested")).rejects.toThrow();
      await writeFile(output,before);
      await run(); // Idempotent same publication.
      expect(await readFile(output, "utf8")).toBe(before);
      await attest("https://different.fixture.invalid/\n", publication);
      await expect(run("--verify-attested")).rejects.toThrow();
      await expect(run()).rejects.toThrow();
      await attest(original, new Date(now - 2000).toISOString());
      await expect(run()).rejects.toThrow();
      await attest(original, new Date(now - 500).toISOString(), false);
      await expect(run()).rejects.toThrow();
      await attest(original, new Date(now - 500).toISOString());
      await writeFile(output + ".publish.lock", "fixture in progress");
      await expect(run()).rejects.toThrow();
      expect(await readFile(output + ".publish.lock", "utf8")).toBe("fixture in progress");
      expect(await readFile(output, "utf8")).toBe(before);
      await rm(output + ".publish.lock");
      await run();
      expect(JSON.parse(await readFile(output, "utf8")).createdAt).toBe(now - 500);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 30_000);
});
