import * as dagCbor from "@ipld/dag-cbor";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RelevanceAtFirehosePrefilter } from "../at-adapter/ingress/AtFirehosePrefilter.js";
import {
  DefaultAtIngressRelevancePolicy, InMemoryAtIngressFollowAllowlist, InMemoryAtIngressInteractionStore, TOPIC_SAMPLE_REASON,
} from "../at-adapter/ingress/AtIngressRelevancePolicy.js";
import { hashtagsInBlocks, RelayTagCounts } from "./RelayTagCounts.js";
import { DEFAULT_TOPIC_TAGS, TopicSample, topicSampleFromEnv } from "./TopicSample.js";

const post = (tag: string, extra: Record<string, unknown> = {}) => ({
  $type: "app.bsky.feed.post", text: `hello #${tag}`, createdAt: "2026-12-23T00:00:00Z",
  facets: [{ index: { byteStart: 6, byteEnd: 12 }, features: [{ $type: "app.bsky.richtext.facet#tag", tag }] }],
  ...extra,
});
const did = (n: number) => `did:plc:${String(n).replace(/[0189]/gu, "a").padStart(4, "b")}${"c".repeat(20 - 4)}${"defg"[n % 4]}${n.toString(26).replace(/[0-9]/gu, (d) => "hijklmnopq"[Number(d)]!).padStart(3, "z")}`;
const commit = (record: unknown) => ({ ops: [{ action: "create", path: "app.bsky.feed.post/3k" }], blocks: dagCbor.encode(record) });

describe("hashtags read from raw blocks", () => {
  it("finds facet and record tags exactly, and nothing in plain text", () => {
    expect(hashtagsInBlocks(dagCbor.encode(post("Eclipse", { tags: ["Moon", "日食"] }))).sort()).toEqual(["eclipse", "moon", "日食"].sort());
    expect(hashtagsInBlocks(dagCbor.encode({ $type: "app.bsky.feed.post", text: "no #facet here, tag tags" }))).toEqual([]);
    expect(hashtagsInBlocks(new Uint8Array([0x63, 0x74, 0x61, 0x67, 0x78]))).toEqual([]);
  });
});

it("the sample is off, resized or retagged by the environment", () => {
  const redis = { eval: async () => "ok" };
  expect(topicSampleFromEnv(redis, { AT_INGRESS_TOPIC_SAMPLE: "false" })).toBeNull();
  expect(topicSampleFromEnv(redis, {})!.openTags("did:plc:x").size).toBe(new Set(DEFAULT_TOPIC_TAGS).size);
  expect([...topicSampleFromEnv(redis, { AT_INGRESS_TOPIC_SAMPLE_TAGS: "#Tides, moss" })!.openTags("did:plc:x")]).toEqual(["tides", "moss"]);
});

const url = process.env["REDIS_URL"];
describe.skipIf(!url)("with Valkey", () => {
  let redis: Redis;
  beforeAll(() => { redis = new Redis(url!); });
  afterAll(() => redis.quit());
  beforeEach(async () => {
    for (const pattern of ["at:ingress:topic-sample:v1:*", "discovery:relay-tags:v1:*"]) {
      const keys = await redis.keys(pattern);
      if (keys.length) await redis.del(...keys);
    }
  });

  it("samples within its caps, once per post, and stops looking when full", async () => {
    let now = Date.UTC(2026, 11, 23, 10);
    const sample = new TopicSample(redis, { tags: ["art", "moss"], perHour: 30, now: () => now });
    expect(await sample.take(did(1), "a", post("Art"))).toBe("ok");
    expect(await sample.take(did(1), "a", post("Art"))).toBe("seen");
    expect(await sample.take(did(2), "a", post("art", { reply: {} }))).toBe("not_sampled");
    expect(await sample.take(did(2), "a", post("art", { labels: { values: [{ val: "porn" }] } }))).toBe("not_sampled");
    expect(await sample.take(did(2), "a", post("other"))).toBe("not_sampled");
    expect(await sample.take(did(1), "b", post("art"))).toBe("ok");
    expect(await sample.take(did(1), "c", post("art"))).toBe("ok");
    // Three an author a day, three a tag each ten minutes, five in all each ten minutes here.
    expect(await sample.take(did(1), "d", post("moss"))).toBe("author");
    expect(sample.openTags(did(1)).size).toBe(0);
    expect(await sample.take(did(3), "a", post("art"))).toBe("tag");
    expect([...sample.openTags(did(3))]).toEqual(["moss"]);
    expect(await sample.take(did(3), "b", post("moss"))).toBe("ok");
    expect(await sample.take(did(4), "b", post("moss"))).toBe("ok");
    expect(await sample.take(did(5), "b", post("moss"))).toBe("total");
    expect(sample.openTags(did(5)).size).toBe(0);
    now += 10 * 60_000;
    expect(sample.openTags(did(5)).size).toBe(2);
    expect(await sample.take(did(5), "b", post("moss"))).toBe("ok");
  });

  it("admits a stranger's topic post for search only while there is room, and drops the rest before the queue", async () => {
    const sample = new TopicSample(redis, { tags: ["art"], perHour: 6 });
    const policy = new DefaultAtIngressRelevancePolicy({
      allowlist: new InMemoryAtIngressFollowAllowlist(), localDirectory: { localDidStatus: async () => null },
      interactions: new InMemoryAtIngressInteractionStore(), topicSample: sample,
    });
    const op = (record: Record<string, unknown>) => ({ action: "create" as const, collection: "app.bsky.feed.post", rkey: "3k", cid: "c", record });
    const seen: string[] = [];
    const filter = new RelevanceAtFirehosePrefilter(policy, undefined, undefined, { observe: (who) => { seen.push(who); } });
    const frame = { eventType: "#commit" as const, did: did(1), body: commit(post("art")) };
    expect(await filter.classify(frame)).toMatchObject({ relevant: true, scope: "interaction", reason: TOPIC_SAMPLE_REASON });
    const decision = await policy.classifyFrame(frame);
    expect(await policy.filterVerifiedOps(did(1), decision, [op(post("art"))])).toHaveLength(1);
    expect(await policy.filterVerifiedOps(did(2), decision, [op(post("art"))])).toHaveLength(0);
    expect(await filter.classify({ ...frame, did: did(2) })).toMatchObject({ relevant: false });
    // Hashtags are counted either way.
    expect(seen).toEqual([did(1), did(2)]);
  });

  it("counts likes the relays send without queueing them", async () => {
    const policy = new DefaultAtIngressRelevancePolicy({
      allowlist: new InMemoryAtIngressFollowAllowlist(), localDirectory: { localDidStatus: async () => null }, interactions: new InMemoryAtIngressInteractionStore(),
    });
    const [tags, likes] = [vi.fn(), vi.fn()];
    const filter = new RelevanceAtFirehosePrefilter(policy, undefined, undefined, { observe: tags }, { observe: likes });
    const like = { ...commit(post("art")), ops: [{ action: "create", path: "app.bsky.feed.like/3k", cid: "c" }] };
    expect(await filter.classify({ eventType: "#commit", did: did(1), body: like })).toMatchObject({ relevant: false });
    await filter.classify({ eventType: "#commit", did: did(2), body: commit(post("art")) });
    // A new post counts too, for the posts it answers or quotes.
    expect(likes.mock.calls.map(([who]) => who)).toEqual([did(1), did(2)]);
    expect(tags.mock.calls.map(([who]) => who)).toEqual([did(2)]);
  });

  it("counts different people per hashtag across relays, with the usual level from earlier days", async () => {
    const hour = 3_600_000;
    let now = Date.UTC(2026, 11, 20, 1);
    const counts = new RelayTagCounts(redis, { now: () => now });
    const use = (tag: string, people: number[]) => { for (const n of people) counts.observe(did(n), dagCbor.encode(post(tag))); };
    const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
    expect(await counts.top(10)).toEqual([]);
    // Two days of a steady tag.
    for (let window = 0; window < 8; window++) {
      use("steady", range(window * 20, 20));
      await counts.flush();
      now += 6 * hour;
    }
    for (let window = 0; window < 2; window++) {
      use("steady", range(window * 20, 20));
      use("steady", range(window * 20, 20)); // the same posts from a second relay
      if (window) use("eclipse", range(0, 60));
      use("quiet", [1, 2, 3, 4]);
      await counts.flush();
      now += window ? 0 : 6 * hour;
    }
    const top = await counts.top(10);
    expect(top.map((entry) => entry.tag)).toEqual(["eclipse", "steady"]);
    expect(top[0]!.people).toBeGreaterThan(55);
    expect(top[0]!.people).toBeLessThan(65);
    expect(top[0]!.usual).toBe(0);
    expect(top[1]!.usual).toBeGreaterThan(50);
  });
});
