/**
 * The Pod's label preferences (POST /api/internal/atproto/preferences/moderation) and the adult content guard on
 * app.bsky.actor.putPreferences: adult content is turned on only from the Pod's own website.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  AtActorPreferencesService,
  InMemoryAtActorPreferencesStore,
  validateModerationPreferences,
} from "../AtActorPreferencesService.js";
import { registerAtBlockInternalRoutes } from "../AtBlockInternalRoutes.js";

const ALICE = "did:plc:alice";
const ALICE_ID = "https://pod.example/alice";
const TOKEN = "internal-secret";
const LABELER = "did:plc:labeler";
const LABEL = "app.bsky.actor.defs#contentLabelPref";
const ADULT = "app.bsky.actor.defs#adultContentPref";

const binding = { canonicalAccountId: ALICE_ID, atprotoDid: ALICE, atprotoSource: "local", atprotoManaged: true, status: "active" };
const identityRepo = {
  getByAtprotoDid: vi.fn(async (did: string) => (did === ALICE ? binding : null)) as any,
  getByCanonicalAccountId: vi.fn(async (id: string) => (id === ALICE_ID ? binding : null)) as any,
};
const caller = { canonicalAccountId: ALICE_ID, did: ALICE, scope: "full" as const };

function setup() {
  const notifier = { notify: vi.fn(async (_event: any) => undefined) };
  const store = new InMemoryAtActorPreferencesStore();
  const service = new AtActorPreferencesService({ store, identityRepo, notifier, now: () => new Date("2026-12-22T12:00:00.000Z") });
  return { service, store, notifier };
}

const adultOf = async (store: InMemoryAtActorPreferencesStore) =>
  ((await store.get(ALICE)) ?? []).filter((pref) => pref["$type"] === ADULT);

describe("validateModerationPreferences", () => {
  const ok = { contentLabelPrefs: [], adultContentEnabled: false };
  it.each([
    ["not an array", { ...ok, contentLabelPrefs: "porn" }],
    ["too many items", { ...ok, contentLabelPrefs: Array.from({ length: 161 }, (_, i) => ({ label: `l${i}`, visibility: "warn" })) }],
    ["a bad label", { ...ok, contentLabelPrefs: [{ label: "Porn", visibility: "hide" }] }],
    ["a bad visibility", { ...ok, contentLabelPrefs: [{ label: "porn", visibility: "blur" }] }],
    ["a bad labeler DID", { ...ok, contentLabelPrefs: [{ label: "spam", visibility: "hide", labelerDid: "labeler" }] }],
    ["another $type", { ...ok, contentLabelPrefs: [{ $type: ADULT, label: "porn", visibility: "hide" }] }],
    ["no adultContentEnabled", { contentLabelPrefs: [] }],
    ["a string adultContentEnabled", { ...ok, adultContentEnabled: "true" }],
  ])("refuses %s", (_name, input) => {
    expect(() => validateModerationPreferences(input)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("maps legacy show to ignore and keeps the last item for a label", () => {
    expect(
      validateModerationPreferences({
        adultContentEnabled: false,
        contentLabelPrefs: [
          { $type: LABEL, label: "nudity", visibility: "warn" },
          { label: "!warn", visibility: "show", labelerDid: LABELER },
          { $type: LABEL, label: "nudity", visibility: "show" },
        ],
      }).contentLabelPrefs,
    ).toEqual([
      { $type: LABEL, label: "!warn", visibility: "ignore", labelerDid: LABELER },
      { $type: LABEL, label: "nudity", visibility: "ignore" },
    ]);
  });
});

describe("POST /api/internal/atproto/preferences/moderation", () => {
  it("replaces label prefs and the adult pref, keeps every other item, and announces nothing", async () => {
    const { service, store, notifier } = setup();
    await store.put(ALICE, [
      { $type: "app.bsky.actor.defs#labelersPref", labelers: [{ did: LABELER }] },
      { $type: LABEL, label: "porn", visibility: "ignore" },
      { $type: ADULT, enabled: true },
      { $type: "app.bsky.actor.defs#mutedWordsPref", items: [{ value: "spoiler", targets: ["content"] }] },
    ]);
    const server = Fastify();
    registerAtBlockInternalRoutes(server, {
      bearerToken: TOKEN,
      writeService: {} as any,
      relations: {} as any,
      identityRepo,
      preferences: service,
    });
    const payload = {
      canonicalAccountId: ALICE_ID,
      contentLabelPrefs: [
        { $type: LABEL, label: "porn", visibility: "hide" },
        { $type: LABEL, label: "nsfw", visibility: "hide" },
        { $type: LABEL, label: "spam", visibility: "warn", labelerDid: LABELER },
      ],
      adultContentEnabled: false,
    };
    const url = "/api/internal/atproto/preferences/moderation";
    expect((await server.inject({ method: "POST", url, payload })).statusCode).toBe(401);
    const res = await server.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ did: ALICE, contentLabelPrefs: 3, adultContentEnabled: false, changed: true });
    expect(await store.get(ALICE)).toEqual([
      { $type: "app.bsky.actor.defs#labelersPref", labelers: [{ did: LABELER }] },
      { $type: "app.bsky.actor.defs#mutedWordsPref", items: [{ value: "spoiler", targets: ["content"] }] },
      ...payload.contentLabelPrefs,
      { $type: ADULT, enabled: false },
    ]);
    expect(await store.getPodModeration(ALICE)).toEqual({ adultContentEnabled: false, updatedAt: "2026-12-22T12:00:00.000Z" });
    const again = await server.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(again.json()).toMatchObject({ changed: false });

    const bad = await server.inject({
      method: "POST",
      url,
      payload: { ...payload, contentLabelPrefs: [{ label: "porn", visibility: "nope" }] },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(bad.statusCode).toBe(400);
    const unknown = await server.inject({
      method: "POST",
      url,
      payload: { ...payload, canonicalAccountId: "https://pod.example/nobody" },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(unknown.statusCode).toBe(404);
    expect(notifier.notify).not.toHaveBeenCalled();
  });
});

describe("adult content guard on putPreferences", () => {
  it("keeps adult content off when an app turns it on while the Pod has it off (or never set it)", async () => {
    const { service, store, notifier } = setup();
    await service.putPreferences(caller, [{ $type: ADULT, enabled: true }]);
    expect(await adultOf(store)).toEqual([{ $type: ADULT, enabled: false }]);

    await service.setModerationPreferences(ALICE_ID, { contentLabelPrefs: [], adultContentEnabled: false });
    await service.putPreferences(caller, [{ $type: ADULT, enabled: true }, { $type: LABEL, label: "porn", visibility: "ignore" }]);
    expect(await store.get(ALICE)).toEqual([
      { $type: ADULT, enabled: false },
      { $type: LABEL, label: "porn", visibility: "ignore" },
    ]);
    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });

  it("lets an app keep it on when the Pod turned it on, and turn it off (announced, and it stays off)", async () => {
    const { service, store, notifier } = setup();
    await service.setModerationPreferences(ALICE_ID, { contentLabelPrefs: [], adultContentEnabled: true });
    await service.putPreferences(caller, [{ $type: ADULT, enabled: true }]);
    expect(await adultOf(store)).toEqual([{ $type: ADULT, enabled: true }]);

    await service.putPreferences(caller, [{ $type: ADULT, enabled: false }]);
    expect(await adultOf(store)).toEqual([{ $type: ADULT, enabled: false }]);
    expect(notifier.notify).toHaveBeenLastCalledWith(expect.objectContaining({ event: "preferences.updated", did: ALICE }));
    // Off from an app holds until the Pod pushes again.
    await service.putPreferences(caller, [{ $type: ADULT, enabled: true }]);
    expect(await adultOf(store)).toEqual([{ $type: ADULT, enabled: false }]);
  });
});
