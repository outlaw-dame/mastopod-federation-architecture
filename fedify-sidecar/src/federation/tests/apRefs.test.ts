/**
 * Tests for the ActivityPub conversation reference helpers.
 */

import { describe, expect, it } from "vitest";
import {
  extractRepliesUri,
  extractContextCollectionUri,
  extractContextHistoryUri,
  extractHistoryCollectionUri,
  extractItems,
  extractNextUri,
  extractId,
  extractAttributedTo,
  extractInReplyToUri,
  extractQuoteUri,
  readOriginEngagementCounts,
} from "../conversation-backfill/apRefs.js";

describe("extractRepliesUri", () => {
  it("returns string URI directly", () => {
    expect(extractRepliesUri({ replies: "https://example.com/note/1/replies" }))
      .toBe("https://example.com/note/1/replies");
  });

  it("returns id from object form", () => {
    expect(extractRepliesUri({ replies: { id: "https://example.com/note/1/replies", type: "Collection" } }))
      .toBe("https://example.com/note/1/replies");
  });

  it("returns null for missing replies", () => {
    expect(extractRepliesUri({ type: "Note" })).toBeNull();
  });

  it("returns null for non-object", () => {
    expect(extractRepliesUri(null)).toBeNull();
    expect(extractRepliesUri("string")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(extractRepliesUri({ replies: "" })).toBeNull();
  });
});

describe("extractContextHistoryUri", () => {
  it("returns contextHistory string URI", () => {
    expect(extractContextHistoryUri({ contextHistory: "https://example.com/posts/1/context/history" }))
      .toBe("https://example.com/posts/1/context/history");
  });

  it("returns contextHistory object id URI", () => {
    expect(extractContextHistoryUri({ contextHistory: { id: "https://example.com/posts/1/context/history" } }))
      .toBe("https://example.com/posts/1/context/history");
  });

  it("returns null for non-http values", () => {
    expect(extractContextHistoryUri({ contextHistory: "urn:test:history" })).toBeNull();
  });
});

describe("extractContextCollectionUri", () => {
  it("returns context string URI", () => {
    expect(extractContextCollectionUri({ context: "https://example.com/posts/1/context" }))
      .toBe("https://example.com/posts/1/context");
  });

  it("returns context object id URI", () => {
    expect(extractContextCollectionUri({ context: { id: "https://example.com/posts/1/context" } }))
      .toBe("https://example.com/posts/1/context");
  });

  it("returns null for non-http values", () => {
    expect(extractContextCollectionUri({ context: "not-a-url" })).toBeNull();
  });
});

describe("extractHistoryCollectionUri", () => {
  it("returns history URI from compact key", () => {
    expect(extractHistoryCollectionUri({ history: "https://example.com/posts/1/context/history" }))
      .toBe("https://example.com/posts/1/context/history");
  });

  it("returns history URI from expanded bad1 key", () => {
    expect(extractHistoryCollectionUri({
      "https://w3id.org/fep/bad1#history": {
        id: "https://example.com/posts/1/context/history",
      },
    })).toBe("https://example.com/posts/1/context/history");
  });

  it("returns null for non-http values", () => {
    expect(extractHistoryCollectionUri({ history: "urn:history:test" })).toBeNull();
  });
});

describe("extractItems", () => {
  it("prefers orderedItems over items", () => {
    expect(extractItems({
      orderedItems: ["https://a.com/1", "https://a.com/2"],
      items: ["https://b.com/3"],
    })).toEqual(["https://a.com/1", "https://a.com/2"]);
  });

  it("falls back to items", () => {
    expect(extractItems({ items: ["https://a.com/1"] }))
      .toEqual(["https://a.com/1"]);
  });

  it("extracts id from object items", () => {
    expect(extractItems({
      orderedItems: [
        "https://a.com/1",
        { id: "https://a.com/2", type: "Note" },
        { noId: true },
      ],
    })).toEqual(["https://a.com/1", "https://a.com/2"]);
  });

  it("returns empty for missing items", () => {
    expect(extractItems({})).toEqual([]);
  });

  it("returns empty for non-array items", () => {
    expect(extractItems({ items: "not-an-array" })).toEqual([]);
  });
});

describe("extractNextUri", () => {
  it("returns string next", () => {
    expect(extractNextUri({ next: "https://a.com/page2" }, "next"))
      .toBe("https://a.com/page2");
  });

  it("returns id from object next", () => {
    expect(extractNextUri({ next: { id: "https://a.com/page2" } }, "next"))
      .toBe("https://a.com/page2");
  });

  it("returns string first", () => {
    expect(extractNextUri({ first: "https://a.com/page1" }, "first"))
      .toBe("https://a.com/page1");
  });

  it("returns null when key missing", () => {
    expect(extractNextUri({}, "next")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(extractNextUri({ next: "" }, "next")).toBeNull();
  });
});

describe("extractId", () => {
  it("returns id string", () => {
    expect(extractId({ id: "https://a.com/1" })).toBe("https://a.com/1");
  });

  it("returns null for non-string id", () => {
    expect(extractId({ id: 42 })).toBeNull();
  });

  it("returns null for non-object", () => {
    expect(extractId(null)).toBeNull();
  });
});

describe("extractAttributedTo", () => {
  it("returns string attributedTo", () => {
    expect(extractAttributedTo({ attributedTo: "https://a.com/user/1" }))
      .toBe("https://a.com/user/1");
  });

  it("returns id from object attributedTo", () => {
    expect(extractAttributedTo({ attributedTo: { id: "https://a.com/user/1" } }))
      .toBe("https://a.com/user/1");
  });

  it("takes the first of several, as PeerTube names the account and then its channel", () => {
    expect(extractAttributedTo({ attributedTo: [{ type: "Person", id: "https://a.com/accounts/1" }, { type: "Group", id: "https://a.com/channels/1" }] }))
      .toBe("https://a.com/accounts/1");
    expect(extractAttributedTo({ attributedTo: ["https://a.com/user/1"] })).toBe("https://a.com/user/1");
    expect(extractAttributedTo({ attributedTo: [] })).toBeNull();
  });

  it("falls back to actor field", () => {
    expect(extractAttributedTo({ actor: "https://a.com/user/1" }))
      .toBe("https://a.com/user/1");
  });

  it("returns null when neither present", () => {
    expect(extractAttributedTo({})).toBeNull();
  });
});

// ============================================================================
// Service integration tests (with mocked signing and queue)
// ============================================================================

describe("extractInReplyToUri", () => {
  it("reads string and {id} forms, http(s) only", () => {
    expect(extractInReplyToUri({ inReplyTo: "https://a.example/1" })).toBe("https://a.example/1");
    expect(extractInReplyToUri({ inReplyTo: { id: "https://a.example/2" } })).toBe("https://a.example/2");
    expect(extractInReplyToUri({ inReplyTo: "tag:a.example,2026:1" })).toBeNull();
    expect(extractInReplyToUri({})).toBeNull();
  });
});

describe("extractQuoteUri", () => {
  it("prefers FEP-044f quote, then older forms and Misskey's", () => {
    expect(extractQuoteUri({ quote: "https://a.example/q", quoteUrl: "https://a.example/old" })).toBe("https://a.example/q");
    expect(extractQuoteUri({ quoteUri: "https://a.example/u" })).toBe("https://a.example/u");
    expect(extractQuoteUri({ _misskey_quote: "https://m.example/notes/1" })).toBe("https://m.example/notes/1");
    expect(extractQuoteUri({})).toBeNull();
  });
});

describe("readOriginEngagementCounts", () => {
  it("reads totalItems of likes, shares and replies", () => {
    expect(readOriginEngagementCounts({
      likes: { id: "https://a.example/1/likes", type: "Collection", totalItems: 12 },
      shares: { type: "Collection", totalItems: 3 },
      replies: { type: "Collection", totalItems: 0, first: {} },
    })).toEqual({ likeCount: 12, repostCount: 3, replyCount: 0 });
  });

  it("leaves out counts that are missing or not whole non-negative numbers", () => {
    expect(readOriginEngagementCounts({ likes: "https://a.example/1/likes", shares: { totalItems: -1 }, replies: { totalItems: 1.5 } })).toBeNull();
    expect(readOriginEngagementCounts({ likes: { totalItems: "7" } })).toBeNull();
    expect(readOriginEngagementCounts({ likes: { totalItems: 7 } })).toEqual({ likeCount: 7 });
  });
});
