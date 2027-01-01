import { describe, expect, it, vi } from "vitest";
import { BroughtThreads } from "./BroughtThreads.js";

const at = (id: string) => `https://pod.example/alice/data/${id}`;
const was = (id: string) => `https://old.example/users/alice/statuses/${id}`;

/** first ← second ← third, and a stranger's answer to first; all but the stranger's brought along. */
function setUp({ confirmed = true, missing = "" } = {}) {
  const post = (id: string, parent: string | null, answers: string[]) => ({
    id: at(id), type: "Note", previously: was(id), ...(parent ? { inReplyTo: parent } : {}), replies: `${at(id)}/replies`, answers,
  });
  const posts = new Map([
    post("first", "https://elsewhere.example/notes/1", [at("second"), "https://stranger.example/notes/9"]),
    post("second", at("first"), [at("third")]),
    post("third", at("second"), []),
  ].map((one) => [one.id, one]));
  const log: string[] = [];
  const kept = new Map<string, number>();
  const redis = {
    set: vi.fn(async (key: string, _value: string, _ex: string, seconds: number, nx?: string) => {
      if (nx && kept.has(key)) return null;
      kept.set(key, seconds);
      return "OK";
    }),
  };
  const ap = {
    fetch: vi.fn(async ({ url }: { url: string }) => {
      const answered = posts.get(url.replace(/\/replies$/, ""));
      if (!answered || answered.id === missing) return { ok: false as const, status: 503, reason: "remote-status" };
      return { ok: true as const, finalUrl: url, body: url.endsWith("/replies") ? { id: url, type: "Collection", items: answered.answers } : answered };
    }),
  };
  const threads = new BroughtThreads({
    ap, redis,
    isOurs: (uri) => uri.startsWith("https://pod.example/"),
    originals: { originalOf: async (one) => (confirmed ? { uri: String(one["previously"]) } : null) },
    bring: async (uri) => { log.push(uri); return true; },
    readOriginal: (uri) => { log.push(uri); },
  });
  return { threads, log, ap, kept };
}

describe("a brought post that someone opens", () => {
  it("passes on its author's thread from the top, and has the original's conversation read once the app knows of it", async () => {
    const { threads, log, kept } = setUp();
    await threads.open(at("second"));
    expect(log.slice(0, 2)).toEqual([at("second"), was("second")]);
    expect(log.slice(2)).toEqual([at("first"), at("third")]);
    expect([...kept.values()]).toEqual([900]);
    await threads.open(at("second"));
    expect(log).toHaveLength(4);
  });

  it("does nothing for a post that only says it was elsewhere, or that is not ours", async () => {
    const { threads, log, ap } = setUp({ confirmed: false });
    await threads.open(at("second"));
    await threads.open("https://elsewhere.example/notes/1");
    expect(log).toEqual([]);
    expect(ap.fetch).toHaveBeenCalledTimes(1);
  });

  it("reads the answers page by page, embedded or by address", async () => {
    const { threads, log, ap, kept } = setUp();
    const plain = ap.fetch.getMockImplementation()!;
    const replies = `${at("first")}/replies`;
    const pages: Record<string, unknown> = {
      [replies]: { id: replies, type: "Collection", first: { type: "CollectionPage", items: [], next: `${replies}?page=2` } },
      [`${replies}?page=2`]: { id: `${replies}?page=2`, type: "CollectionPage", items: [at("second")], next: `${replies}?page=2` },
    };
    ap.fetch.mockImplementation(async (request) => pages[request.url]
      ? { ok: true as const, finalUrl: request.url, body: pages[request.url] as never }
      : plain(request));
    await threads.open(at("first"));
    expect(log).toEqual([at("first"), was("first"), at("second"), at("third")]);
    expect([...kept.values()]).toEqual([900]);
  });

  it("goes on with what it can read, and tries again soon", async () => {
    const { threads, log, kept } = setUp({ missing: at("third") });
    await threads.open(at("first"));
    expect(log.slice(0, 3)).toEqual([at("first"), was("first"), at("second")]);
    expect([...kept.values()]).toEqual([60]);
  });

  it("never throws", async () => {
    const { threads, ap } = setUp();
    ap.fetch.mockRejectedValue(new Error("no network"));
    await expect(threads.open(at("first"))).resolves.toBeUndefined();
  });
});
