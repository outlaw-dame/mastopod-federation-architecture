vi.mock("../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BOTH_REFUSED_TTL_MS,
  CAVAGE_TTL_MS,
  SIGNATURE_FORMAT_KEY_PREFIX,
  SignatureFormatMemory,
  isOutboundRfc9421Enabled,
  rememberInboundRfc9421,
  sendWithSignatureFormatFallback,
  type HttpSignatureFormat,
  type SignatureFormatRedis,
} from "./signature-format-memory.js";

const URL_A = "https://a.example/inbox";

/** A remote that answers by the format it is sent; the signer honours the ask unless told otherwise. */
function remote(answer: Partial<Record<HttpSignatureFormat, number | undefined>>, signerAnswers?: HttpSignatureFormat) {
  const sent: HttpSignatureFormat[] = [];
  const discarded: number[] = [];
  const send = vi.fn(async (format: HttpSignatureFormat) => {
    const usedFormat = signerAnswers ?? format;
    sent.push(usedFormat);
    const status = answer[usedFormat];
    const index = sent.length;
    return {
      result: { status, usedFormat },
      ...(status !== undefined ? { status } : {}),
      usedFormat,
      discard: async () => {
        discarded.push(index);
      },
    };
  });
  return { send, sent, discarded };
}

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("unknown hosts are signed draft-cavage by default", () => {
  it("signs an unknown host draft-cavage once and remembers nothing, even when it answers 200", async () => {
    const memory = new SignatureFormatMemory();
    const r = remote({ rfc9421: 200, cavage: 200 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, rfc9421OnUnknownHosts: false, send: r.send });
    expect(r.sent).toEqual(["cavage"]);
    expect(await memory.get("a.example")).toBeNull();
  });

  it("signs RFC 9421 once the host has sent a verified RFC 9421 request, and writes Redis once", async () => {
    const writes: string[] = [];
    const memory = new SignatureFormatMemory({
      redis: { get: async () => null, set: async (key: string) => void writes.push(key) },
    });
    await rememberInboundRfc9421("https://a.example/users/alice#main-key", { memory, enabled: true });
    await rememberInboundRfc9421("https://a.example/users/bob", { memory, enabled: true });
    expect(writes).toEqual([`${SIGNATURE_FORMAT_KEY_PREFIX}a.example`]);
    const r = remote({ rfc9421: 202 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, rfc9421OnUnknownHosts: false, send: r.send });
    expect(r.sent).toEqual(["rfc9421"]);
  });

  it("learns nothing when RFC 9421 is switched off", async () => {
    const memory = new SignatureFormatMemory();
    await rememberInboundRfc9421("https://a.example/users/alice", { memory, enabled: false });
    expect(await memory.get("a.example")).toBeNull();
  });

  it("a host remembered as cavage is still signed cavage", async () => {
    const memory = new SignatureFormatMemory();
    await memory.remember("a.example", "cavage", CAVAGE_TTL_MS);
    const r = remote({ rfc9421: 202, cavage: 202 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, rfc9421OnUnknownHosts: false, send: r.send });
    expect(r.sent).toEqual(["cavage"]);
  });
});

describe("RFC 9421 double-knock", () => {
  // These knock RFC 9421 first on unknown hosts, as OUTBOUND_RFC9421_UNKNOWN_HOSTS=true does.
  const saved = process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"];
  beforeAll(() => {
    process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"] = "true";
  });
  afterAll(() => {
    if (saved === undefined) delete process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"];
    else process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"] = saved;
  });

  it("sends RFC 9421 once to a host that takes it, and remembers it", async () => {
    const memory = new SignatureFormatMemory();
    const r = remote({ rfc9421: 202 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(r.sent).toEqual(["rfc9421"]);
    expect(await memory.get("a.example")).toBe("rfc9421");
  });

  it("knocks once more with cavage on 401, then sends cavage only to that host", async () => {
    const memory = new SignatureFormatMemory();
    const r = remote({ rfc9421: 401, cavage: 202 });
    const out = await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(out).toEqual({ status: 202, usedFormat: "cavage" });
    expect(r.sent).toEqual(["rfc9421", "cavage"]);
    expect(r.discarded).toEqual([1]);
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(r.sent).toEqual(["rfc9421", "cavage", "cavage"]);
  });

  it.each([400, 403])("treats %i as a refusal of the format", async (status) => {
    const r = remote({ rfc9421: status, cavage: 202 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory: new SignatureFormatMemory(), enabled: true, send: r.send });
    expect(r.sent).toEqual(["rfc9421", "cavage"]);
  });

  it.each([404, 410, 429, 500, 503, undefined])("does not knock twice on %s", async (status) => {
    const memory = new SignatureFormatMemory();
    const r = remote({ rfc9421: status });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(r.sent).toEqual(["rfc9421"]);
    expect(await memory.get("a.example")).toBeNull();
  });

  it("takes a refusal from a host known to take RFC 9421 as a real refusal", async () => {
    const memory = new SignatureFormatMemory();
    await memory.remember("a.example", "rfc9421", CAVAGE_TTL_MS);
    const r = remote({ rfc9421: 401, cavage: 202 });
    const out = await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(out).toEqual({ status: 401, usedFormat: "rfc9421" });
    expect(r.sent).toEqual(["rfc9421"]);
  });

  it("does not knock twice when the signer answered cavage (Pod switch off, sidecar-local signer)", async () => {
    const memory = new SignatureFormatMemory();
    const r = remote({ cavage: 401 }, "cavage");
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(r.sent).toEqual(["cavage"]);
    expect(await memory.get("a.example")).toBeNull();
  });

  it("signs draft-cavage when the signer refused the RFC 9421 ask itself, remembering nothing", async () => {
    const memory = new SignatureFormatMemory();
    const send = vi.fn(async (format: HttpSignatureFormat) =>
      format === "rfc9421"
        ? { result: "refused", usedFormat: format, signerRefusedFormat: true }
        : { result: "sent", status: 202, usedFormat: format },
    );
    expect(await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send })).toBe("sent");
    expect(send.mock.calls.map(([f]) => f)).toEqual(["rfc9421", "cavage"]);
    expect(await memory.get("a.example")).toBeNull();
  });

  it("a host that refuses both formats gets cavage only for a short while, then RFC 9421 again", async () => {
    const t = clock();
    const memory = new SignatureFormatMemory({ now: t.now });
    const r = remote({ rfc9421: 403, cavage: 403 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(r.sent).toEqual(["rfc9421", "cavage", "cavage"]);
    t.advance(BOTH_REFUSED_TTL_MS + 1);
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(r.sent.slice(3)).toEqual(["rfc9421", "cavage"]);
  });

  it("tries RFC 9421 again once a cavage-only host's memory expires", async () => {
    const t = clock();
    const memory = new SignatureFormatMemory({ now: t.now });
    await memory.remember("a.example", "cavage", CAVAGE_TTL_MS);
    t.advance(CAVAGE_TTL_MS - 1);
    expect(await memory.get("a.example")).toBe("cavage");
    t.advance(2);
    expect(await memory.get("a.example")).toBeNull();
  });

  it("with the switch off, sends cavage only and remembers nothing", async () => {
    expect(isOutboundRfc9421Enabled({ OUTBOUND_RFC9421_SIGNATURES: "false" })).toBe(false);
    expect(isOutboundRfc9421Enabled({})).toBe(true);
    const memory = new SignatureFormatMemory();
    const r = remote({ cavage: 202 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: false, send: r.send });
    expect(r.sent).toEqual(["cavage"]);
    expect(memory.size).toBe(0);
  });

  it("keys hosts by host and port, case-insensitively", async () => {
    const memory = new SignatureFormatMemory();
    const r = remote({ rfc9421: 401, cavage: 202 });
    await sendWithSignatureFormatFallback({ url: "https://A.Example:8443/inbox", memory, enabled: true, send: r.send });
    expect(await memory.get("a.example:8443")).toBe("cavage");
    expect(await memory.get("a.example")).toBeNull();
  });

  it("keeps at most maxEntries hosts, evicting the least recently used", async () => {
    const memory = new SignatureFormatMemory({ maxEntries: 2 });
    await memory.remember("one.example", "cavage", CAVAGE_TTL_MS);
    await memory.remember("two.example", "cavage", CAVAGE_TTL_MS);
    expect(await memory.get("one.example")).toBe("cavage");
    await memory.remember("three.example", "cavage", CAVAGE_TTL_MS);
    expect(memory.size).toBe(2);
    expect(await memory.get("two.example")).toBeNull();
    expect(await memory.get("one.example")).toBe("cavage");
  });
});

describe("Redis-backed signature format memory", () => {
  const saved = process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"];
  beforeAll(() => {
    process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"] = "true";
  });
  afterAll(() => {
    if (saved === undefined) delete process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"];
    else process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"] = saved;
  });

  function fakeRedis() {
    const store = new Map<string, string>();
    const redis: SignatureFormatRedis & { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> } = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
        return "OK";
      }),
    };
    return { redis, store };
  }

  it("shares what one process learnt with another, reading Redis only on a miss", async () => {
    const { redis } = fakeRedis();
    const t = clock();
    const first = new SignatureFormatMemory({ redis, now: t.now });
    const r = remote({ rfc9421: 401, cavage: 202 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory: first, enabled: true, send: r.send });
    expect(redis.set).toHaveBeenCalledWith(
      `${SIGNATURE_FORMAT_KEY_PREFIX}a.example`,
      `cavage:${t.now() + CAVAGE_TTL_MS}`,
      "PX",
      CAVAGE_TTL_MS,
    );

    const second = new SignatureFormatMemory({ redis, now: t.now });
    const r2 = remote({ rfc9421: 401, cavage: 202 });
    await sendWithSignatureFormatFallback({ url: URL_A, memory: second, enabled: true, send: r2.send });
    await sendWithSignatureFormatFallback({ url: URL_A, memory: second, enabled: true, send: r2.send });
    expect(r2.sent).toEqual(["cavage", "cavage"]);
    expect(redis.get.mock.calls.filter(([key]) => key === `${SIGNATURE_FORMAT_KEY_PREFIX}a.example`)).toHaveLength(2);
  });

  it("writes Redis only when what is remembered changes", async () => {
    const { redis } = fakeRedis();
    const memory = new SignatureFormatMemory({ redis });
    const r = remote({ rfc9421: 202 });
    for (let i = 0; i < 3; i += 1) {
      await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    }
    expect(redis.set).toHaveBeenCalledTimes(1);
  });

  it("a Redis failure never fails the send", async () => {
    const redis: SignatureFormatRedis = {
      get: vi.fn(async () => {
        throw new Error("down");
      }),
      set: vi.fn(async () => {
        throw new Error("down");
      }),
    };
    const memory = new SignatureFormatMemory({ redis });
    const r = remote({ rfc9421: 401, cavage: 202 });
    const out = await sendWithSignatureFormatFallback({ url: URL_A, memory, enabled: true, send: r.send });
    expect(out).toEqual({ status: 202, usedFormat: "cavage" });
    // Still learnt in-process.
    expect(await memory.get("a.example")).toBe("cavage");
  });

  it("ignores a malformed or expired stored value", async () => {
    const { redis, store } = fakeRedis();
    const t = clock();
    store.set(`${SIGNATURE_FORMAT_KEY_PREFIX}a.example`, "hs2019:999999999999999");
    store.set(`${SIGNATURE_FORMAT_KEY_PREFIX}b.example`, `cavage:${t.now() - 1}`);
    const memory = new SignatureFormatMemory({ redis, now: t.now });
    expect(await memory.get("a.example")).toBeNull();
    expect(await memory.get("b.example")).toBeNull();
  });
});
