vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApRelaySubscriptionService,
  DEFAULT_FEED_RELAY_ACTOR_URLS,
  DEFAULT_PUBLISHING_RELAY_ACTOR_URLS,
  DEFAULT_RELAY_ACTOR_URLS,
  DEFAULT_SERVER_RELAY_HOSTS,
  parseLitePubRelayActorUrls,
  parseRelayActorUrls,
  validateRelayActorUrl,
  isFollowOnlyRelay,
  serverRelayActorUrls,
  LOOPS_RELAY_ACTOR_URL,
  resolveRelayActorUrls,
} from "./ApRelaySubscriptionService.js";

const RELAY = "https://relay.test/actor";
const LOCAL = "https://pods.test/users/relay";

function fakeRedis() {
  const store = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  return {
    store,
    sets,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    sadd: vi.fn(async (key: string, member: string) => {
      const set = sets.get(key) ?? new Set<string>();
      sets.set(key, set);
      const had = set.has(member);
      set.add(member);
      return had ? 0 : 1;
    }),
    smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? [])]),
    srem: vi.fn(async (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0)),
  };
}

function makeService(redis = fakeRedis(), queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") }) {
  const service = new ApRelaySubscriptionService(redis as any, queue as any, {
    relayActorUrls: [RELAY],
    localActorUri: LOCAL,
    domain: "pods.test",
  });
  return { service, redis, queue };
}

function mockRelayActor() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ id: RELAY, type: "Application", inbox: "https://relay.test/inbox" }), {
      status: 200,
      headers: { "content-type": "application/activity+json" },
    })),
  );
}

function firstFollowActivity(queue: { enqueueOutboxIntent: { mock: { calls: unknown[][] } } }): string {
  const intent = queue.enqueueOutboxIntent.mock.calls[0]?.[0] as { activity: string } | undefined;
  if (!intent) throw new Error("no Follow was enqueued");
  return intent.activity;
}

async function followOnce(service: ApRelaySubscriptionService) {
  // runSubscriptionPass is private; start() runs it asynchronously.
  await (service as any).runSubscriptionPass();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("relay list resolution", () => {
  it("uses the default relay set when unset or blank (Compose passes an empty string)", () => {
    expect(resolveRelayActorUrls(undefined)).toHaveLength(DEFAULT_RELAY_ACTOR_URLS.length);
    expect(resolveRelayActorUrls("")).toHaveLength(DEFAULT_RELAY_ACTOR_URLS.length);
    expect(resolveRelayActorUrls("   ")).toHaveLength(DEFAULT_RELAY_ACTOR_URLS.length);
  });

  it("'none' is the explicit off switch", () => {
    expect(resolveRelayActorUrls("none")).toEqual([]);
    expect(parseRelayActorUrls("off")).toEqual([]);
  });

  it("an explicit list replaces the defaults", () => {
    expect(resolveRelayActorUrls(`${RELAY}, http://insecure.test/actor`)).toEqual([RELAY]);
  });
});

describe("relay acceptance tracking", () => {
  it("records Accept of the Follow we sent and exposes the relay inbox as a target", async () => {
    mockRelayActor();
    const { service, queue } = makeService();
    await followOnce(service);
    expect(queue.enqueueOutboxIntent).toHaveBeenCalledTimes(1);
    const follow = JSON.parse(firstFollowActivity(queue));

    expect(await service.getAcceptedRelayTargets()).toEqual([]);
    expect((await service.getRelayStatuses())[0]?.state).toBe("pending");

    const handled = await service.handleRelayResponse(RELAY, { type: "Accept", actor: RELAY, object: follow });
    expect(handled).toBe(true);
    expect(await service.getAcceptedRelayTargets()).toEqual([
      { relayActorUrl: RELAY, inboxUrl: "https://relay.test/inbox", deliveryUrl: "https://relay.test/inbox", targetDomain: "relay.test" },
    ]);
    expect((await service.getRelayStatuses())[0]?.state).toBe("accepted");
  });

  it("accepts an Accept that references our Follow by id only", async () => {
    mockRelayActor();
    const { service, queue } = makeService();
    await followOnce(service);
    const followId = JSON.parse(firstFollowActivity(queue)).id;
    expect(await service.handleRelayResponse(RELAY, { type: "Accept", object: followId })).toBe(true);
  });

  it("ignores answers from anyone but the configured relay actor", async () => {
    mockRelayActor();
    const { service, queue } = makeService();
    await followOnce(service);
    const follow = JSON.parse(firstFollowActivity(queue));
    expect(await service.handleRelayResponse("https://evil.test/actor", { type: "Accept", object: follow })).toBe(false);
    expect(await service.getAcceptedRelayTargets()).toEqual([]);
  });

  it("ignores an Accept of a Follow we never sent", async () => {
    mockRelayActor();
    const { service } = makeService();
    await followOnce(service);
    const forged = { type: "Follow", id: "https://elsewhere.test/follows/1", actor: LOCAL, object: RELAY };
    expect(await service.handleRelayResponse(RELAY, { type: "Accept", object: forged })).toBe(false);
    expect(await service.handleRelayResponse(RELAY, { type: "Accept", object: "https://pods.test/relay-subscriptions/other" })).toBe(false);
  });

  it("a later Reject removes the relay from publish targets", async () => {
    mockRelayActor();
    const { service, queue } = makeService();
    await followOnce(service);
    const follow = JSON.parse(firstFollowActivity(queue));
    await service.handleRelayResponse(RELAY, { type: "Accept", object: follow });
    await new Promise((r) => setTimeout(r, 2));
    await service.handleRelayResponse(RELAY, { type: "Reject", object: follow });
    expect(await service.getAcceptedRelayTargets()).toEqual([]);
    expect((await service.getRelayStatuses())[0]?.state).toBe("rejected");
  });

  it("a refresh Follow keeps an earlier acceptance", async () => {
    mockRelayActor();
    const redis = fakeRedis();
    const { service, queue } = makeService(redis);
    await followOnce(service);
    const follow = JSON.parse(firstFollowActivity(queue));
    await service.handleRelayResponse(RELAY, { type: "Accept", object: follow });
    // Force the follow to look stale and run another pass.
    const key = [...redis.store.keys()][0]!;
    const state = JSON.parse(redis.store.get(key)!);
    redis.store.set(key, JSON.stringify({ ...state, lastFollowAt: 1 }));
    await followOnce(service);
    expect(queue.enqueueOutboxIntent).toHaveBeenCalledTimes(2);
    expect((await service.getRelayStatuses())[0]?.state).toBe("accepted");
  });
});

describe("relay Follow dialect", () => {
  it("follows the Mastodon way (object as:Public) by default", async () => {
    mockRelayActor();
    const { service, queue } = makeService();
    await followOnce(service);
    const follow = JSON.parse(firstFollowActivity(queue));
    expect(follow.object).toBe("https://www.w3.org/ns/activitystreams#Public");
    // Activity-Relay drops a Follow addressed to Public as a post to relay.
    expect(follow.to).toBeUndefined();
    expect(follow.cc).toBeUndefined();
  });

  it("follows the LitePub way (object = relay actor) for litepub: entries", async () => {
    mockRelayActor();
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    const service = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: resolveRelayActorUrls(`litepub:${RELAY}`),
      litePubRelayActorUrls: parseLitePubRelayActorUrls(`litepub:${RELAY}`),
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await followOnce(service);
    const follow = JSON.parse(firstFollowActivity(queue));
    expect(follow.object).toBe(RELAY);
    expect(follow.to).toEqual([RELAY]);
    expect(await service.handleRelayResponse(RELAY, { type: "Accept", object: follow })).toBe(true);
  });
});

describe("validateRelayActorUrl", () => {
  it("refuses private, loopback and mapped addresses, bracketed IPv6 included", () => {
    for (const url of [
      "https://[::1]/actor",
      "https://[fd00::1]/actor",
      "https://[fe80::1]/actor",
      "https://[::ffff:10.0.0.1]/actor",
      "https://[::ffff:7f00:1]/actor",
      "https://0.0.0.0/actor",
      "https://100.64.0.1/actor",
      "https://10.1.2.3/actor",
      "https://app.localhost/actor",
    ]) {
      expect(validateRelayActorUrl(url), url).toBeNull();
    }
  });

  it("accepts a public relay", () => {
    expect(validateRelayActorUrl("https://relay.fedi.buzz/instance/mastodon.social")?.href).toBe(
      "https://relay.fedi.buzz/instance/mastodon.social",
    );
    expect(validateRelayActorUrl("https://[2001:db8::1]/actor")).not.toBeNull();
  });
});

describe("follow-only relays", () => {
  it("recognises relay.fedi.buzz feeds, Loops' relay and no others", () => {
    expect(isFollowOnlyRelay(LOOPS_RELAY_ACTOR_URL)).toBe(true);
    expect(isFollowOnlyRelay("https://relay.fedi.buzz/instance/mastodon.social")).toBe(true);
    expect(isFollowOnlyRelay("https://relay.fedi.buzz/tag/fediverse")).toBe(true);
    expect(isFollowOnlyRelay("https://relay.example/actor")).toBe(false);
  });

  it("gets no copies of our posts even once it has accepted us", async () => {
    const buzz = "https://relay.fedi.buzz/instance/mastodon.social";
    const redis = fakeRedis();
    const service = new ApRelaySubscriptionService(redis as any, { enqueueOutboxIntent: vi.fn() } as any, {
      relayActorUrls: [buzz, RELAY],
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    for (const url of [buzz, RELAY]) {
      await (service as any).saveState(url, {
        lastFollowAt: Date.now(),
        acceptedAt: Date.now(),
        errorCount: 0,
        inboxUrl: url === buzz ? "https://relay.fedi.buzz/instance/mastodon.social/inbox" : "https://relay.test/inbox",
      });
    }

    const targets = await service.getAcceptedRelayTargets();

    expect(targets.map((t) => t.relayActorUrl)).toEqual([RELAY]);
  });
});

describe("relays dropped from the configuration", () => {
  it("sends Undo Follow to a relay we followed that is no longer configured, and forgets it", async () => {
    mockRelayActor();
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    const { service: first } = makeService(redis, queue);
    await followOnce(first);
    const followId = JSON.parse(firstFollowActivity(queue)).id;
    queue.enqueueOutboxIntent.mockClear();

    const later = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: [],
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await (later as any).runSubscriptionPass();

    expect(queue.enqueueOutboxIntent).toHaveBeenCalledTimes(1);
    const intent = queue.enqueueOutboxIntent.mock.calls[0]![0] as { activity: string; targets: { inboxUrl: string }[] };
    const undo = JSON.parse(intent.activity);
    expect(undo).toMatchObject({ type: "Undo", actor: LOCAL, object: { id: followId, type: "Follow" } });
    expect(intent.targets[0]!.inboxUrl).toBe("https://relay.test/inbox");
    expect(await redis.smembers("ap:relay:known")).toEqual([]);

    queue.enqueueOutboxIntent.mockClear();
    await (later as any).runSubscriptionPass();
    expect(queue.enqueueOutboxIntent).not.toHaveBeenCalled();
  });

  it("an emptied list still starts the passes, so old relays are unfollowed", async () => {
    mockRelayActor();
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    const { service: first } = makeService(redis, queue);
    await followOnce(first);
    queue.enqueueOutboxIntent.mockClear();

    const emptied = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: [],
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await emptied.start();
    await vi.waitFor(() => expect(queue.enqueueOutboxIntent).toHaveBeenCalledTimes(1));
    emptied.shutdown();
    const undo = JSON.parse((queue.enqueueOutboxIntent.mock.calls[0]![0] as { activity: string }).activity);
    expect(undo.type).toBe("Undo");
    expect(await redis.smembers("ap:relay:known")).toEqual([]);
  });

  it("undoes a LitePub Follow the LitePub way even after the litepub: prefix is dropped", async () => {
    mockRelayActor();
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    const litePub = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: resolveRelayActorUrls(`litepub:${RELAY}`),
      litePubRelayActorUrls: parseLitePubRelayActorUrls(`litepub:${RELAY}`),
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await followOnce(litePub);
    const follow = JSON.parse(firstFollowActivity(queue));
    queue.enqueueOutboxIntent.mockClear();

    // The relay is removed and nothing marks it LitePub any more.
    const later = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: [],
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await (later as any).runSubscriptionPass();
    const undo = JSON.parse((queue.enqueueOutboxIntent.mock.calls[0]![0] as { activity: string }).activity);
    expect(undo.object).toMatchObject({ id: follow.id, type: "Follow", object: RELAY });
    expect(undo.to).toEqual([RELAY]);
  });

  it("leaves a relay that is still configured alone", async () => {
    mockRelayActor();
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    const { service } = makeService(redis, queue);
    await followOnce(service);
    queue.enqueueOutboxIntent.mockClear();

    await (service as any).runSubscriptionPass();

    expect(queue.enqueueOutboxIntent).not.toHaveBeenCalled();
  });

  it("keeps a subscription out of the public event stream", async () => {
    mockRelayActor();
    const { service, queue } = makeService();
    await followOnce(service);
    const intent = queue.enqueueOutboxIntent.mock.calls[0]![0] as { meta: { visibility: string } };
    expect(intent.meta.visibility).toBe("direct");
  });
});


describe("DEFAULT_RELAY_ACTOR_URLS", () => {
  it("lists 40 distinct lowercase relay.fedi.buzz instance feeds that pass validation", () => {
    expect(DEFAULT_FEED_RELAY_ACTOR_URLS).toHaveLength(39);
    expect(new Set(DEFAULT_FEED_RELAY_ACTOR_URLS).size).toBe(39);
    for (const url of DEFAULT_FEED_RELAY_ACTOR_URLS) {
      expect(url).toBe(url.toLowerCase());
      expect(url.startsWith("https://relay.fedi.buzz/instance/")).toBe(true);
      expect(validateRelayActorUrl(url)?.href).toBe(url);
      expect(isFollowOnlyRelay(url)).toBe(true);
    }
  });

  it("adds relay.toot.io as a relay that passes our posts on", () => {
    expect(DEFAULT_PUBLISHING_RELAY_ACTOR_URLS).toEqual(["https://relay.toot.io/actor"]);
    for (const url of DEFAULT_PUBLISHING_RELAY_ACTOR_URLS) {
      expect(validateRelayActorUrl(url)?.href).toBe(url);
      expect(isFollowOnlyRelay(url)).toBe(false);
    }
    expect(DEFAULT_RELAY_ACTOR_URLS).toEqual([
      ...DEFAULT_FEED_RELAY_ACTOR_URLS,
      ...DEFAULT_PUBLISHING_RELAY_ACTOR_URLS,
    ]);
    expect(new Set(DEFAULT_RELAY_ACTOR_URLS).size).toBe(40);
  });
});

describe("Akkoma and Pleroma servers' own relays", () => {
  const SERVER = "https://akkoma.test/relay";
  const WEEK = 7 * 24 * 60 * 60 * 1_000;

  function makeServerService(isServerBlocked?: (url: string) => boolean) {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify({
      id: url, type: "Application", inbox: `${url}/inbox`,
    }), { status: 200 })));
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    const service = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: [],
      serverRelayActorUrls: [SERVER],
      ...(isServerBlocked ? { isServerBlocked } : {}),
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    return { service, queue };
  }
  const sentActivities = (queue: { enqueueOutboxIntent: { mock: { calls: unknown[][] } } }) =>
    queue.enqueueOutboxIntent.mock.calls.map((call) => JSON.parse((call[0] as { activity: string }).activity));

  afterEach(() => { vi.useRealTimers(); });

  it("names valid, distinct servers by default, and none when relays or these are off", () => {
    const urls = serverRelayActorUrls(undefined);
    expect(urls).toEqual(DEFAULT_SERVER_RELAY_HOSTS.map((host) => `https://${host}/relay`));
    for (const url of urls) expect(validateRelayActorUrl(url)?.href).toBe(url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(serverRelayActorUrls("  ", RELAY)).toEqual(urls);
    expect(serverRelayActorUrls("none")).toEqual([]);
    for (const off of ["none", "Off", " false "]) expect(serverRelayActorUrls(undefined, off)).toEqual([]);
  });

  it("takes an operator's own servers, and leaves one named in AP_RELAY_ACTOR_URLS to that list", () => {
    expect(serverRelayActorUrls("Akkoma.test, other.test,akkoma.test,bad host,x/y,localhost")).toEqual([
      SERVER, "https://other.test/relay",
    ]);
    expect(serverRelayActorUrls("akkoma.test,other.test", `litepub:${SERVER}`)).toEqual(["https://other.test/relay"]);
  });

  it("is followed as an actor, and gets no copies of our posts once it accepts", async () => {
    const { service, queue } = makeServerService();
    await followOnce(service);
    const [follow] = sentActivities(queue);
    expect(follow).toMatchObject({ type: "Follow", actor: LOCAL, object: SERVER, to: [SERVER] });
    expect(await service.handleRelayResponse(SERVER, { type: "Accept", object: follow })).toBe(true);
    expect((await service.getRelayStatuses())[0]?.state).toBe("accepted");
    expect(await service.getAcceptedRelayTargets()).toEqual([]);
  });

  it("is not asked again after a no", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z"), toFake: ["Date"] });
    const { service, queue } = makeServerService();
    await followOnce(service);
    await service.handleRelayResponse(SERVER, { type: "Reject", object: sentActivities(queue)[0] });
    vi.setSystemTime(Date.now() + 5 * WEEK);
    await followOnce(service);
    expect(queue.enqueueOutboxIntent).toHaveBeenCalledTimes(1);
  });

  it("is asked three times at most, a week apart, when it never answers", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z"), toFake: ["Date"] });
    const { service, queue } = makeServerService();
    for (let day = 0; day < 60; day += 1) {
      await followOnce(service);
      vi.setSystemTime(Date.now() + WEEK / 7);
    }
    expect(queue.enqueueOutboxIntent).toHaveBeenCalledTimes(3);
  });

  it("is not followed while our block lists name the server, and is unfollowed when they start to", async () => {
    let blocked = true;
    const { service, queue } = makeServerService((url) => blocked && url === SERVER);
    await followOnce(service);
    expect(queue.enqueueOutboxIntent).not.toHaveBeenCalled();
    blocked = false;
    await followOnce(service);
    blocked = true;
    await followOnce(service);
    expect(sentActivities(queue).map((activity) => activity.type)).toEqual(["Follow", "Undo"]);
  });

  it("remembers a no, and how often it was asked, while a block takes it off the list", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z"), toFake: ["Date"] });
    let blocked = false;
    const refused = makeServerService(() => blocked);
    await followOnce(refused.service);
    await refused.service.handleRelayResponse(SERVER, { type: "Reject", object: sentActivities(refused.queue)[0] });
    const silent = makeServerService(() => blocked);
    for (let week = 0; week < 3; week += 1) {
      await followOnce(silent.service);
      vi.setSystemTime(Date.now() + WEEK);
    }
    for (blocked of [true, false]) {
      await followOnce(refused.service);
      await followOnce(silent.service);
      vi.setSystemTime(Date.now() + WEEK);
    }
    expect(sentActivities(refused.queue).map((activity) => activity.type)).toEqual(["Follow"]);
    expect(sentActivities(silent.queue).map((activity) => activity.type)).toEqual(["Follow", "Follow", "Follow", "Undo"]);
  });
});

describe("tag relays for followed hashtags", () => {
  const TAG_RELAY = "https://relay.fedi.buzz/tag/ai";

  function mockAnyRelayActor() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => new Response(JSON.stringify({
        id: String(input),
        type: "Application",
        inbox: "https://relay.fedi.buzz/inbox",
      }), { status: 200, headers: { "content-type": "application/activity+json" } })),
    );
  }

  it("follows a tag relay while the tag is followed, and unfollows it once nobody follows the tag", async () => {
    mockAnyRelayActor();
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    let tagRelays = [TAG_RELAY];
    const service = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: [],
      dynamicRelayActorUrls: async () => tagRelays,
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await (service as any).runSubscriptionPass();
    expect(JSON.parse(firstFollowActivity(queue))).toMatchObject({ type: "Follow", actor: LOCAL });
    expect(await redis.smembers("ap:relay:known")).toEqual([TAG_RELAY]);
    // A follow-only relay never gets our posts.
    expect(await service.getAcceptedRelayTargets()).toEqual([]);

    queue.enqueueOutboxIntent.mockClear();
    tagRelays = [];
    await (service as any).runSubscriptionPass();
    const undo = JSON.parse((queue.enqueueOutboxIntent.mock.calls[0]![0] as { activity: string }).activity);
    expect(undo).toMatchObject({ type: "Undo", object: { type: "Follow" } });
    expect(await redis.smembers("ap:relay:known")).toEqual([]);
  });

  it("follows Loops' relay as an actor, takes its Accept, and never sends it our posts", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify({
      id: url, type: "Service", inbox: "https://relay.loopsplatform.com/inbox",
    }), { status: 200 })));
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    const service = new ApRelaySubscriptionService(fakeRedis() as any, queue as any, {
      relayActorUrls: [],
      dynamicRelayActorUrls: async () => [LOOPS_RELAY_ACTOR_URL],
      litePubRelayActorUrls: [LOOPS_RELAY_ACTOR_URL],
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await (service as any).runSubscriptionPass();
    const follow = JSON.parse(firstFollowActivity(queue));
    expect(follow).toMatchObject({ type: "Follow", actor: LOCAL, object: LOOPS_RELAY_ACTOR_URL });
    expect(await service.handleRelayResponse(LOOPS_RELAY_ACTOR_URL, { type: "Accept", object: follow })).toBe(true);
    expect((await service.getRelayStatuses())[0]?.state).toBe("accepted");
    expect(await service.getAcceptedRelayTargets()).toEqual([]);
  });

  describe("accounts to follow", () => {
    const ANN = { uri: "https://loops.test/ap/users/1", inbox: "https://loops.test/ap/users/1/inbox" };
    const BOB = { uri: "https://loops.test/ap/users/2", inbox: "https://loops.test/ap/users/2/inbox" };
    const WEEK = 7 * 24 * 60 * 60 * 1000;

    function following(accounts: () => Promise<{ uri: string; inbox: string }[]>, redis = fakeRedis()) {
      const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
      const service = new ApRelaySubscriptionService(redis as any, queue as any, {
        relayActorUrls: [], followedAccounts: accounts, localActorUri: LOCAL, domain: "pods.test",
      });
      const sent = () => queue.enqueueOutboxIntent.mock.calls.map(([intent]) => JSON.parse(intent.activity));
      return { service, redis, sent, pass: () => (service as any).runSubscriptionPass() as Promise<void> };
    }

    afterEach(() => { vi.useRealTimers(); });

    it("follows each once, and sends them none of our posts", async () => {
      vi.useFakeTimers();
      const { service, sent, pass } = following(async () => [ANN]);
      await pass();
      expect(sent()).toEqual([expect.objectContaining({ type: "Follow", actor: LOCAL, object: ANN.uri, to: [ANN.uri] })]);
      expect(await service.handleRelayResponse(ANN.uri, { type: "Accept", object: sent()[0] })).toBe(true);
      expect(await service.getAcceptedRelayTargets()).toEqual([]);
      vi.advanceTimersByTime(5 * WEEK);
      await pass();
      expect(sent()).toHaveLength(1);
    });

    it("never asks again after a no, and three times at most without an answer", async () => {
      vi.useFakeTimers();
      const { service, sent, pass } = following(async () => [ANN, BOB]);
      await pass();
      await service.handleRelayResponse(ANN.uri, { type: "Reject", object: sent()[0] });
      for (let week = 0; week < 6; week += 1) {
        vi.advanceTimersByTime(WEEK);
        await pass();
      }
      expect(sent().map(({ object }) => object)).toEqual([ANN.uri, BOB.uri, BOB.uri, BOB.uri]);
    });

    it("remembers a no, and how often it asked, when the list is emptied and filled again", async () => {
      vi.useFakeTimers();
      const redis = fakeRedis();
      const on = following(async () => [ANN, BOB], redis);
      await on.pass();
      await on.service.handleRelayResponse(ANN.uri, { type: "Reject", object: on.sent()[0] });
      const off = following(async () => [], redis);
      await off.pass();
      expect(off.sent()).toEqual([expect.objectContaining({ type: "Undo", object: expect.objectContaining({ object: BOB.uri }) })]);
      const again = following(async () => [ANN, BOB], redis);
      for (let week = 0; week < 6; week += 1) {
        await again.pass();
        vi.advanceTimersByTime(WEEK);
      }
      expect(again.sent().map(({ object }) => object)).toEqual([BOB.uri, BOB.uri]);
    });

    it("unfollows one that left the list, but none because the list can't be read", async () => {
      const redis = fakeRedis();
      const first = following(async () => [ANN, BOB], redis);
      await first.pass();
      const unread = following(async () => { throw new Error("Valkey is down"); }, redis);
      await unread.pass();
      expect(unread.sent()).toEqual([]);
      const without = following(async () => [ANN], redis);
      await without.pass();
      expect(without.sent()).toEqual([expect.objectContaining({ type: "Undo", object: expect.objectContaining({ type: "Follow", object: BOB.uri }) })]);
    });
  });

  it("keeps the last tag relays when they can't be read, rather than unfollowing them all", async () => {
    mockAnyRelayActor();
    const redis = fakeRedis();
    const queue = { enqueueOutboxIntent: vi.fn().mockResolvedValue("1-0") };
    let fail = false;
    const service = new ApRelaySubscriptionService(redis as any, queue as any, {
      relayActorUrls: [],
      dynamicRelayActorUrls: async () => { if (fail) throw new Error("valkey down"); return [TAG_RELAY]; },
      localActorUri: LOCAL,
      domain: "pods.test",
    });
    await (service as any).runSubscriptionPass();
    queue.enqueueOutboxIntent.mockClear();
    fail = true;
    await (service as any).runSubscriptionPass();
    const sent = queue.enqueueOutboxIntent.mock.calls.map((call) => JSON.parse((call[0] as { activity: string }).activity).type);
    expect(sent).not.toContain("Undo");
    expect(await redis.smembers("ap:relay:known")).toEqual([TAG_RELAY]);
  });
});
