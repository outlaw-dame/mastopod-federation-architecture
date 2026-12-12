/**
 * Tier 2+3 integration fixture: an independent ActivityPub server ("peer")
 * that subscribes to the same real relay as our sidecar.
 *
 * It is a fixture, not a mock of our own code: it holds its own RSA keys,
 * signs every request with draft-cavage HTTP Signatures (via Fedify's
 * signRequest), serves its actors and notes over HTTPS through the harness
 * proxy, and records what it receives so the verifier can assert on it.
 *
 * Control endpoints (loopback only, plain HTTP, harness use):
 *   POST /control/follow   {inbox, object}            -> signed Follow from peer
 *   POST /control/post     {inbox, marker}            -> signed public Create from peer
 *   POST /control/send     {inbox, as, activity}      -> signed arbitrary activity
 *   GET  /control/received                             -> everything delivered to us
 */
import Fastify from "fastify";
import { signJsonLd, signRequest } from "@fedify/fedify";
import { CryptographicKey, Person } from "@fedify/fedify/vocab";

const listenHost = process.env["PEER_LISTEN_HOST"] ?? "127.0.0.1";
const listenPort = Number(process.env["PEER_LISTEN_PORT"] ?? 18181);
const publicOrigin = process.env["PEER_PUBLIC_ORIGIN"] ?? "https://remote.test";
const indexableIri = "http://joinmastodon.org/ns#indexable";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

type Identity = { actorUri: string; keyId: string; privateKey: CryptoKey; document: Record<string, unknown> };

async function makeIdentity(username: string): Promise<Identity> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const actorUri = `${publicOrigin}/users/${username}`;
  const keyId = `${actorUri}#main-key`;
  const person = new Person({
    id: new URL(actorUri),
    preferredUsername: username,
    url: new URL(actorUri),
    inbox: new URL(`${actorUri}/inbox`),
    outbox: new URL(`${actorUri}/outbox`),
    followers: new URL(`${actorUri}/followers`),
    publicKey: new CryptographicKey({ id: new URL(keyId), owner: new URL(actorUri), publicKey: keyPair.publicKey }),
  });
  const document = (await person.toJsonLd()) as Record<string, unknown>;
  // Opt the fixture's public posts into search, like a Mastodon account with
  // "indexable" on. Without a consent signal our pipeline correctly refuses.
  document[indexableIri] = true;
  document["discoverable"] = true;
  document["endpoints"] = { sharedInbox: `${publicOrigin}/inbox` };
  return { actorUri, keyId, privateKey: keyPair.privateKey, document };
}

// "peer" is an ordinary account. "relay" is an ordinary account that merely
// happens to live at /users/relay on another server (regression fixture).
// "litepub" is a minimal LitePub-dialect relay (Pleroma style): followers
// Follow its actor, and it shares posts as Announce{object: URL}. It lets the
// run exercise the LitePub Follow and the Announce hydration path, which
// Activity-Relay v2 (Mastodon dialect only) does not use.
const identities: Record<string, Identity> = {
  peer: await makeIdentity("peer"),
  relay: await makeIdentity("relay"),
  litepub: await makeIdentity("litepub"),
};
const litepubFollowers = new Map<string, string>(); // follower actor -> inbox

const notes = new Map<string, Record<string, unknown>>();
const received: Array<{ at: number; path: string; signature: string | null; body: unknown }> = [];

async function signedPost(as: string, inbox: string, activity: Record<string, unknown>) {
  const identity = identities[as];
  if (!identity) throw new Error(`unknown identity ${as}`);
  const body = JSON.stringify(activity);
  const request = await signRequest(
    new Request(inbox, {
      method: "POST",
      headers: { "content-type": "application/activity+json", accept: "application/activity+json" },
      body,
    }),
    identity.privateKey,
    new URL(identity.keyId),
  );
  const response = await fetch(request);
  return { status: response.status, body: (await response.text()).slice(0, 500) };
}

const app = Fastify({ logger: false });
app.addContentTypeParser(
  ["application/activity+json", "application/ld+json", "application/json"],
  { parseAs: "string" },
  (_req, body, done) => {
    try {
      done(null, JSON.parse(body as string));
    } catch (error) {
      done(error as Error, undefined);
    }
  },
);

app.get("/health", async () => ({ ok: true }));
app.get("/users/:name", async (request, reply) => {
  const identity = identities[(request.params as { name: string }).name];
  if (!identity) return reply.status(404).send({ error: "not found" });
  reply.type("application/activity+json").send(identity.document);
});
app.get("/notes/:id", async (request, reply) => {
  const note = notes.get(`${publicOrigin}/notes/${(request.params as { id: string }).id}`);
  if (!note) return reply.status(404).send({ error: "not found" });
  reply.type("application/activity+json").send(note);
});
const recordInbox = async (request: any, reply: any) => {
  received.push({
    at: Date.now(),
    path: request.url,
    signature: typeof request.headers.signature === "string" ? request.headers.signature : null,
    body: request.body,
  });
  reply.status(202).send({ ok: true });
};
app.post("/inbox", recordInbox);
app.post("/users/:name/inbox", async (request: any, reply: any) => {
  const name = (request.params as { name: string }).name;
  const body = request.body as Record<string, any>;
  if (name === "litepub" && body?.type === "Follow" && typeof body.actor === "string") {
    // Auto-accept, like an open LitePub relay.
    const actorDoc = await fetch(body.actor, { headers: { accept: "application/activity+json" } }).then((r) => r.json()) as any;
    const inbox = actorDoc?.endpoints?.sharedInbox ?? actorDoc?.inbox;
    if (typeof inbox === "string") {
      litepubFollowers.set(body.actor, inbox);
      const litepubActor = identities["litepub"]!.actorUri;
      const accept = {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${litepubActor}/accepts/${crypto.randomUUID()}`,
        type: "Accept",
        actor: litepubActor,
        object: body,
        to: [body.actor],
      };
      setTimeout(() => { void signedPost("litepub", inbox, accept).catch(() => undefined); }, 200);
    }
  }
  return recordInbox(request, reply);
});

app.post("/control/follow", async (request) => {
  const { inbox, object, as = "peer" } = request.body as { inbox: string; object: string; as?: string };
  const actor = identities[as]!.actorUri;
  const activity = {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `${actor}/follows/${crypto.randomUUID()}`,
    type: "Follow",
    actor,
    object,
    // As Mastodon does: a Follow of Public carries no addressing.
    ...(object === "https://www.w3.org/ns/activitystreams#Public" ? {} : { to: [object] }),
  };
  return { activity, delivery: await signedPost(as, inbox, activity) };
});

app.post("/control/post", async (request) => {
  const { inbox, marker } = request.body as { inbox: string; marker: string };
  const actor = identities["peer"]!.actorUri;
  const noteId = `${publicOrigin}/notes/${crypto.randomUUID()}`;
  const note = {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: noteId,
    type: "Note",
    attributedTo: actor,
    content: `<p>${marker} relayed from the peer server</p>`,
    published: new Date().toISOString(),
    to: [PUBLIC],
    cc: [`${actor}/followers`],
    url: noteId,
  };
  notes.set(noteId, note);
  const unsigned = {
    "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
    id: `${noteId}/activity`,
    type: "Create",
    actor,
    published: note.published,
    to: [PUBLIC],
    cc: [`${actor}/followers`],
    object: note,
  };
  // Mastodon-style relays forward the author's Create as-is to every
  // subscriber, so it must carry a Linked Data Signature (RsaSignature2017)
  // that the receiver can check against the author, as Mastodon does.
  const peer = identities["peer"]!;
  const activity = (await signJsonLd(unsigned, peer.privateKey, new URL(peer.keyId), {})) as Record<string, unknown>;
  return { noteId, activity, delivery: await signedPost("peer", inbox, activity) };
});

// Store a public note without delivering it anywhere.
app.post("/control/note", async (request) => {
  const { marker } = request.body as { marker: string };
  const actor = identities["peer"]!.actorUri;
  const noteId = `${publicOrigin}/notes/${crypto.randomUUID()}`;
  notes.set(noteId, {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: noteId,
    type: "Note",
    attributedTo: actor,
    content: `<p>${marker} shared by a LitePub relay</p>`,
    published: new Date().toISOString(),
    to: [PUBLIC],
    cc: [`${actor}/followers`],
    url: noteId,
  });
  return { noteId };
});

// The LitePub relay shares a note as Announce{object: URL} to its followers.
app.post("/control/litepub-announce", async (request) => {
  const { noteId } = request.body as { noteId: string };
  const litepubActor = identities["litepub"]!.actorUri;
  const announce = {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `${litepubActor}/announces/${crypto.randomUUID()}`,
    type: "Announce",
    actor: litepubActor,
    object: noteId,
    to: [PUBLIC, `${litepubActor}/followers`],
    published: new Date().toISOString(),
  };
  const deliveries = [];
  for (const inbox of new Set(litepubFollowers.values())) deliveries.push(await signedPost("litepub", inbox, announce));
  return { announce, followers: [...litepubFollowers.keys()], deliveries };
});

app.post("/control/send", async (request) => {
  const { inbox, as, activity } = request.body as { inbox: string; as: string; activity: Record<string, unknown> };
  return { delivery: await signedPost(as, inbox, activity) };
});

// Load generator: public Creates from "peer" at a fixed rate, HTTP-signed,
// to one inbox (the sidecar's shared inbox, or the relay's). Sends are paced
// on a schedule; a send that cannot start because `concurrency` requests are
// already waiting is counted as shed, which means the receiver is too slow.
app.post("/control/blast", async (request) => {
  const { inbox, ratePerSecond, seconds, marker, concurrency = 64 } = request.body as {
    inbox: string; ratePerSecond: number; seconds: number; marker: string; concurrency?: number;
  };
  const peer = identities["peer"]!;
  const total = Math.max(1, Math.round(ratePerSecond * seconds));
  const intervalMs = 1000 / ratePerSecond;
  const statuses: Record<string, number> = {};
  const latencies: number[] = [];
  let inFlight = 0;
  let shed = 0;
  const pending: Promise<void>[] = [];
  const started = Date.now();
  const sendOne = async (i: number) => {
    const noteId = `${publicOrigin}/notes/${crypto.randomUUID()}`;
    const note = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: noteId, type: "Note", attributedTo: peer.actorUri,
      content: `<p>${marker} load post ${i}</p>`,
      published: new Date().toISOString(), to: [PUBLIC], cc: [`${peer.actorUri}/followers`], url: noteId,
    };
    notes.set(noteId, note);
    const activity = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${noteId}/activity`, type: "Create", actor: peer.actorUri,
      published: note.published, to: [PUBLIC], cc: [`${peer.actorUri}/followers`], object: note,
    };
    const t0 = performance.now();
    try {
      const { status } = await signedPost("peer", inbox, activity);
      statuses[String(status)] = (statuses[String(status)] ?? 0) + 1;
    } catch {
      statuses["error"] = (statuses["error"] ?? 0) + 1;
    }
    latencies.push(performance.now() - t0);
  };
  for (let i = 0; i < total; i++) {
    const due = started + i * intervalMs;
    const wait = due - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (inFlight >= concurrency) { shed++; continue; }
    inFlight++;
    pending.push(sendOne(i).finally(() => { inFlight--; }));
  }
  await Promise.all(pending);
  latencies.sort((a, b) => a - b);
  const pct = (q: number) => latencies.length ? Math.round(latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))]!) : null;
  const ok = Object.entries(statuses).filter(([k]) => /^2\d\d$/.test(k)).reduce((n, [, v]) => n + v, 0);
  return {
    requested: total, sent: latencies.length, ok, shed, statuses,
    sendMs: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: pct(1) },
    elapsedSeconds: +((Date.now() - started) / 1000).toFixed(1),
  };
});

app.get("/control/received", async () => ({ received }));
app.get("/control/identities", async () =>
  Object.fromEntries(Object.entries(identities).map(([name, id]) => [name, id.actorUri])),
);

await app.listen({ host: listenHost, port: listenPort });
console.log(`[relay-peer] listening on http://${listenHost}:${listenPort} as ${publicOrigin}`);
