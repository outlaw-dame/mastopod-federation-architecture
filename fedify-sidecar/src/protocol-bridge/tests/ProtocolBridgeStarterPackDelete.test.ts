import { describe, expect, it } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { isOwnStarterPackUri } from "../activitypub/translators/shared.js";

const ALICE = "https://pod.example/alice";
const PACK = `${ALICE}/data/starter-packs/abc-1`;

function context(aliases: Record<string, string> = {}): TranslationContext {
  return {
    now: () => new Date("2026-12-20T10:00:00.000Z"),
    fetchLinkPreviews: false,
    resolveActorRef: async (ref: CanonicalActorRef) => ({
      ...ref,
      canonicalAccountId: "acct:alice",
      did: "did:plc:alice",
      activityPubActorUri: ALICE,
    }),
    resolveObjectRef: async (ref: CanonicalObjectRef) => ({
      canonicalObjectId: ref.canonicalObjectId,
      atUri: (ref.canonicalObjectId && aliases[ref.canonicalObjectId]) || ref.atUri || null,
      cid: null,
      activityPubObjectId: ref.activityPubObjectId ?? null,
      canonicalUrl: ref.canonicalUrl ?? null,
    }),
  };
}

const deleteOf = (object: unknown, actor = ALICE) => ({
  id: `${actor}/activities/del-1`,
  type: "Delete",
  actor,
  object,
});

describe("Delete of a starter pack is not a post delete", () => {
  const translator = new ActivityPubToCanonicalTranslator();

  it("ignores a Delete whose object is the actor's own starter pack, with no projected post", async () => {
    expect(await translator.translate(deleteOf(PACK), context())).toBeNull();
  });

  it("still translates a Delete of a post, bare or typed", async () => {
    const bare = await translator.translate(deleteOf(`${ALICE}/data/notes/1`), context());
    expect(bare?.kind).toBe("PostDelete");
    const typed = await translator.translate(deleteOf({ id: `${ALICE}/data/notes/2`, type: "Note" }), context());
    expect(typed?.kind).toBe("PostDelete");
  });

  it("still translates it when a post was projected for that object, or it is in someone else's container", async () => {
    const projected = await translator.translate(
      deleteOf(PACK),
      context({ [PACK]: "at://did:plc:alice/app.bsky.feed.post/3kpost" }),
    );
    expect(projected?.kind).toBe("PostDelete");
    const others = await translator.translate(deleteOf("https://pod.example/bob/data/starter-packs/x"), context());
    expect(others?.kind).toBe("PostDelete");
  });

  it("recognises only a direct child of the actor's own starter-packs container", () => {
    expect(isOwnStarterPackUri(ALICE, PACK)).toBe(true);
    expect(isOwnStarterPackUri(`${ALICE}/`, PACK)).toBe(true);
    expect(isOwnStarterPackUri(ALICE, `${ALICE}/data/starter-packs/`)).toBe(false);
    expect(isOwnStarterPackUri(ALICE, `${ALICE}/data/starter-packs/a/b`)).toBe(false);
    expect(isOwnStarterPackUri(ALICE, `${ALICE}/data/starter-packs/a?x=1`)).toBe(false);
    expect(isOwnStarterPackUri(ALICE, "https://evil.example/alice/data/starter-packs/a")).toBe(false);
    expect(isOwnStarterPackUri(ALICE, `${ALICE}2/data/starter-packs/a`)).toBe(false);
  });
});
