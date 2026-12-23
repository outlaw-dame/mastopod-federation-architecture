/**
 * The owner's keyword filters shared with Bluesky apps (POST /api/internal/atproto/preferences/muted-words): only
 * while the owner has sharing on in the Pod's Settings. The Pod sends the whole list; [] takes it away.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  AtActorPreferencesService,
  InMemoryAtActorPreferencesStore,
  validateMutedWords,
} from "../AtActorPreferencesService.js";
import { registerAtBlockInternalRoutes } from "../AtBlockInternalRoutes.js";

const ALICE = "did:plc:alice";
const ALICE_ID = "https://pod.example/alice";
const TOKEN = "internal-secret";
const MUTED = "app.bsky.actor.defs#mutedWordsPref";
const LABELERS = "app.bsky.actor.defs#labelersPref";

const binding = { canonicalAccountId: ALICE_ID, atprotoDid: ALICE, atprotoSource: "local", atprotoManaged: true, status: "active" };
const identityRepo = {
  getByAtprotoDid: vi.fn(async (did: string) => (did === ALICE ? binding : null)) as any,
  getByCanonicalAccountId: vi.fn(async (id: string) => (id === ALICE_ID ? binding : null)) as any,
};

function setup() {
  const notifier = { notify: vi.fn(async (_event: any) => undefined) };
  const store = new InMemoryAtActorPreferencesStore();
  const service = new AtActorPreferencesService({ store, identityRepo, notifier, now: () => new Date("2026-12-23T12:00:00.000Z") });
  return { service, store, notifier };
}

describe("validateMutedWords", () => {
  it.each([
    ["no items", {}],
    ["items that is not a list", { items: "spoiler" }],
    ["a word with no value", { items: [{ value: "  " }] }],
    ["an unknown target", { items: [{ value: "x", targets: ["url"] }] }],
    ["no targets", { items: [{ value: "x", targets: [] }] }],
    ["a bad actorTarget", { items: [{ value: "x", actorTarget: "strangers" }] }],
    ["a bad expiresAt", { items: [{ value: "x", expiresAt: "tomorrow" }] }],
    ["an unsafe id", { items: [{ value: "x", id: "a b" }] }],
    ["too many words", { items: Array.from({ length: 1001 }, (_, i) => ({ value: `w${i}` })) }],
  ])("refuses %s", (_name, input) => {
    expect(() => validateMutedWords(input)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("keeps the lexicon's fields, trims the value and fills in both targets", () => {
    expect(
      validateMutedWords({
        items: [
          { value: " spoiler ", extra: "dropped" },
          { id: "f1", value: "#nsfw", targets: ["tag", "tag"], actorTarget: "exclude-following", expiresAt: "2027-01-01T00:00:00Z" },
        ],
      }),
    ).toEqual([
      { value: "spoiler", targets: ["content", "tag"] },
      { id: "f1", value: "#nsfw", targets: ["tag"], actorTarget: "exclude-following", expiresAt: "2027-01-01T00:00:00Z" },
    ]);
  });
});

describe("setMutedWords", () => {
  it("replaces the muted words, keeps every other preference and says nothing back", async () => {
    const { service, store, notifier } = setup();
    await store.put(ALICE, [
      { $type: LABELERS, labelers: [{ did: "did:plc:labeler" }] },
      { $type: MUTED, items: [{ value: "old", targets: ["content"] }] },
    ]);
    await expect(service.setMutedWords(ALICE_ID, { items: [{ value: "spoiler" }] })).resolves.toEqual({
      did: ALICE,
      mutedWords: 1,
      changed: true,
    });
    expect(await store.get(ALICE)).toEqual([
      { $type: LABELERS, labelers: [{ did: "did:plc:labeler" }] },
      { $type: MUTED, items: [{ value: "spoiler", targets: ["content", "tag"] }] },
    ]);
    expect(notifier.notify).not.toHaveBeenCalled();
    await expect(service.setMutedWords(ALICE_ID, { items: [{ value: "spoiler" }] })).resolves.toMatchObject({ changed: false });
  });

  it("takes the muted words away when sharing is turned off", async () => {
    const { service, store } = setup();
    await store.put(ALICE, [{ $type: MUTED, items: [{ value: "spoiler", targets: ["content"] }] }]);
    await expect(service.setMutedWords(ALICE_ID, { items: [] })).resolves.toEqual({ did: ALICE, mutedWords: 0, changed: true });
    expect((await store.get(ALICE)) ?? []).toEqual([]);
  });

  it("is reached only with the internal token, for an account hosted here", async () => {
    const { service } = setup();
    const server = Fastify();
    registerAtBlockInternalRoutes(server, {
      bearerToken: TOKEN,
      writeService: {} as any,
      relations: {} as any,
      identityRepo,
      preferences: service,
    });
    const url = "/api/internal/atproto/preferences/muted-words";
    const payload = { canonicalAccountId: ALICE_ID, items: [{ value: "spoiler" }] };
    expect((await server.inject({ method: "POST", url, payload })).statusCode).toBe(401);
    const ok = await server.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ did: ALICE, mutedWords: 1, changed: true });
    const stranger = await server.inject({
      method: "POST",
      url,
      payload: { ...payload, canonicalAccountId: "https://elsewhere.example/bob" },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(stranger.statusCode).toBeGreaterThanOrEqual(400);
    await server.close();
  });
});
