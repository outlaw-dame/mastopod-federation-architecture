import { describe, expect, it } from "vitest";
import { InMemoryAtAliasStore } from "../../at-adapter/repo/AtAliasStore.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { CanonicalToActivityPubProjector } from "../projectors/CanonicalToActivityPubProjector.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import { createProtocolBridgeContexts } from "../runtime/createProtocolBridgeContexts.js";
import { languageOfApObject, languageTag } from "../text/PostLanguage.js";

const binding = {
  canonicalAccountId: "acct:alice", atprotoDid: "did:plc:alice", atprotoHandle: "alice.example.com",
  activityPubActorUri: "https://example.com/users/alice", webId: "https://example.com/alice/profile/card#me", status: "active",
};
const found = (key: keyof typeof binding) => async (value: string) => (value === binding[key] ? binding : null);
const contexts = () => createProtocolBridgeContexts({
  getByCanonicalAccountId: found("canonicalAccountId"), getByAtprotoDid: found("atprotoDid"),
  getByActivityPubActorUri: found("activityPubActorUri"), getByWebId: found("webId"), getByAtprotoHandle: found("atprotoHandle"),
} as any, new InMemoryAtAliasStore());

const note = (extra: Record<string, unknown>) => ({
  "@context": "https://www.w3.org/ns/activitystreams",
  id: "https://example.com/users/alice/statuses/1/activity",
  type: "Create",
  actor: binding.activityPubActorUri,
  published: "2026-12-27T10:00:00.000Z",
  object: {
    id: "https://example.com/users/alice/statuses/1", type: "Note", attributedTo: binding.activityPubActorUri,
    published: "2026-12-27T10:00:00.000Z", to: ["https://www.w3.org/ns/activitystreams#Public"], cc: [], ...extra,
  },
});

describe("a post's language", () => {
  it("is read as a language tag, in its usual spelling", () => {
    expect(["en", "pt-br", "zh_hant", "EN"].map(languageTag)).toEqual(["en", "pt-BR", "zh-Hant", "en"]);
    expect(["", "und", "not a language", "__proto__", "e".repeat(40), 5, null].map(languageTag)).toEqual(Array(7).fill(null));
  });

  it("is the contentMap entry the content is in", () => {
    expect(languageOfApObject({ content: "Hola", contentMap: { es: "Hola" } })).toBe("es");
    expect(languageOfApObject({ content: "Hola", contentMap: { en: "Hello", es: "Hola" } })).toBe("es");
    expect(languageOfApObject({ content: "Salut", contentMap: { en: "Hello", es: "Hola" } })).toBeNull();
    expect(languageOfApObject({ content: "Hola", contentMap: ["es"] })).toBeNull();
    expect(languageOfApObject({ content: "Hola" })).toBeNull();
  });

  it("goes from the fediverse to Bluesky", async () => {
    const { translationContext, projectionContext } = contexts();
    const translate = (extra: Record<string, unknown>) =>
      new ActivityPubToCanonicalTranslator().translate(note(extra), translationContext);
    const intent = await translate({ content: "<p>Hola a todos</p>", contentMap: { es: "<p>Hola a todos</p>" } });
    const projected = await new CanonicalToAtprotoProjector().project(intent!, projectionContext);
    expect(projected).toMatchObject({ kind: "success", commands: [{ record: { text: "Hola a todos", langs: ["es"] } }] });

    const unknown = await new CanonicalToAtprotoProjector().project((await translate({ content: "<p>Hola</p>" }))!, projectionContext);
    expect(unknown.kind === "success" && (unknown.commands[0] as any).record).not.toHaveProperty("langs");
  });

  it.each(["create", "update"] as const)("goes from Bluesky to the fediverse (%s)", async (operation) => {
    const { translationContext, projectionContext } = contexts();
    const intent = await new AtprotoToCanonicalTranslator().translate({
      repoDid: binding.atprotoDid, uri: "at://did:plc:alice/app.bsky.feed.post/3k", rkey: "3k", canonicalRefId: "post-1", operation,
      record: { $type: "app.bsky.feed.post", text: "Olá", langs: ["pt-BR"], createdAt: "2026-12-27T10:00:00.000Z" },
    }, translationContext);
    const projected = await new CanonicalToActivityPubProjector().project(intent!, projectionContext);
    const object = projected.kind === "success" ? projected.commands[0]?.activity["object"] as Record<string, unknown> : {};
    expect(object["contentMap"]).toEqual({ "pt-BR": object["content"] });
  });
});
