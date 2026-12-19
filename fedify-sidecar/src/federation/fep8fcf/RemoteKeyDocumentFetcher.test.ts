import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { secureActivityPubRequest } from "../../security/activitypub-egress-policy.js";
import { fetchRemoteKeyDocument, fetchRemoteActivityPubDocument } from "./RemoteKeyDocumentFetcher.js";

vi.mock("../../security/activitypub-egress-policy.js", () => ({
  secureActivityPubRequest: vi.fn(),
}));

const requestMock = vi.mocked(secureActivityPubRequest);
const PEM = "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----";

function responseBody(chunks: Array<string | Buffer>) {
  const destroy = vi.fn();
  return {
    destroy,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      }
    },
  };
}

function response(statusCode: number, payload: unknown, headers: Record<string, string> = {}) {
  const body = responseBody([
    typeof payload === "string" ? payload : JSON.stringify(payload),
  ]);
  return { statusCode, headers, body } as any;
}

const options = {
  userAgent: "test-agent",
  timeoutMs: 5_000,
};

beforeEach(() => {
  requestMock.mockReset();
});

describe("fetchRemoteKeyDocument", () => {
  it("uses the shared pinned-DNS egress policy and extracts a bounded PEM", async () => {
    requestMock.mockResolvedValueOnce(response(200, { publicKey: { publicKeyPem: PEM } }));

    const result = await fetchRemoteKeyDocument("https://remote.example/users/alice#main-key", options);

    expect(result).toMatchObject({
      publicKeyPem: PEM,
      resolvedUrl: "https://remote.example/users/alice",
    });
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(String(requestMock.mock.calls[0]?.[0])).toBe("https://remote.example/users/alice");
    expect(requestMock.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      bodyTimeout: 5_000,
      headersTimeout: 5_000,
    });
  });

  it("revalidates a same-origin redirect through the secure request helper", async () => {
    const redirect = response(302, "", { location: "/actors/alice" });
    requestMock
      .mockResolvedValueOnce(redirect)
      .mockResolvedValueOnce(response(200, { publicKeyPem: PEM }));

    const result = await fetchRemoteKeyDocument("https://remote.example/users/alice#main-key", options);

    expect(result?.resolvedUrl).toBe("https://remote.example/actors/alice");
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(String(requestMock.mock.calls[1]?.[0])).toBe("https://remote.example/actors/alice");
    expect(redirect.body.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects a cross-origin redirect before making the redirected request", async () => {
    const redirect = response(302, "", { location: "https://other.example/key" });
    requestMock.mockResolvedValueOnce(redirect);

    await expect(fetchRemoteKeyDocument("https://remote.example/users/alice#main-key", options))
      .resolves.toBeNull();

    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(redirect.body.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized document before JSON parsing and destroys the body", async () => {
    const body = responseBody([Buffer.alloc(40_000), Buffer.alloc(30_000)]);
    requestMock.mockResolvedValueOnce({ statusCode: 200, headers: {}, body } as any);

    await expect(fetchRemoteKeyDocument("https://remote.example/users/alice#main-key", {
      ...options,
      maxResponseBytes: 65_536,
    })).resolves.toBeNull();

    expect(body.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized public key PEM", async () => {
    requestMock.mockResolvedValueOnce(response(200, {
      publicKeyPem: `-----BEGIN PUBLIC KEY-----${"x".repeat(2_000)}`,
    }));

    await expect(fetchRemoteKeyDocument("https://remote.example/users/alice#main-key", {
      ...options,
      maxPublicKeyPemBytes: 1_024,
    })).resolves.toBeNull();
  });

  it("rejects invalid or credential-bearing key IDs before egress", async () => {
    await expect(fetchRemoteKeyDocument("not-a-url", options)).resolves.toBeNull();
    await expect(fetchRemoteKeyDocument("https://user:pass@remote.example/key", options)).resolves.toBeNull();
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("destroys non-success bodies without materializing them", async () => {
    const notFound = response(404, "x".repeat(10_000));
    requestMock.mockResolvedValueOnce(notFound);

    await expect(fetchRemoteKeyDocument("https://remote.example/users/alice#main-key", options))
      .resolves.toBeNull();

    expect(notFound.body.destroy).toHaveBeenCalledTimes(1);
  });

  it("stops at the redirect ceiling", async () => {
    const first = response(302, "", { location: "/one" });
    const second = response(302, "", { location: "/two" });
    requestMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    await expect(fetchRemoteKeyDocument("https://remote.example/key", {
      ...options,
      maxRedirects: 1,
    })).resolves.toBeNull();

    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(first.body.destroy).toHaveBeenCalledTimes(1);
    expect(second.body.destroy).toHaveBeenCalledTimes(1);
  });
});

describe("discarded remote response streams", () => {
  // Match Undici's asynchronous abort emission on an unread response body.
  class AbortOnDestroyBody extends Readable {
    override _read(): void {}
    override _destroy(_error: Error | null, callback: (error?: Error | null) => void): void {
      queueMicrotask(() => callback(Object.assign(new Error("Request aborted"), { code: "UND_ERR_ABORTED" })));
    }
  }

  it.each([404, 503, 302])("contains asynchronous abort after rejecting HTTP %i and can fetch again", async (statusCode) => {
    const body = new AbortOnDestroyBody();
    // Observe close without events.once(), which itself installs an error listener
    // and would mask the original unhandled-error regression.
    const closed = new Promise<void>(resolve => body.once("close", resolve));
    requestMock.mockResolvedValueOnce({ statusCode, headers: {}, body } as any);
    requestMock.mockResolvedValueOnce(response(200, { publicKeyPem: PEM }));

    await expect(fetchRemoteActivityPubDocument("https://remote.example/key", options)).resolves.toBeNull();
    await closed;
    expect(body.destroyed).toBe(true);
    await expect(fetchRemoteKeyDocument("https://remote.example/key", options)).resolves.toMatchObject({ publicKeyPem: PEM });
  });

  it("contains a real stream error while reading and never returns partial JSON", async () => {
    const body = new Readable({
      read() {
        this.push(Buffer.from('{"publicKeyPem":'));
        this.destroy(new Error("response interrupted"));
      },
    });
    requestMock.mockResolvedValueOnce({ statusCode: 200, headers: {}, body } as any);
    await expect(fetchRemoteActivityPubDocument("https://remote.example/key", options)).resolves.toBeNull();
    expect(body.destroyed).toBe(true);
  });
});

describe("signed reads and failure reasons", () => {
  it("signs every hop, including a same-origin redirect, with its own target", async () => {
    requestMock
      .mockResolvedValueOnce(response(301, "", { location: "/users/alice-moved" }))
      .mockResolvedValueOnce(response(200, { id: "https://remote.example/users/alice-moved" }));
    const sign = vi.fn(async (url: string) => ({ date: "d", signature: `sig:${url}` }));

    const result = await fetchRemoteActivityPubDocument("https://remote.example/users/alice", { ...options, sign });

    expect(result?.resolvedUrl).toBe("https://remote.example/users/alice-moved");
    expect(sign.mock.calls.map((call) => call[0])).toEqual([
      "https://remote.example/users/alice",
      "https://remote.example/users/alice-moved",
    ]);
    expect(requestMock.mock.calls[0]?.[1]).toMatchObject({
      headers: { date: "d", signature: "sig:https://remote.example/users/alice" },
    });
    expect(requestMock.mock.calls[1]?.[1]).toMatchObject({
      headers: { date: "d", signature: "sig:https://remote.example/users/alice-moved" },
    });
  });

  it("reports why a fetch failed: refused, unavailable, network error, invalid body", async () => {
    const failures: unknown[] = [];
    const onFailure = (failure: unknown) => failures.push(failure);
    requestMock
      .mockResolvedValueOnce(response(401, "no"))
      .mockResolvedValueOnce(response(503, "busy"))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(response(200, "not json"));

    for (let i = 0; i < 4; i += 1) {
      await expect(
        fetchRemoteActivityPubDocument("https://remote.example/key", { ...options, onFailure }),
      ).resolves.toBeNull();
    }
    expect(failures).toEqual([
      { kind: "refused", status: 401, signed: false },
      { kind: "unavailable", status: 503, signed: false },
      { kind: "unavailable", signed: false },
      { kind: "invalid", status: 200, signed: false },
    ]);
  });
});

describe("interrupted bodies and the total deadline", () => {
  it("counts a body that broke off as unavailable, not invalid", async () => {
    const failures: unknown[] = [];
    const body = new Readable({
      read() {
        this.push(Buffer.from('{"publicKeyPem":'));
        this.destroy(new Error("ECONNRESET"));
      },
    });
    requestMock.mockResolvedValueOnce({ statusCode: 200, headers: {}, body } as any);
    await expect(
      fetchRemoteActivityPubDocument("https://remote.example/key", { ...options, onFailure: (f) => failures.push(f) }),
    ).resolves.toBeNull();
    expect(failures).toEqual([{ kind: "unavailable", status: 200, signed: false }]);
  });

  it("aborts the request in flight when the total deadline passes", async () => {
    const failures: unknown[] = [];
    requestMock.mockImplementationOnce((_url, opts: any) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    const started = Date.now();
    await expect(
      fetchRemoteActivityPubDocument("https://remote.example/key", {
        ...options,
        totalTimeoutMs: 50,
        onFailure: (f) => failures.push(f),
      }),
    ).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(failures).toEqual([{ kind: "unavailable", signed: false }]);
  });
});
