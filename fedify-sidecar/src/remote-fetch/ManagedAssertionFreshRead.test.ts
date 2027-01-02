import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { request } from "undici";
import Fastify from "fastify";
import { registerRemoteFetchRoute } from "./routes.js";
import { generateCryptoKeyPair, preloadedContexts, signObject } from "@fedify/fedify";
import { Create, Multikey } from "@fedify/fedify/vocab";
import { verifyManagedOriginalCreate } from "../delivery/managed-original-create-proof.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RemoteFetchService, type RemoteFetchDeps, type RemoteFetchRequestOptions } from "./RemoteFetchService.js";

/** Disposable actual HTTP peer behind a test-only canonical HTTPS mapping.
 * Production request injection is not used; default egress still protects
 * prohibited targets. The private route and managed caller remain unconnected. */
const actor = "https://peer.example/users/bob";
const method = "https://peer.example/keys/current#assertion";
let origin = "";
let hits: string[] = [];
const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>();
const server = createServer((req, res) => {
  hits.push(req.url ?? "");
  const handler = handlers.get(req.url ?? "");
  if (handler) handler(req, res);
  else { res.statusCode = 404; res.end(); }
});
const json = (body: unknown) => (_req: IncomingMessage, res: ServerResponse) => {
  res.setHeader("content-type", "application/activity+json");
  res.end(JSON.stringify(body));
};
beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});
function fixture(overrides: Partial<RemoteFetchDeps> = {}) {
  const cache = new Map<string, string>();
  const get = vi.fn(async (key: string) => cache.get(key) ?? null);
  const set = vi.fn(async (key: string, data: string) => { cache.set(key, data); });
  const signed = vi.fn(async (_actor: string, _uri: string) => ({ date: new Date().toUTCString(), signature: "fixture-signature" }));
  const send = vi.fn((uri: string, options: RemoteFetchRequestOptions) => {
    const url = new URL(uri);
    if (url.origin !== "https://peer.example") throw Error("Unexpected foreign request");
    return request(origin + url.pathname, options);
  });
  const service = new RemoteFetchService({
    sign: signed, isDomainBlocked: async () => false, checkDomainRateLimit: async () => true,
    cache: { get, set }, instanceActorUri: "https://provider.example/relay", userAgent: "fixture", request: send, ...overrides
  });
  hits = [];
  return { service, send, signed, get, set, cache };
}
describe("inactive actual managed assertion peer read", () => {
  it("never reads or changes warmed ordinary actor/key cache, and sees actual rotated/revoked peer material", async () => {
    const f = fixture();
    handlers.set("/users/bob", json({ id: actor, type: "Person", assertionMethod: [method] }));
    handlers.set("/keys/current", json({ id: method, type: "Multikey", controller: actor, publicKeyMultibase: "fixture-old" }));
    await f.service.fetch({ url: actor });
    await f.service.fetch({ url: method.split("#")[0]! });
    const snapshot = [...f.cache.entries()];
    f.get.mockClear(); f.set.mockClear();
    handlers.set("/users/bob", json({ id: actor, type: "Person", assertionMethod: [] }));
    handlers.set("/keys/current", json({ id: method, type: "Multikey", controller: actor, revoked: "2026-01-01T00:00:00Z" }));
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({
      ok: true, cached: false, finalUrl: actor, body: { assertionMethod: [] }
    });
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor, verificationMethodUri: method })).toMatchObject({
      ok: true, cached: false, finalUrl: method.split("#")[0], body: { revoked: "2026-01-01T00:00:00Z" }
    });
    expect(f.get).not.toHaveBeenCalled(); expect(f.set).not.toHaveBeenCalled();
    expect([...f.cache.entries()]).toEqual(snapshot);
    expect(hits).toEqual(["/users/bob", "/keys/current", "/users/bob", "/keys/current"]);
    expect(f.signed.mock.calls.every(args => args[0] === "https://provider.example/relay")).toBe(true);
  });
  it("verifies genuine current remote JCS through the actual peer despite warm old cache; revocation then denies", async () => {
    const AS = "https://www.w3.org/ns/activitystreams", DI = "https://w3id.org/security/data-integrity/v2";
    const owner = "https://provider.example/alice", root = owner + "/posts/root";
    const scope = { ownerUri: owner, rootUri: root, historyUri: root + "/context/history", parentUri: root,
      authorUri: actor, activityUri: actor + "/activities/create", objectUri: actor + "/posts/reply" };
    const key = await generateCryptoKeyPair("Ed25519");
    const loader = async (url: string) => {
      const document = (preloadedContexts as Record<string, unknown>)[url];
      if (!document) throw Error("Unknown fixture context");
      return { documentUrl: url, contextUrl: null, document };
    };
    const keyDocument = await new Multikey({ id: new URL(method), controller: new URL(actor), publicKey: key.publicKey })
      .toJsonLd({ contextLoader: loader });
    const actorDocument = {
      "@context": [AS, "https://w3id.org/security/v1", "https://w3id.org/security/multikey/v1",
        { assertionMethod: { "@id": "https://w3id.org/security#assertionMethod", "@type": "@id" } }],
      type: "Person", id: actor, assertionMethod: [method]
    };
    handlers.set("/users/bob", json(actorDocument));
    handlers.set("/keys/current", json(keyDocument));
    const f = fixture();
    await f.service.fetch({ url: actor }); await f.service.fetch({ url: method.split("#")[0]! });
    const warmCache = [...f.cache.entries()];
    const create = await Create.fromJsonLd({ "@context": [AS, DI], type: "Create", id: scope.activityUri, actor,
      context: scope.historyUri, to: [AS + "#Public"],
      object: { type: "Note", id: scope.objectUri, attributedTo: actor, inReplyTo: root, content: "Real peer reply", to: [AS + "#Public"] }
    }, { contextLoader: loader, documentLoader: loader });
    const signed = await signObject(create, key.privateKey, new URL(method), { contextLoader: loader, documentLoader: loader });
    const nativeWire = await signed.toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
    const aliasBody = JSON.stringify(nativeWire);
    const rawBody = JSON.stringify({ ...nativeWire, to: AS + "#Public",
      object: { ...(nativeWire["object"] as Record<string, unknown>), to: AS + "#Public" } });
    const fetchFresh = async (url: string) => {
      if (url !== actor && url !== method.split("#")[0]) return null;
      const result = await f.service.fetchManagedAssertionDocument({
        actorUri: actor, ...(url !== actor ? { verificationMethodUri: method } : {})
      });
      return result.ok ? { resolvedUrl: result.finalUrl, document: result.body } : null;
    };
    const input = { rawBody, normalizedBody: rawBody, transportActorUri: actor, scope };
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: aliasBody, normalizedBody: rawBody }, fetchFresh)).toBeNull();
    expect(await verifyManagedOriginalCreate(input, fetchFresh)).toMatchObject({ ...scope, verificationMethod: method });
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: rawBody.replace("Real peer reply", "Forged peer reply"),
      normalizedBody: rawBody.replace("Real peer reply", "Forged peer reply") }, fetchFresh)).toBeNull();
    handlers.set("/users/bob", json({ ...actorDocument, assertionMethod: [] }));
    expect(await verifyManagedOriginalCreate(input, fetchFresh)).toBeNull();
    expect([...f.cache.entries()]).toEqual(warmCache);
  });

  it("actual existing authenticated internal route is disabled by default; exact selector negotiates current documents only when explicitly enabled", async () => {
    const f = fixture();
    handlers.set("/users/bob", json({ id: actor, type: "Person", assertionMethod: [method] }));
    handlers.set("/keys/current", json({ id: method, type: "Multikey", controller: actor, publicKeyMultibase: "fixture-fresh" }));
    const exact = { url: actor, accept: "application/activity+json", managedAssertionRead: { actorUri: actor, verificationMethodUri: null } };
    const disabled = Fastify(); registerRemoteFetchRoute(disabled, { service: f.service, token: "fixture-token", localActorOrigins: [] });
    try {
      expect((await disabled.inject({ method: "POST", url: "/internal/ap/fetch", headers: { authorization: "Bearer fixture-token" }, payload: exact })).statusCode).toBe(403);
      expect(hits).toEqual([]);
    } finally { await disabled.close(); }
    const enabled = Fastify(); registerRemoteFetchRoute(enabled, { service: f.service, token: "fixture-token", localActorOrigins: [], enableManagedAssertionRead: true });
    try {
      await enabled.listen({ host: "127.0.0.1", port: 0 });
      const endpoint = "http://127.0.0.1:" + (enabled.server.address() as AddressInfo).port + "/internal/ap/fetch";
      const post = async (payload: unknown, token="fixture-token") => {
        const response = await fetch(endpoint, { method:"POST", headers:{ authorization:"Bearer "+token, "content-type":"application/json" }, body: JSON.stringify(payload), signal:AbortSignal.timeout(5000) });
        return { status: response.status, body: await response.json(), cache:response.headers.get("cache-control") };
      };
      expect((await post(exact,"bad")).status).toBe(401);
      for (const invalid of [
        {...exact,url:"https://peer.example/other"}, {...exact,signAs:actor}, {...exact,bypassCache:true},
        {...exact,jsonLdContext:"https://peer.example/context"}, {...exact,accept:"application/json"},
        {...exact,managedAssertionRead:{actorUri:actor}}, {...exact,managedAssertionRead:{actorUri:actor,verificationMethodUri:null,extra:true}},
        {...exact,managedAssertionRead:{actorUri:actor,verificationMethodUri:"https://foreign.example/key"}},
        {...exact,url:method,managedAssertionRead:{actorUri:actor,verificationMethodUri:method}}
      ]) expect((await post(invalid)).status).toBe(400);
      expect(hits).toEqual([]);
      // Warm the ordinary cache first; exact route must read the current actor.
      await f.service.fetch({url:actor}); const snapshot=[...f.cache.entries()];
      f.get.mockClear(); f.set.mockClear();
      handlers.set("/users/bob", json({ id: actor, type: "Person", assertionMethod: [] }));
      expect(await post(exact)).toMatchObject({status:200,cache:"no-store",body:{cached:false,finalUrl:actor,managedAssertionRead:exact.managedAssertionRead,body:{assertionMethod:[]}}});
      const exactKey={...exact,url:method.split("#")[0],managedAssertionRead:{actorUri:actor,verificationMethodUri:method}};
      expect(await post(exactKey)).toMatchObject({status:200,cache:"no-store",body:{cached:false,finalUrl:exactKey.url,managedAssertionRead:exactKey.managedAssertionRead,body:{controller:actor,publicKeyMultibase:"fixture-fresh"}}});
      expect(f.get).not.toHaveBeenCalled(); expect(f.set).not.toHaveBeenCalled(); expect([...f.cache.entries()]).toEqual(snapshot);
      handlers.set("/users/bob", (_req,res)=>{res.statusCode=302;res.setHeader("location","/other");res.end();});
      expect((await post(exact)).status).toBe(502);
      expect(hits).toEqual(["/users/bob","/users/bob","/keys/current","/users/bob"]);
    } finally { await enabled.close(); }
  });
  it("strict authority JSON rejects decoded duplicate names and malformed UTF-8 while accepting unambiguous pretty JSON", async () => {
    const f=fixture();
    const raw=(text:string|Buffer)=>(_req:IncomingMessage,res:ServerResponse)=>{res.setHeader("content-type","application/activity+json");res.end(text);};
    handlers.set("/users/bob",raw(JSON.stringify({id:actor,type:"Person",assertionMethod:[method],summary:"Valid: structured text {[]}"},null,2)));
    expect(await f.service.fetchManagedAssertionDocument({actorUri:actor})).toMatchObject({ok:true});
    for(const value of [
      '{"id":'+JSON.stringify(actor)+',"id":'+JSON.stringify(actor)+'}',
      '{"id":'+JSON.stringify(actor)+',"assertionMethod":[],"assertion\\u004dethod":[]}',
      '{"id":'+JSON.stringify(actor)+',"nested":{"x":1,"x":2}}',
      Buffer.concat([Buffer.from('{"id":'+JSON.stringify(actor)+',"name":"'),Buffer.from([0xc3,0x28]),Buffer.from('"}')])
    ]){
      handlers.set("/users/bob",raw(value));
      expect(await f.service.fetchManagedAssertionDocument({actorUri:actor})).toMatchObject({ok:false,reason:"invalid-json"});
    }
    handlers.set("/users/bob",json({id:actor,type:"Person",summary:"x".repeat(250*1024)}));
    expect(await f.service.fetchManagedAssertionDocument({actorUri:actor})).toMatchObject({ok:false,reason:"too-large"});
  });

  it("does not follow same-origin redirects or cross-origin claimed-id home, even if the eventual final URL could match", async () => {
    const f = fixture();
    handlers.set("/users/bob", (_req, res) => {
      res.statusCode = 302; res.setHeader("location", "/elsewhere"); res.end();
    });
    handlers.set("/elsewhere", (_req, res) => {
      res.statusCode = 302; res.setHeader("location", "/users/bob"); res.end();
    });
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "origin-mismatch" });
    expect(hits).toEqual(["/users/bob"]);
    handlers.set("/users/bob", json({ id: "https://foreign.example/users/bob", type: "Person" }));
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "origin-mismatch" });
    expect(hits).toEqual(["/users/bob", "/users/bob"]);
  });
  it("does not permit generic options, foreign keys, subject/domain/rate denials or unsafe target egress", async () => {
    for (const input of [
      { actorUri: "http://peer.example/users/bob" }, { actorUri: actor, verificationMethodUri: "https://foreign.example/key" },
      { actorUri: actor, url: "https://foreign.example/key" }, { actorUri: actor, bypassCache: true }
    ]) {
      const f = fixture();
      expect(await f.service.fetchManagedAssertionDocument(input)).toMatchObject({ ok: false, reason: "invalid-request" });
      expect(f.send).not.toHaveBeenCalled();
    }
    const denied = fixture({ subjectPolicy: async () => "reject" });
    expect(await denied.service.fetchManagedAssertionDocument({ actorUri: actor, verificationMethodUri: method })).toMatchObject({ ok: false, reason: "policy" });
    expect(denied.send).not.toHaveBeenCalled();
    const blocked = fixture({ isDomainBlocked: async () => true });
    expect(await blocked.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "domain-blocked" });
    expect(blocked.send).not.toHaveBeenCalled();
    const limited = fixture({ checkDomainRateLimit: async () => false });
    expect(await limited.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "rate-limited" });
    expect(limited.send).not.toHaveBeenCalled();
    const realEgress = fixture({ request: undefined });
    expect(await realEgress.service.fetchManagedAssertionDocument({ actorUri: "https://10.0.0.1/users/bob" })).toMatchObject({ ok: false, reason: "unsafe-target" });
  });
  it("bounds policy uncertainty before any managed hop", async () => {
    const f = fixture({ timeoutMs: 20, subjectPolicy: () => new Promise(() => {}) });
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "timeout" });
    expect(f.send).not.toHaveBeenCalled();
  });
  it("refuses wrong identity, conflicting alias, non-JSON, size and status without proof or fallback", async () => {
    const f = fixture({ maxBytes: 256 });
    handlers.set("/keys/current", json({ id: method + "-other", type: "Multikey" }));
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor, verificationMethodUri: method })).toMatchObject({ ok: false, reason: "origin-mismatch" });
    handlers.set("/keys/current", json({ id: method, "@id": method, type: "Multikey" }));
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor, verificationMethodUri: method })).toMatchObject({ ok: false, reason: "origin-mismatch" });
    handlers.set("/users/bob", json({ id: actor, payload: "x".repeat(2000) }));
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "too-large" });
    handlers.set("/users/bob", (_req, res) => { res.setHeader("content-type", "text/html"); res.end("not JSON"); });
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "unsupported-type" });
    handlers.delete("/users/bob");
    expect(await f.service.fetchManagedAssertionDocument({ actorUri: actor })).toMatchObject({ ok: false, reason: "remote-status", remoteStatus: 404 });
  });
});
