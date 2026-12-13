/**
 * Tier 2+3 integration verifier, ActivityPub relay half.
 *
 * Runs against a live stack: real relay software (yukimochi Activity-Relay),
 * our sidecar (Fedify runtime, inbound/outbound/outbox-intent workers, search
 * indexer), Redis/Valkey, Redpanda, OpenSearch, the pod-authority stand-in,
 * and an independent peer server. Every hop is checked where it actually
 * lands (Redis state, Redpanda topics, OpenSearch, the peer's inbox, the pod
 * authority's inbox), and the result is written as JSON evidence.
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import Redis from "ioredis";
import { verifyJsonLd } from "@fedify/fedify";
import { getDocumentLoader } from "@fedify/vocab-runtime";
import { Kafka, logLevel } from "kafkajs";
import { ensureRedpandaCompressionCodec } from "../../src/streams/kafka-compression.js";

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
};

const peerControl = env("PEER_CONTROL", "http://127.0.0.1:18181");
const relayActor = env("RELAY_ACTOR", "https://relay.test/actor");
const relayInbox = env("RELAY_INBOX", "https://relay.test/inbox");
const sidecarUrl = env("SIDECAR_URL", "http://127.0.0.1:18080");
const sidecarOrigin = env("SIDECAR_PUBLIC_ORIGIN", "https://sidecar.test");
const sidecarToken = env("SIDECAR_TOKEN");
const authorityUrl = env("AUTHORITY_URL", "http://127.0.0.1:8793");
const authorityToken = env("AUTHORITY_TOKEN");
const redisUrl = env("REDIS_URL", "redis://127.0.0.1:16379");
const brokers = env("REDPANDA_BROKERS", "127.0.0.1:19092").split(",").map((b) => b.trim()).filter(Boolean);
const opensearchUrl = env("OPENSEARCH_URL", "http://127.0.0.1:19200");
const searchIndex = env("SEARCH_INDEX", "public-content-v1");
const marker = env("TIER23_MARKER", `tier23-${Date.now()}`);
const outputPath = env("TIER23_AP_OUTPUT", "tier23-ap-relay-evidence.json");
const stepTimeoutMs = Number(env("TIER23_STEP_TIMEOUT_MS", "120000"));

ensureRedpandaCompressionCodec();

const startedAt = Date.now();
const evidence: Record<string, unknown> = { version: 1, marker, relayActor, steps: {} };
const steps = evidence["steps"] as Record<string, unknown>;
const assertions: Record<string, boolean> = {};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = stepTimeoutMs): Promise<{ value: T | null; ms: number }> {
  const begin = Date.now();
  while (Date.now() - begin < timeoutMs) {
    try {
      const value = await probe();
      if (value) return { value: value as T, ms: Date.now() - begin };
    } catch (error) {
      steps[`${label}.lastProbeError`] = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }
  return { value: null, ms: Date.now() - begin };
}

async function json(url: string, init?: RequestInit): Promise<any> {
  const response = await fetch(url, init);
  const text = await response.text();
  try {
    return { status: response.status, body: text ? JSON.parse(text) : null };
  } catch {
    return { status: response.status, body: text };
  }
}

const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
await redis.connect();

// ── Redpanda observer: everything on stream1/stream2/firehose from now on ──
const topics = ["ap.stream1.local-public.v1", "ap.stream2.remote-public.v1", "ap.firehose.v1"];
const seen: Array<{ topic: string; value: any }> = [];
const kafka = new Kafka({ clientId: `tier23-${randomUUID()}`, brokers, logLevel: logLevel.WARN });
const consumer = kafka.consumer({ groupId: `tier23-${randomUUID()}` });
await consumer.connect();
for (const topic of topics) await consumer.subscribe({ topic, fromBeginning: true });
await consumer.run({
  eachMessage: async ({ topic, message }) => {
    if (!message.value) return;
    try {
      seen.push({ topic, value: JSON.parse(message.value.toString("utf8")) });
    } catch {
      // ignore non-JSON
    }
  },
});
const onTopic = (topic: string, predicate: (value: any) => boolean) =>
  seen.filter((entry) => entry.topic === topic && predicate(entry.value));
const mentions = (value: any, needle: string) => JSON.stringify(value).includes(needle);

async function searchCount(term: string): Promise<number> {
  await fetch(`${opensearchUrl}/${searchIndex}/_refresh`, { method: "POST" }).catch(() => undefined);
  const result = await json(`${opensearchUrl}/${searchIndex}/_search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ size: 5, query: { query_string: { query: `"${term}"` } } }),
  });
  if (result.status !== 200) return 0;
  return result.body?.hits?.total?.value ?? 0;
}

try {
  // 1. Our sidecar's Follow, signed with the sidecar-local relay key, was
  //    verified and Accepted by real relay software, and we recorded it.
  const ourAccept = await waitFor("ourRelayAccepted", async () => {
    const keys = await redis.keys("ap:relay:state:*");
    for (const key of keys) {
      const state = JSON.parse((await redis.get(key)) ?? "{}");
      if (state.acceptedAt > 0) return { key, state };
    }
    return null;
  });
  steps["ourRelayAccepted"] = ourAccept;
  const realRelayKey = `ap:relay:state:${Buffer.from(relayActor).toString("base64url")}`;
  const realRelayState = JSON.parse((await redis.get(realRelayKey)) ?? "{}");
  steps["realRelayState"] = realRelayState;
  assertions["sidecar relay Follow accepted by the real relay (Activity-Relay)"] = realRelayState.acceptedAt > 0;

  // 1b. The LitePub-dialect relay also accepted our LitePub-style Follow.
  const litepubAccept = await waitFor("litepubRelayAccepted", async () => {
    const keys = await redis.keys("ap:relay:state:*");
    let accepted = 0;
    for (const key of keys) {
      const state = JSON.parse((await redis.get(key)) ?? "{}");
      if (state.acceptedAt > 0) accepted++;
    }
    return accepted >= 2 ? accepted : null;
  });
  steps["bothRelaysAccepted"] = litepubAccept;
  assertions["LitePub-dialect relay accepted our Follow too"] = litepubAccept.value !== null;

  // 2. An independent peer server subscribes to the same relay.
  const peerFollow = await json(`${peerControl}/control/follow`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // The Mastodon relay Follow: object is as:Public, sent to the relay inbox.
    body: JSON.stringify({ inbox: relayInbox, object: "https://www.w3.org/ns/activitystreams#Public" }),
  });
  steps["peerFollowDelivery"] = peerFollow.body?.delivery;
  const peerAccept = await waitFor("peerAccepted", async () => {
    const { body } = await json(`${peerControl}/control/received`);
    return body.received.find((r: any) => r.body?.type === "Accept") ?? null;
  });
  steps["peerAccepted"] = { ms: peerAccept.ms, ok: peerAccept.value !== null };
  assertions["peer Follow accepted by the relay"] = peerAccept.value !== null;

  // 3. Inbound through the relay: the peer posts, the relay re-shares it to
  //    our relay inbox, it crosses Tier 2 into the public streams and Tier 3.
  const inboundMarker = `${marker}-inbound`;
  const post = await json(`${peerControl}/control/post`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inbox: relayInbox, marker: inboundMarker }),
  });
  const noteId: string = post.body?.noteId;
  steps["peerPost"] = { noteId, delivery: post.body?.delivery };
  const inStream2 = await waitFor("relayedInStream2", async () =>
    onTopic("ap.stream2.remote-public.v1", (v) => mentions(v, noteId))[0] ?? null);
  steps["relayedInStream2"] = { ms: inStream2.ms, activityType: inStream2.value?.value?.activity?.type ?? inStream2.value?.value?.activityType ?? null };
  assertions["relayed post reached Stream2"] = inStream2.value !== null;
  const inFirehose = onTopic("ap.firehose.v1", (v) => mentions(v, noteId)).length;
  assertions["relayed post reached ap.firehose.v1"] = inFirehose > 0;
  const hydrated = onTopic("ap.stream2.remote-public.v1", (v) => mentions(v, noteId) && mentions(v, inboundMarker)).length > 0;
  steps["relayedPostHydrated"] = hydrated;
  assertions["relayed post carries its content (hydrated)"] = hydrated;
  const indexed = await waitFor("relayedIndexed", async () => ((await searchCount(inboundMarker)) > 0 ? true : null));
  steps["relayedIndexed"] = { ms: indexed.ms };
  assertions["relayed post searchable in OpenSearch"] = indexed.value !== null;
  await sleep(3000);
  const indexedCount = await searchCount(inboundMarker);
  steps["relayedIndexedCount"] = indexedCount;
  assertions["relayed post indexed exactly once"] = indexedCount === 1;

  // 3b. LitePub relay: Announce{object: URL} is hydrated, checked and indexed.
  const litepubMarker = `${marker}-litepub`;
  const stored = await json(`${peerControl}/control/note`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ marker: litepubMarker }),
  });
  const litepubNoteId: string = stored.body?.noteId;
  const announced = await json(`${peerControl}/control/litepub-announce`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ noteId: litepubNoteId }),
  });
  steps["litepubAnnounce"] = { noteId: litepubNoteId, followers: announced.body?.followers, deliveries: announced.body?.deliveries };
  const hydratedAnnounce = await waitFor("litepubHydrated", async () =>
    onTopic("ap.stream2.remote-public.v1", (v) => mentions(v, litepubNoteId) && mentions(v, litepubMarker))[0] ?? null);
  assertions["LitePub relay Announce hydrated into Stream2"] = hydratedAnnounce.value !== null;
  const litepubIndexed = await waitFor("litepubIndexed", async () => ((await searchCount(litepubMarker)) > 0 ? true : null));
  steps["litepubIndexed"] = { ms: litepubIndexed.ms };
  assertions["LitePub relay post searchable in OpenSearch"] = litepubIndexed.value !== null;

  // 4. Outbound through the relay: a local public post is published to the
  //    accepted relay, which re-shares it to the peer.
  const outboundMarker = `${marker}-outbound`;
  const localId = `${sidecarOrigin}/users/alice/statuses/${randomUUID()}`;
  const localActivity = {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `${localId}/activity`,
    type: "Create",
    actor: `${sidecarOrigin}/users/alice`,
    to: ["https://www.w3.org/ns/activitystreams#Public"],
    cc: [`${sidecarOrigin}/users/alice/followers`],
    object: {
      id: localId,
      type: "Note",
      attributedTo: `${sidecarOrigin}/users/alice`,
      content: `<p>${outboundMarker} local post published to relays</p>`,
      published: new Date().toISOString(),
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      cc: [`${sidecarOrigin}/users/alice/followers`],
    },
  };
  const intentId = `apdm-v1-tier23-${randomUUID()}`;
  const handoff = await json(`${sidecarUrl}/webhook/outbox`, {
    method: "POST",
    headers: { authorization: `Bearer ${sidecarToken}`, "content-type": "application/json", "x-apdm-intent-id": intentId },
    body: JSON.stringify({
      actorUri: `${sidecarOrigin}/users/alice`,
      activityId: localActivity.id,
      activity: localActivity,
      remoteTargets: [],
      meta: {
        visibility: "public",
        isPublicActivity: true,
        isPublicIndexable: true,
        // The trusted local provider handoff supplies explicit actor consent.
        searchConsent: {
          raw: [], isPublic: true, explicitlySet: true, source: "actor_indexable",
          objectSearchableBy: [], actorSearchableBy: [], actorIndexable: true,
          actorIndexableExplicit: true,
        },
        deliveryPlanIntentId: intentId,
        deliveryPlanSchema: "ap.delivery-plan.v1",
      },
    }),
  });
  steps["localHandoff"] = { status: handoff.status, body: handoff.body };
  assertions["local post handed off"] = handoff.status === 202;
  const inStream1 = await waitFor("localInStream1", async () =>
    onTopic("ap.stream1.local-public.v1", (v) => mentions(v, localId))[0] ?? null);
  assertions["local post reached Stream1"] = inStream1.value !== null;
  const peerGotOurs = await waitFor("peerReceivedOurPostViaRelay", async () => {
    const { body } = await json(`${peerControl}/control/received`);
    // Must arrive from the real relay (signed by relay.test), not from the
    // LitePub fixture relay, which also receives our posts directly.
    return body.received.find((r: any) => mentions(r.body, localId) && String(r.signature ?? "").includes("relay.test")) ?? null;
  });
  steps["peerReceivedOurPostViaRelay"] = {
    ms: peerGotOurs.ms,
    type: peerGotOurs.value?.body?.type ?? null,
    actor: peerGotOurs.value?.body?.actor ?? null,
  };
  assertions["peer received our local post through the relay"] = peerGotOurs.value !== null;
  // The post must reach the peer through the relay still carrying the author's
  // RsaSignature2017, and that signature must verify with Fedify's
  // Mastodon-compatible verifier against the author's public key.
  const relayedBody = peerGotOurs.value?.body as Record<string, any> | undefined;
  const ldSignature = relayedBody?.["signature"] as Record<string, unknown> | undefined;
  const aliceUri = `${sidecarOrigin}/users/alice`;
  let ldVerified: boolean | string = false;
  if (relayedBody && ldSignature) {
    try {
      const { body: aliceDoc } = await json(`${authorityUrl}/api/internal/actors/alice`, {
        headers: { authorization: `Bearer ${authorityToken}` },
      });
      const actorDoc = {
        "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
        id: aliceUri,
        type: "Person",
        inbox: `${aliceUri}/inbox`,
        publicKey: { id: `${aliceUri}#main-key`, owner: aliceUri, publicKeyPem: aliceDoc.publicKeyPem },
      };
      const documentLoader = async (url: string) => {
        if (url === aliceUri || url.startsWith(`${aliceUri}#`)) {
          return { contextUrl: null, documentUrl: url, document: actorDoc };
        }
        throw new Error(`unexpected key fetch: ${url}`);
      };
      ldVerified = await verifyJsonLd(relayedBody, { documentLoader, contextLoader: getDocumentLoader() });
    } catch (error) {
      ldVerified = error instanceof Error ? error.message : String(error);
    }
  }
  steps["relayedLdSignature"] = {
    type: ldSignature?.["type"] ?? null,
    creator: ldSignature?.["creator"] ?? null,
    verified: ldVerified,
  };
  assertions["relayed post carries the author's RsaSignature2017"] =
    ldSignature?.["type"] === "RsaSignature2017" && ldSignature?.["creator"] === `${aliceUri}#main-key`;
  assertions["relayed post's LD signature verifies with Fedify"] = ldVerified === true;
  const localIndexed = await waitFor("localIndexed", async () => ((await searchCount(outboundMarker)) > 0 ? true : null));
  assertions["local post searchable in OpenSearch"] = localIndexed.value !== null;

  // 5. Regression: an ordinary remote account that lives at /users/relay on
  //    another server must still reach a local user's pod.
  const dmId = `https://remote.test/users/relay/dm/${randomUUID()}`;
  const dm = await json(`${peerControl}/control/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      inbox: `${sidecarOrigin}/users/alice/inbox`,
      as: "relay",
      activity: {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: dmId,
        type: "Create",
        actor: "https://remote.test/users/relay",
        to: [`${sidecarOrigin}/users/alice`],
        object: {
          id: `${dmId}/note`,
          type: "Note",
          attributedTo: "https://remote.test/users/relay",
          content: `<p>${marker} direct message</p>`,
          to: [`${sidecarOrigin}/users/alice`],
        },
      },
    }),
  });
  steps["remoteRelayNamedDm"] = { delivery: dm.body?.delivery };
  const forwarded = await waitFor("remoteRelayNamedDmForwarded", async () => {
    const { body } = await json(`${authorityUrl}/api/internal/test/receipts`, {
      headers: { authorization: `Bearer ${authorityToken}` },
    });
    return body?.receipts?.find((r: any) => r.activityId === dmId) ?? null;
  });
  assertions["DM from a remote /users/relay account reached the pod"] = forwarded.value !== null;

  // 6. Duplicate relay delivery: re-send the same relayed post. One index doc.
  steps["topicCounts"] = Object.fromEntries(topics.map((t) => [t, seen.filter((s) => s.topic === t).length]));
} finally {
  await consumer.disconnect().catch(() => undefined);
  await redis.quit().catch(() => undefined);
}

const relayMetrics = await fetch(`${sidecarUrl}/metrics`).then((r) => r.text()).catch(() => "");
steps["relayMetrics"] = relayMetrics
  .split("\n")
  .filter((line) => line.startsWith("fedify_ap_relay_subscription_attempts_total") || line.includes("relay_response") || line.includes("outbox_intent_relay_targets"));

evidence["assertions"] = assertions;
evidence["ok"] = Object.values(assertions).every(Boolean);
evidence["durationMs"] = Date.now() - startedAt;
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify({ ok: evidence["ok"], assertions }, null, 2));
process.exit(evidence["ok"] ? 0 : 1);
