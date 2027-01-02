import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpAtIdentityResolver } from "../ingress/HttpAtIdentityResolver.js";

describe("HttpAtIdentityResolver", () => {
  it("after invalidate, asks the authority again but keeps the last good document if it can't be reached", async () => {
    let up = true;
    let version = 1;
    const fetchImpl = vi.fn(async () => {
      if (!up) throw new TypeError("fetch failed");
      return jsonResponse({ id: "did:plc:alice", alsoKnownAs: [], service: [], v: version });
    });
    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl: vi.fn().mockResolvedValue([]),
      maxAttempts: 1,
      didDocumentCacheTtlMs: 300_000,
    });
    expect((await resolver.resolveIdentity("did:plc:alice")).didDocument).toMatchObject({ v: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // The authority is down when the account announces a change.
    up = false;
    await resolver.invalidate("did:plc:alice");
    const during = await resolver.resolveIdentity("did:plc:alice");
    expect(during.success).toBe(true);
    expect(during.didDocument).toMatchObject({ v: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // Once it is back, the new document replaces the old one.
    up = true;
    version = 2;
    await resolver.invalidate("did:plc:alice");
    expect((await resolver.resolveIdentity("did:plc:alice")).didDocument).toMatchObject({ v: 2 });
    expect((await resolver.resolveIdentity("did:plc:alice")).didDocument).toMatchObject({ v: 2 });
  });

  it("resolves a did:plc document and confirms the handle via DNS TXT", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://plc.directory/did%3Aplc%3Aalice");
      return jsonResponse({
        id: "did:plc:alice",
        alsoKnownAs: ["at://alice.example.com"],
        service: [
          {
            id: "#atproto_pds",
            type: "AtprotoPersonalDataServer",
            serviceEndpoint: "https://pds.example.com",
          },
        ],
      });
    });
    const resolveTxtImpl = vi.fn().mockResolvedValue([["did=did:plc:alice"]]);

    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl,
    });

    const result = await resolver.resolveIdentity("did:plc:alice");

    expect(result).toEqual({
      success: true,
      handle: "alice.example.com",
      didDocument: expect.objectContaining({
        id: "did:plc:alice",
      }),
    });
    expect(resolveTxtImpl).toHaveBeenCalledWith("_atproto.alice.example.com");
  });

  it("marks the handle invalid when bidirectional resolution does not confirm it", async () => {
    const fetchImpl = vi.fn(async () => {
      return jsonResponse({
        id: "did:plc:alice",
        alsoKnownAs: ["at://alice.example.com"],
      });
    });
    const resolveTxtImpl = vi.fn().mockResolvedValue([["did=did:plc:someone-else"]]);

    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl,
    });

    const result = await resolver.resolveIdentity("did:plc:alice");

    expect(result.success).toBe(true);
    expect(result.handle).toBe("handle.invalid");
  });

  it("supports did:web localhost resolution and well-known handle fallback", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "http://localhost:3000/.well-known/did.json") {
        return jsonResponse({
          id: "did:web:localhost%3A3000",
          alsoKnownAs: ["at://alice.localhost"],
          service: [
            {
              id: "#atproto_pds",
              type: "AtprotoPersonalDataServer",
              serviceEndpoint: "http://localhost:3000",
            },
          ],
        });
      }
      if (url === "https://alice.localhost/.well-known/atproto-did") {
        return textResponse("did:web:localhost%3A3000");
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const resolveTxtImpl = vi.fn().mockRejectedValue(new Error("no TXT"));

    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl,
    });

    const result = await resolver.resolveIdentity("did:web:localhost%3A3000");

    expect(result.success).toBe(true);
    expect(result.handle).toBe("alice.localhost");
  });

  it("resolves path-form did:web identifiers via /<path>/did.json", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/user/alice/did.json") {
        return jsonResponse({
          id: "did:web:example.com:user:alice",
          alsoKnownAs: ["at://alice.example.com"],
          service: [
            {
              id: "#atproto_pds",
              type: "AtprotoPersonalDataServer",
              serviceEndpoint: "https://pds.example.com",
            },
          ],
        });
      }
      if (url === "https://alice.example.com/.well-known/atproto-did") {
        return textResponse("did:web:example.com:user:alice");
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const resolveTxtImpl = vi.fn().mockRejectedValue(new Error("no TXT"));

    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl,
    });

    const result = await resolver.resolveIdentity("did:web:example.com:user:alice");

    expect(result.success).toBe(true);
    expect(result.handle).toBe("alice.example.com");
  });

  it("reuses cached DID documents within the configured TTL", async () => {
    const fetchImpl = vi.fn(async () => {
      return jsonResponse({
        id: "did:plc:alice",
        alsoKnownAs: ["at://alice.example.com"],
        service: [
          {
            id: "#atproto_pds",
            type: "AtprotoPersonalDataServer",
            serviceEndpoint: "https://pds.example.com",
          },
        ],
      });
    });
    const resolveTxtImpl = vi.fn().mockResolvedValue([[("did=did:plc:alice")]]);

    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl,
      didDocumentCacheTtlMs: 60_000,
    });

    const first = await resolver.resolveDocument("did:plc:alice");
    const second = await resolver.resolveDocument("did:plc:alice");

    expect(first.did).toBe("did:plc:alice");
    expect(second.did).toBe("did:plc:alice");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reuses failed DID resolutions within the configured TTL", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      maxAttempts: 1,
      failedResolutionCacheTtlMs: 60_000,
    });

    await expect(resolver.resolveDocument("did:web:prod-chi0.stream.place")).rejects.toThrow(
      "Network error while requesting https://prod-chi0.stream.place/.well-known/did.json",
    );
    await expect(resolver.resolveDocument("did:web:prod-chi0.stream.place")).rejects.toThrow(
      "Network error while requesting https://prod-chi0.stream.place/.well-known/did.json",
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("HttpAtIdentityResolver limits", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Settles when the request is aborted, like a server that never answers. */
  const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
  const elapsed = async <T>(work: Promise<T>): Promise<{ ms: number; value: T }> => {
    const started = Date.now();
    let ms = -1;
    const timed = work.then((value) => { ms = Date.now() - started; return value; });
    await vi.advanceTimersByTimeAsync(120_000);
    return { value: await timed, ms };
  };

  it("gives up on a handle whose DNS and web servers never answer within ten seconds", async () => {
    vi.useFakeTimers();
    const resolver = new HttpAtIdentityResolver({
      fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("https://plc.directory/")
        ? Promise.resolve(jsonResponse({ id: "did:plc:alice", alsoKnownAs: ["at://dead.example.com"] }))
        : hang(init)) as unknown as typeof fetch,
      resolveTxtImpl: vi.fn(() => new Promise<string[][]>(() => undefined)),
      maxAttempts: 5,
    });
    const { ms, value } = await elapsed(resolver.resolveIdentity("did:plc:alice"));
    expect(value).toMatchObject({ success: true, handle: "handle.invalid" });
    expect(ms).toBeLessThanOrEqual(10_100);
  });

  it("limits all attempts at a document together", async () => {
    vi.useFakeTimers();
    const resolver = new HttpAtIdentityResolver({
      fetchImpl: ((_: unknown, init?: RequestInit) => hang(init)) as unknown as typeof fetch,
      maxAttempts: 5,
    });
    const plc = await elapsed(resolver.resolveDidDocument("did:plc:alice"));
    expect(plc.value.success).toBe(false);
    expect(plc.ms).toBeLessThanOrEqual(20_100);
    const web = await elapsed(resolver.resolveDidDocument("did:web:slow.example.com"));
    expect(web.value.success).toBe(false);
    expect(web.ms).toBeLessThanOrEqual(10_100);
  });

  it("gives up on a document whose body stops halfway", async () => {
    vi.useFakeTimers();
    const cancelled = vi.fn();
    const resolver = new HttpAtIdentityResolver({
      fetchImpl: (async () => new Response(new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode('{"id":')),
        cancel: cancelled,
      }))) as unknown as typeof fetch,
    });
    const { ms, value } = await elapsed(resolver.resolveDidDocument("did:plc:alice"));
    expect(value).toMatchObject({ success: false, reason: expect.stringContaining("body timed out") });
    expect(ms).toBeLessThanOrEqual(8_100);
    expect(cancelled).toHaveBeenCalled();
  });

  it("shares one document fetch between lookups with and without the handle", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: "did:plc:alice", alsoKnownAs: ["at://alice.example.com"] }));
    const resolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl: vi.fn().mockResolvedValue([["did=did:plc:alice"]]),
    });
    const [only, full] = await Promise.all([
      resolver.resolveDocumentOnly("did:plc:alice"),
      resolver.resolveDocument("did:plc:alice"),
    ]);
    expect(only).not.toHaveProperty("handle");
    expect(full.handle).toBe("alice.example.com");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not bring back the old shared document once a commit fetched the new one", async () => {
    let version = 1;
    const shared = new Map<string, string>();
    const resolver = new HttpAtIdentityResolver({
      fetchImpl: (async () => jsonResponse({ id: "did:plc:alice", alsoKnownAs: [], v: version })) as unknown as typeof fetch,
      redisCache: {
        get: async (key) => shared.get(key) ?? null,
        set: async (key, value) => { shared.set(key, value); },
        del: async (...keys) => { for (const key of keys) shared.delete(key); },
      },
    });
    expect((await resolver.resolveDocument("did:plc:alice")).didDocument).toMatchObject({ v: 1 });

    version = 2;
    await resolver.invalidate("did:plc:alice");
    expect((await resolver.resolveDidDocument("did:plc:alice")).didDocument).toMatchObject({ v: 2 });
    expect((await resolver.resolveDocument("did:plc:alice")).didDocument).toMatchObject({ v: 2 });
  });

  it("does not cache a document that was invalidated while it was being fetched", async () => {
    const answers: Array<(response: Response) => void> = [];
    const resolver = new HttpAtIdentityResolver({
      fetchImpl: (() => new Promise<Response>((resolve) => answers.push(resolve))) as unknown as typeof fetch,
    });
    const before = resolver.resolveDidDocument("did:plc:alice");
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await resolver.invalidate("did:plc:alice");
    const after = resolver.resolveDidDocument("did:plc:alice");
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!(jsonResponse({ id: "did:plc:alice", v: 2 }));
    expect((await after).didDocument).toMatchObject({ v: 2 });
    answers[0]!(jsonResponse({ id: "did:plc:alice", v: 1 }));
    expect((await before).didDocument).toMatchObject({ v: 1 });
    expect((await resolver.resolveDidDocument("did:plc:alice")).didDocument).toMatchObject({ v: 2 });
  });
});

function jsonResponse(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(JSON.stringify(body), "utf8").toString(),
    },
  });
}

function textResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/plain",
      "content-length": Buffer.byteLength(body, "utf8").toString(),
    },
  });
}
