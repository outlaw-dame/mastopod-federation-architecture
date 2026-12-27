import { describe, expect, it } from "vitest";
import {
  TID_KEY_COLLECTIONS,
  articleTeaserRkey,
  isValidTid,
  nextTid,
  rkeyFitsCollection,
  tidFromSeed,
} from "../AtRkeyService.js";
import {
  deriveArticleTeaserRkey,
  deriveProjectedPostRkey,
} from "../../../protocol-bridge/projectors/atproto/post-shared.js";
import { deriveSocialRkey } from "../../../protocol-bridge/projectors/atproto/social-shared.js";
import { blockCanonicalRefId, blockRkey, listBlockCanonicalRefId } from "../../blocks/AtBlockWriteService.js";

const intent = (id: string) => ({ canonicalIntentId: id }) as Parameters<typeof deriveProjectedPostRkey>[0];

describe("record keys Bluesky's index accepts", () => {
  it("knows a TID from other keys", () => {
    expect(isValidTid("3n5mq6kkezs2m")).toBe(true);
    expect(isValidTid(nextTid())).toBe(true);
    // The 13 hex digits posts used to get, which Bluesky's index left out.
    expect(isValidTid("11f141a0a52dc")).toBe(false);
    expect(isValidTid("self")).toBe(false);
    expect(isValidTid("3n5mq6kkezs2")).toBe(false);
    // The top bit has to be clear, so the first character is at most j.
    expect(isValidTid("kn5mq6kkezs2m")).toBe(false);
  });

  it("gives every post, poll and article a TID, the same one again for the same intent", () => {
    for (const suffix of ["note", "article", "poll-post"]) {
      const first = deriveProjectedPostRkey(intent("intent-1"), suffix);
      expect(isValidTid(first)).toBe(true);
      expect(deriveProjectedPostRkey(intent("intent-1"), suffix)).toBe(first);
      expect(deriveProjectedPostRkey(intent("intent-2"), suffix)).not.toBe(first);
    }
    expect(deriveProjectedPostRkey(intent("i"), "note")).not.toBe(deriveProjectedPostRkey(intent("i"), "article"));
  });

  it("gives a new article's teaser a TID, and an old article the teaser key it already has", () => {
    const article = deriveProjectedPostRkey(intent("article-1"), "article");
    expect(isValidTid(deriveArticleTeaserRkey(article))).toBe(true);
    expect(deriveArticleTeaserRkey(article)).toBe(articleTeaserRkey(article));
    // An article written before the fix keeps finding its teaser for edits and deletes.
    expect(articleTeaserRkey("11f141a0a52dc")).toMatch(/^[0-9a-f]{13}$/);
  });

  it("gives blocks, list blocks, likes, reposts and follows TIDs", () => {
    expect(isValidTid(blockRkey(blockCanonicalRefId("did:plc:alice", "did:plc:bob")))).toBe(true);
    expect(isValidTid(blockRkey(listBlockCanonicalRefId("did:plc:alice", "at://did:plc:x/app.bsky.graph.list/3k")))).toBe(true);
    expect(isValidTid(deriveSocialRkey("like:a:b"))).toBe(true);
    expect(isValidTid(tidFromSeed("anything"))).toBe(true);
  });

  it("holds TID collections to TIDs and leaves the others alone", () => {
    for (const collection of TID_KEY_COLLECTIONS) {
      expect(rkeyFitsCollection(collection, "11f141a0a52dc")).toBe(false);
      expect(rkeyFitsCollection(collection, nextTid())).toBe(true);
    }
    expect(rkeyFitsCollection("app.bsky.actor.profile", "self")).toBe(true);
    expect(rkeyFitsCollection("site.standard.document", "anything-goes")).toBe(true);
  });
});
