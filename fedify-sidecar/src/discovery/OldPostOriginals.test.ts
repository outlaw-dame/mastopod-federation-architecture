import { describe, expect, it, vi } from "vitest";
import { readPodCounts } from "./CountsRefresh.js";
import { OldPostOriginals } from "./OldPostOriginals.js";

const COPY = "https://pod.example/alice/data/1";
const ORIGINAL = "https://old.example/users/alice/statuses/1";
const COUNTS = { likeCount: 1, repostCount: 0, replyCount: 2, outsideLikeCount: 1, outsideRepostCount: 0, outsideReplyCount: 0 };

function setUp({ status = 200, live = true }: { status?: number; live?: boolean } = {}) {
  const fetchPod = vi.fn(async () => new Response(JSON.stringify({ original: ORIGINAL, likes: 40, shares: 5 }), { status }));
  const ap = {
    fetch: vi.fn(async ({ url }: { url: string }) => {
      if (url === COPY) {
        return {
          ok: true as const, finalUrl: COPY,
          body: { id: COPY, type: "Note", previously: ORIGINAL, likes: { totalItems: 1 }, shares: { totalItems: 0 }, replies: { totalItems: 2 } },
        };
      }
      return live
        ? { ok: true as const, finalUrl: url, body: { id: ORIGINAL, type: "Note", likes: { totalItems: 44 }, shares: { totalItems: 6 } } }
        : { ok: false as const, status: 0, reason: "network" };
    }),
  };
  return { fetchPod, ap, originals: new OldPostOriginals({ podUrl: "http://pod.internal:3000", ap, fetchPod: fetchPod as never }) };
}

describe("a post brought along from another server", () => {
  it("counts what the original has now, and what the copy got here", async () => {
    const { originals, ap, fetchPod } = setUp();
    expect(await readPodCounts(ap, COPY, originals)).toMatchObject({
      counts: { likeCount: 45, repostCount: 6, replyCount: 2, outsideLikeCount: 44, outsideRepostCount: 6, outsideReplyCount: 0 },
      original: ORIGINAL,
    });
    expect(String((fetchPod.mock.calls as unknown[][])[0]![0])).toBe(
      `http://pod.internal:3000/api/old-posts/original?post=${encodeURIComponent(COPY)}`,
    );
  });

  it("keeps the numbers from the move once the old server is gone", async () => {
    const { originals } = setUp({ live: false });
    expect(await originals.withOriginal({ id: COPY, previously: ORIGINAL }, COUNTS))
      .toMatchObject({ counts: { likeCount: 41, repostCount: 5, replyCount: 2 }, original: ORIGINAL });
  });

  it("adds nothing for a post that only says so", async () => {
    const { originals, ap } = setUp({ status: 404 });
    expect(await originals.withOriginal({ id: COPY, previously: ORIGINAL }, COUNTS)).toEqual({ counts: COUNTS });
    expect(ap.fetch).not.toHaveBeenCalled();
  });

  it("asks nobody about any other post, and sends no lower number while the Pod can't answer", async () => {
    const { originals, fetchPod } = setUp({ status: 503 });
    expect(await originals.withOriginal({ id: COPY }, COUNTS)).toEqual({ counts: COUNTS });
    expect(fetchPod).not.toHaveBeenCalled();
    await expect(originals.withOriginal({ id: COPY, previously: ORIGINAL }, COUNTS)).rejects.toThrow("503");
  });
});
