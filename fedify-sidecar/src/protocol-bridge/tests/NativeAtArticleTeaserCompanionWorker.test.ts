import { describe, expect, it, vi } from "vitest";
import { recordingRepoWriter } from '../../at-adapter/repo/tests/recordingRepoWriter.js';
import { DefaultAtProjectionPolicy } from "../../at-adapter/projection/AtProjectionPolicy.js";
import { DefaultAtProjectionWorker } from "../../at-adapter/projection/AtProjectionWorker.js";
import { InMemoryAtAliasStore } from "../../at-adapter/repo/AtAliasStore.js";

describe("native AT article teaser companion worker", () => {
  it("creates a teaser post companion for local article creates in the same commit", async () => {
    const aliasStore = new InMemoryAtAliasStore();
    const identityRepo = {
      getByCanonicalAccountId: vi.fn().mockResolvedValue({
        canonicalAccountId: "acct:alice",
        atprotoDid: "did:plc:alice",
        atprotoHandle: "alice.example.com",
        status: "active",
      }),
    };
    const repoWriter = recordingRepoWriter();
    const eventPublisher = {
      publish: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new DefaultAtProjectionWorker(
      new DefaultAtProjectionPolicy(),
      identityRepo as any,
      repoWriter as any,
      {} as any,
      {} as any,
      {
        serialize: vi.fn().mockResolvedValue({
          $type: "site.standard.document",
          title: "Local article",
          summary: "Native article summary",
          text: "Native article body",
          publishedAt: "2026-04-03T17:00:00.000Z",
          url: "https://example.com/articles/local",
        }),
      } as any,
      {
        postRkey: vi.fn().mockReturnValue("3karticlelocal"),
        profileRkey: vi.fn(),
      } as any,
      aliasStore,
      eventPublisher as any,
      {
        mediaResolver: {} as any,
        facetBuilder: {} as any,
        embedBuilder: {
          build: vi.fn().mockResolvedValue(undefined),
        } as any,
        recordRefResolver: {} as any,
        subjectResolver: {} as any,
        targetAliasResolver: {} as any,
        followSerializer: {} as any,
        likeSerializer: {} as any,
        repostSerializer: {} as any,
      });

    await worker.onPostCreated({
      canonicalPost: {
        id: "local-article-1",
        authorId: "acct:alice",
        kind: "article",
        title: "Local article",
        summaryPlaintext: "Native article summary",
        bodyPlaintext: "Native article body",
        canonicalUrl: "https://example.com/articles/local",
        visibility: "public",
        publishedAt: "2026-04-03T17:00:00.000Z",
      },
      author: { id: "acct:alice" } as any,
      generateTeaserCompanion: true,
      emittedAt: "2026-04-03T17:00:00.000Z",
    });

    expect(repoWriter.commit).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          collection: "site.standard.document",
          canonicalRefId: "local-article-1",
        }),
        expect.objectContaining({
          collection: "app.bsky.feed.post",
          canonicalRefId: "local-article-1::teaser",
          record: expect.objectContaining({
            $type: "app.bsky.feed.post",
            embed: {
              $type: "app.bsky.embed.external",
              external: {
                uri: "https://example.com/articles/local",
                title: "Local article",
                description: "Native article summary",
              },
            },
          }),
        }),
      ]),
      expect.anything(),
    );
    expect(eventPublisher.publish).toHaveBeenCalledTimes(2);
    await expect(aliasStore.getByCanonicalRefId("local-article-1::teaser")).resolves.toEqual(
      expect.objectContaining({
        collection: "app.bsky.feed.post",
        canonicalUrl: expect.stringContaining("/post/"),
      }),
    );
  });

  it("keeps the stored teaser key when an article create is delivered again", async () => {
    const aliasStore = new InMemoryAtAliasStore();
    const stamp = "2026-04-03T17:00:00.000Z";
    await aliasStore.put({
      canonicalRefId: "local-article-1",
      canonicalType: "article",
      did: "did:plc:alice",
      collection: "site.standard.document",
      rkey: "3karticlelocal",
      atUri: "at://did:plc:alice/site.standard.document/3karticlelocal",
      canonicalUrl: "https://example.com/articles/local",
      createdAt: stamp,
      updatedAt: stamp,
    });
    // A teaser key from before teasers got TIDs.
    await aliasStore.put({
      canonicalRefId: "local-article-1::teaser",
      canonicalType: "post",
      did: "did:plc:alice",
      collection: "app.bsky.feed.post",
      rkey: "66e4798b51035",
      atUri: "at://did:plc:alice/app.bsky.feed.post/66e4798b51035",
      canonicalUrl: "https://bsky.app/profile/did:plc:alice/post/66e4798b51035",
      createdAt: stamp,
      updatedAt: stamp,
    });
    const repoWriter = recordingRepoWriter();
    const worker = new DefaultAtProjectionWorker(
      new DefaultAtProjectionPolicy(),
      {
        getByCanonicalAccountId: vi.fn().mockResolvedValue({
          canonicalAccountId: "acct:alice",
          atprotoDid: "did:plc:alice",
          atprotoHandle: "alice.example.com",
          status: "active",
        }),
      } as any,
      repoWriter as any,
      {} as any,
      {} as any,
      { serialize: vi.fn().mockResolvedValue({ $type: "site.standard.document", title: "Local article" }) } as any,
      { postRkey: vi.fn().mockReturnValue("3knewarticlekey"), profileRkey: vi.fn() } as any,
      aliasStore,
      { publish: vi.fn().mockResolvedValue(undefined) } as any,
      {
        mediaResolver: {} as any,
        facetBuilder: {} as any,
        embedBuilder: { build: vi.fn().mockResolvedValue(undefined) } as any,
        recordRefResolver: {} as any,
        subjectResolver: {} as any,
        targetAliasResolver: {} as any,
        followSerializer: {} as any,
        likeSerializer: {} as any,
        repostSerializer: {} as any,
      });

    await worker.onPostCreated({
      canonicalPost: {
        id: "local-article-1",
        authorId: "acct:alice",
        kind: "article",
        title: "Local article",
        summaryPlaintext: "Native article summary",
        bodyPlaintext: "Native article body",
        canonicalUrl: "https://example.com/articles/local",
        visibility: "public",
        publishedAt: stamp,
      },
      author: { id: "acct:alice" } as any,
      generateTeaserCompanion: true,
      emittedAt: stamp,
    });

    const ops = repoWriter.commit.mock.calls.flatMap((call: any[]) => call[0]);
    expect(ops.find((op: any) => op.canonicalRefId === "local-article-1::teaser")?.rkey).toBe("66e4798b51035");
    await expect(aliasStore.getByCanonicalRefId("local-article-1::teaser")).resolves.toEqual(
      expect.objectContaining({ rkey: "66e4798b51035" }),
    );
  });

  it("updates and deletes the local teaser companion alongside the article record", async () => {
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put({
      canonicalRefId: "local-article-1",
      canonicalType: "article",
      did: "did:plc:alice",
      collection: "site.standard.document",
      rkey: "3karticlelocal",
      atUri: "at://did:plc:alice/site.standard.document/3karticlelocal",
      canonicalUrl: "https://example.com/articles/local",
      createdAt: "2026-04-03T17:00:00.000Z",
      updatedAt: "2026-04-03T17:00:00.000Z",
    });
    const identityRepo = {
      getByCanonicalAccountId: vi.fn().mockResolvedValue({
        canonicalAccountId: "acct:alice",
        atprotoDid: "did:plc:alice",
        atprotoHandle: "alice.example.com",
        status: "active",
      }),
    };
    const repoWriter = recordingRepoWriter();
    const eventPublisher = {
      publish: vi.fn().mockResolvedValue(undefined),
    };

    const worker = new DefaultAtProjectionWorker(
      new DefaultAtProjectionPolicy(),
      identityRepo as any,
      repoWriter as any,
      {} as any,
      {} as any,
      {
        serialize: vi.fn().mockResolvedValue({
          $type: "site.standard.document",
          title: "Local article updated",
          summary: "Updated summary",
          text: "Updated body",
          publishedAt: "2026-04-03T18:00:00.000Z",
          url: "https://example.com/articles/local",
        }),
      } as any,
      {
        postRkey: vi.fn(),
        profileRkey: vi.fn(),
      } as any,
      aliasStore,
      eventPublisher as any,
      {
        mediaResolver: {} as any,
        facetBuilder: {} as any,
        embedBuilder: {
          build: vi.fn().mockResolvedValue(undefined),
        } as any,
        recordRefResolver: {} as any,
        subjectResolver: {} as any,
        targetAliasResolver: {} as any,
        followSerializer: {} as any,
        likeSerializer: {} as any,
        repostSerializer: {} as any,
      });

    await worker.onPostUpdated({
      canonicalPost: {
        id: "local-article-1",
        authorId: "acct:alice",
        kind: "article",
        title: "Local article updated",
        summaryPlaintext: "Updated summary",
        bodyPlaintext: "Updated body",
        canonicalUrl: "https://example.com/articles/local",
        visibility: "public",
        publishedAt: "2026-04-03T18:00:00.000Z",
      },
      author: { id: "acct:alice" } as any,
      generateTeaserCompanion: true,
      emittedAt: "2026-04-03T18:00:00.000Z",
    });

    expect(repoWriter.commit).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          collection: "site.standard.document",
          opType: "update",
        }),
        expect.objectContaining({
          collection: "app.bsky.feed.post",
          canonicalRefId: "local-article-1::teaser",
          opType: "update",
        }),
      ]),
      expect.anything(),
    );

    await worker.onPostDeleted({
      canonicalPostId: "local-article-1",
      canonicalAuthorId: "acct:alice",
      atRecord: {
        collection: "site.standard.document",
        rkey: "3karticlelocal",
      },
      generateTeaserCompanion: true,
      deletedAt: "2026-04-03T18:30:00.000Z",
      emittedAt: "2026-04-03T18:30:00.000Z",
    });

    expect(repoWriter.commit).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          collection: "site.standard.document",
          opType: "delete",
        }),
        expect.objectContaining({
          collection: "app.bsky.feed.post",
          canonicalRefId: "local-article-1::teaser",
          opType: "delete",
        }),
      ]),
      expect.anything(),
    );

    await expect(aliasStore.getByCanonicalRefId("local-article-1")).resolves.toEqual(
      expect.objectContaining({
        deletedAt: "2026-04-03T18:30:00.000Z",
      }),
    );
    await expect(aliasStore.getByCanonicalRefId("local-article-1::teaser")).resolves.toEqual(
      expect.objectContaining({
        deletedAt: "2026-04-03T18:30:00.000Z",
      }),
    );
  });
});
