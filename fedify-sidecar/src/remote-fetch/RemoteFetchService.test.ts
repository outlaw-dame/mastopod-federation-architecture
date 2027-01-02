import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { activityPubTermFields, ContentTermFilter, resolveContentTermConfig } from "../content-terms/ContentTermFilter.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RemoteFetchService, type RemoteFetchDeps } from "./RemoteFetchService.js";
import { registerRemoteFetchRoute } from "./routes.js";

/**
 * Remote reads for the pod go through the sidecar's egress policy (a real
 * local server here: loopback http is allowed only under NODE_ENV=test).
 */

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Handler>();
let server: Server;
let base = "";
const requests: Array<{ path: string; signature?: string; accept?: string; context?: string }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({
      path: req.url ?? "",
      signature: req.headers["signature"] as string,
      accept: req.headers["accept"] as string,
      context: req.headers["jsonldcontext"] as string,
    });
    const handler = routes.get(req.url ?? "");
    if (handler) return handler(req, res);
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function json(body: unknown, type = "application/activity+json"): Handler {
  return (_req, res) => {
    res.setHeader("content-type", type);
    res.end(JSON.stringify(body));
  };
}

function service(overrides: Partial<RemoteFetchDeps> = {}) {
  const signed: Array<{ actor: string; url: string }> = [];
  const store = new Map<string, string>();
  const deps: RemoteFetchDeps = {
    sign: async (actor, url) => {
      signed.push({ actor, url });
      return { date: new Date().toUTCString(), signature: `keyId="${actor}#main-key",signature="x"` };
    },
    isDomainBlocked: async () => false,
    checkDomainRateLimit: async () => true,
    cache: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => void store.set(key, value),
    },
    instanceActorUri: "https://pod.example/users/relay",
    userAgent: "test",
    ...overrides,
  };
  return { svc: new RemoteFetchService(deps), signed, store };
}

describe("RemoteFetchService", () => {
  it("returns the remote object, signed as the pod user when asked", async () => {
    routes.set("/users/bob", json({ id: `${base}/users/bob`, type: "Person" }));
    const { svc, signed } = service();
    const result = await svc.fetch({ url: `${base}/users/bob`, signAs: "https://pod.example/alice" });
    expect(result).toMatchObject({ ok: true, status: 200, contentType: "application/activity+json", body: { type: "Person" } });
    expect(signed).toEqual([{ actor: "https://pod.example/alice", url: `${base}/users/bob` }]);
    expect(requests.at(-1)?.signature).toContain("https://pod.example/alice#main-key");
  });

  it("refuses a post with words this server keeps out, and leaves one out of a collection page, kept answers too", async () => {
    let listed = "never";
    const refusesPost = async (post: Record<string, unknown>) => String(post["content"] ?? "").includes(listed);
    const post = (n: number, content: string) => ({ id: `${base}/posts/${n}`, type: "Note", attributedTo: `${base}/users/bob`, content });
    routes.set("/posts/1", json(post(1, "a listed word")));
    routes.set("/outbox", json({ id: `${base}/outbox`, type: "OrderedCollectionPage", orderedItems: [
      { type: "Create", id: `${base}/posts/1/activity`, actor: `${base}/users/bob`, content: "", object: post(1, "fine") },
      post(1, "a listed word"), post(2, "fine"), `${base}/posts/3`,
    ] }));
    const { svc } = service({ refusesPost });
    expect((await svc.fetch({ url: `${base}/posts/1` })).ok).toBe(true);
    listed = "listed word";
    expect(await svc.fetch({ url: `${base}/posts/1` })).toEqual({ ok: false, status: 403, reason: "policy" });
    const page = await svc.fetch({ url: `${base}/outbox` });
    expect(page.ok && (page.body as { orderedItems: unknown[] }).orderedItems).toHaveLength(3);
    expect((await service({ refusesPost, screenAuthors: false }).svc.fetch({ url: `${base}/posts/1` })).ok).toBe(true);
  });

  it("signs as the instance actor otherwise, and caches only those reads", async () => {
    let hits = 0;
    routes.set("/notes/1", (req, res) => {
      hits += 1;
      json({ id: `${base}/notes/1`, type: "Note" })(req, res);
    });
    const { svc, signed } = service();
    expect((await svc.fetch({ url: `${base}/notes/1` })).ok).toBe(true);
    const again = await svc.fetch({ url: `${base}/notes/1` });
    expect(again).toMatchObject({ ok: true, cached: true });
    expect(hits).toBe(1);
    expect(signed[0]!.actor).toBe("https://pod.example/users/relay");

    await svc.fetch({ url: `${base}/notes/1`, signAs: "https://pod.example/alice" });
    await svc.fetch({ url: `${base}/notes/1`, signAs: "https://pod.example/alice" });
    expect(hits).toBe(3);
  });

  it("refuses blocked domains and policy matches before any request", async () => {
    const before = requests.length;
    const blocked = service({ isDomainBlocked: async () => true });
    expect(await blocked.svc.fetch({ url: `${base}/users/bob` })).toEqual({ ok: false, status: 403, reason: "domain-blocked" });
    const policy = service({ subjectPolicy: async () => "reject" });
    expect(await policy.svc.fetch({ url: `${base}/users/bob` })).toEqual({ ok: false, status: 403, reason: "policy" });
    const limited = service({ checkDomainRateLimit: async () => false });
    expect(await limited.svc.fetch({ url: `${base}/users/bob` })).toEqual({ ok: false, status: 429, reason: "rate-limited" });
    expect(blocked.signed.length + policy.signed.length + limited.signed.length).toBe(0);
    expect(requests.length).toBe(before);
  });

  it("re-checks every redirect hop and refuses a hop to a blocked domain", async () => {
    routes.set("/moved", (_req, res) => {
      res.statusCode = 301;
      res.setHeader("location", "/users/bob");
      res.end();
    });
    const { svc, signed } = service();
    expect(await svc.fetch({ url: `${base}/moved` })).toMatchObject({ ok: true, finalUrl: `${base}/users/bob` });
    expect(signed.map((entry) => entry.url)).toEqual([`${base}/moved`, `${base}/users/bob`]);

    routes.set("/away", (_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", "https://blocked.example/thing");
      res.end();
    });
    const isDomainBlocked = vi.fn(async (domain: string) => domain === "blocked.example");
    const guarded = service({ isDomainBlocked });
    expect(await guarded.svc.fetch({ url: `${base}/away` })).toEqual({ ok: false, status: 403, reason: "domain-blocked" });
  });

  it("stops after three redirects", async () => {
    routes.set("/loop", (_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", "/loop");
      res.end();
    });
    expect(await service().svc.fetch({ url: `${base}/loop` })).toEqual({ ok: false, status: 502, reason: "too-many-redirects" });
  });

  it("refuses private addresses through the egress policy", async () => {
    // 10.0.0.1 is never dialled: the egress policy refuses it after resolution.
    expect(await service().svc.fetch({ url: "https://10.0.0.1/users/bob" })).toEqual({ ok: false, status: 403, reason: "unsafe-target" });
    expect(await service().svc.fetch({ url: "https://user:pass@remote.example/a" })).toEqual({ ok: false, status: 400, reason: "invalid-url" });
    expect(await service().svc.fetch({ url: "file:///etc/passwd" })).toEqual({ ok: false, status: 400, reason: "invalid-url" });
  });

  it("caps the size, requires JSON, and does not pass remote errors through as content", async () => {
    routes.set("/big", json({ id: `${base}/big`, filler: "x".repeat(4096) }));
    expect(await service({ maxBytes: 1024 }).svc.fetch({ url: `${base}/big` })).toEqual({ ok: false, status: 413, reason: "too-large" });
    routes.set("/html", (_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<script>alert(1)</script>");
    });
    expect(await service().svc.fetch({ url: `${base}/html` })).toEqual({ ok: false, status: 415, reason: "unsupported-type" });
    routes.set("/broken", (_req, res) => {
      res.statusCode = 500;
      res.end("stack trace");
    });
    expect(await service().svc.fetch({ url: `${base}/broken` })).toEqual({ ok: false, status: 502, reason: "remote-status", remoteStatus: 500 });
    expect(await service().svc.fetch({ url: `${base}/missing` })).toEqual({ ok: false, status: 404, reason: "remote-status", remoteStatus: 404 });
  });

  it("an object claiming another origin is fetched from that origin, and must agree", async () => {
    // Served from /spoof but claims to be /users/bob on the same server: same origin, accepted.
    routes.set("/spoof-same", json({ id: `${base}/users/bob`, type: "Person" }));
    expect((await service().svc.fetch({ url: `${base}/spoof-same` })).ok).toBe(true);

    // A second server is a different origin (another port).
    let homeBody: unknown = null;
    let homeStatus = 200;
    const home = createServer((_req, res) => {
      res.statusCode = homeStatus;
      res.setHeader("content-type", "application/activity+json");
      res.end(JSON.stringify(homeBody));
    });
    await new Promise<void>((resolve) => home.listen(0, "127.0.0.1", resolve));
    const homeBase = `http://127.0.0.1:${(home.address() as AddressInfo).port}`;
    try {
      // Claims to be Carol from the other origin; the home server agrees: its copy is returned.
      homeBody = { id: `${homeBase}/users/carol`, type: "Person", name: "Carol (from home)" };
      routes.set("/claims-carol", json({ id: `${homeBase}/users/carol`, type: "Person", name: "forged" }));
      expect(await service().svc.fetch({ url: `${base}/claims-carol` })).toMatchObject({
        ok: true,
        body: { name: "Carol (from home)" },
        finalUrl: `${homeBase}/users/carol`,
      });

      // The home server says it is someone else: refused.
      homeBody = { id: `${homeBase}/users/dave`, type: "Person" };
      expect(await service().svc.fetch({ url: `${base}/claims-carol` })).toEqual({ ok: false, status: 502, reason: "origin-mismatch" });

      // The home server is only busy: a passing failure the caller may try again, not a mismatch.
      homeStatus = 503;
      expect(await service().svc.fetch({ url: `${base}/claims-carol` })).toEqual({ ok: false, status: 502, reason: "remote-status", remoteStatus: 503 });
      homeStatus = 429;
      expect(await service().svc.fetch({ url: `${base}/claims-carol` })).toEqual({ ok: false, status: 502, reason: "remote-status", remoteStatus: 429 });

      // The home server refuses us (Forbidden): the claim stays unproven.
      homeStatus = 403;
      expect(await service().svc.fetch({ url: `${base}/claims-carol` })).toEqual({ ok: false, status: 502, reason: "origin-mismatch" });
    } finally {
      await new Promise<void>((resolve) => home.close(() => resolve()));
    }
  });
});

describe("RemoteFetchService hardening", () => {
  it("refuses an object whose author is blocked or suspended, even fetched by its own URL", async () => {
    routes.set("/notes/by-mallory", json({ id: `${base}/notes/by-mallory`, type: "Note", attributedTo: `${base}/users/mallory` }));
    routes.set("/users/mallory", json({ id: `${base}/users/mallory`, type: "Person" }));
    const suspended = `${base}/users/mallory`;
    const subjectPolicy = vi.fn(async ({ actorUri }: { actorUri: string }) => (actorUri === suspended ? "reject" as const : "accept" as const));
    const { svc } = service({ subjectPolicy });
    expect(await svc.fetch({ url: `${base}/notes/by-mallory` })).toEqual({ ok: false, status: 403, reason: "policy" });
    expect(await svc.fetch({ url: `${base}/users/mallory` })).toEqual({ ok: false, status: 403, reason: "policy" });
    // A wrapped actor ({ id }) and an `actor` field count too.
    routes.set("/activities/1", json({ id: `${base}/activities/1`, type: "Create", actor: { id: suspended } }));
    expect(await svc.fetch({ url: `${base}/activities/1` })).toEqual({ ok: false, status: 403, reason: "policy" });
  });

  it("finds the author in expanded and prefixed JSON-LD too", async () => {
    const suspended = `${base}/users/mallory`;
    const { svc } = service({ subjectPolicy: async ({ actorUri }) => (actorUri === suspended ? "reject" : "accept") });
    routes.set(
      "/expanded-note",
      json(
        [
          {
            "@id": `${base}/expanded-note`,
            "@type": ["https://www.w3.org/ns/activitystreams#Note"],
            "https://www.w3.org/ns/activitystreams#attributedTo": [{ "@id": suspended }],
          },
        ],
        "application/ld+json",
      ),
    );
    expect(await svc.fetch({ url: `${base}/expanded-note` })).toEqual({ ok: false, status: 403, reason: "policy" });
    routes.set("/prefixed-note", json({ "@id": `${base}/prefixed-note`, "@type": "as:Note", "as:attributedTo": { "@id": suspended } }));
    expect(await svc.fetch({ url: `${base}/prefixed-note` })).toEqual({ ok: false, status: 403, reason: "policy" });
    routes.set("/users/mallory-prefixed", json({ "@id": suspended, "@type": "as:Person" }));
    expect(await svc.fetch({ url: `${base}/users/mallory-prefixed` })).toEqual({ ok: false, status: 403, reason: "policy" });
  });

  it("checks the nodes of a @graph container and the object embedded in an activity", async () => {
    routes.set("/graph", json({ "@context": "https://www.w3.org/ns/activitystreams", "@graph": [{ "@id": "https://other.example/forged", "@type": "Person" }] }, "application/ld+json"));
    expect(await service().svc.fetch({ url: `${base}/graph` })).toEqual({ ok: false, status: 502, reason: "origin-mismatch" });

    const suspended = `${base}/users/mallory`;
    const { svc } = service({ subjectPolicy: async ({ actorUri }) => (actorUri === suspended ? "reject" : "accept") });
    routes.set("/announce", json({ id: `${base}/announce`, type: "Announce", actor: `${base}/users/erin`, object: { id: `${base}/notes/m`, attributedTo: suspended } }));
    expect(await svc.fetch({ url: `${base}/announce` })).toEqual({ ok: false, status: 403, reason: "policy" });
  });

  it("refuses a document naming more authors than it can screen, rather than checking only some", async () => {
    const many = Array.from({ length: 100 }, (_, i) => `${base}/users/u${i}`);
    routes.set("/crowd", json({ id: `${base}/crowd`, type: "Note", attributedTo: [...many, `${base}/users/one-more`] }));
    expect(await service().svc.fetch({ url: `${base}/crowd` })).toEqual({ ok: false, status: 502, reason: "too-many-authors" });
    routes.set("/hundred", json({ id: `${base}/hundred`, type: "Note", attributedTo: many }));
    expect((await service().svc.fetch({ url: `${base}/hundred` })).ok).toBe(true);
  });

  it("with screenAuthors off, reads a blocked account's post (its caller screens it), but still never contacts a blocked domain", async () => {
    routes.set("/notes/by-mallory-2", json({ id: `${base}/notes/by-mallory-2`, type: "Note", attributedTo: `${base}/users/mallory`, replies: `${base}/notes/by-mallory-2/replies` }));
    const suspended = `${base}/users/mallory`;
    const subjectPolicy = async ({ actorUri }: { actorUri: string }) => (actorUri === suspended ? "reject" as const : "accept" as const);
    const { svc } = service({ subjectPolicy, screenAuthors: false });
    const read = await svc.fetch({ url: `${base}/notes/by-mallory-2` });
    expect(read).toMatchObject({ ok: true, body: { replies: `${base}/notes/by-mallory-2/replies` } });
    // A rule on the URL itself, and a blocked domain, still refuse before any request.
    expect(await svc.fetch({ url: suspended })).toEqual({ ok: false, status: 403, reason: "policy" });
    const before = requests.length;
    const { svc: blockedDomain } = service({ screenAuthors: false, isDomainBlocked: async () => true });
    expect(await blockedDomain.fetch({ url: `${base}/notes/by-mallory-2` })).toEqual({ ok: false, status: 403, reason: "domain-blocked" });
    expect(requests.length).toBe(before);
  });

  it("leaves blocked accounts' posts out of a collection page, and keeps the rest", async () => {
    const suspended = `${base}/users/mallory`;
    const { svc } = service({
      subjectPolicy: async ({ actorUri }) => (actorUri === suspended || actorUri === `${base}/notes/linked-bad` ? "reject" : "accept"),
    });
    routes.set(
      "/outbox?page=1",
      json({
        id: `${base}/outbox?page=1`,
        type: "OrderedCollectionPage",
        orderedItems: [
          { id: `${base}/notes/a`, type: "Note", attributedTo: `${base}/users/erin` },
          { id: `${base}/notes/b`, type: "Note", attributedTo: suspended },
          { id: `${base}/activities/c`, type: "Create", actor: `${base}/users/erin`, object: { id: `${base}/notes/c`, attributedTo: suspended } },
          `${base}/notes/linked-ok`,
          `${base}/notes/linked-bad`,
        ],
      }),
    );
    const result = await svc.fetch({ url: `${base}/outbox?page=1` });
    expect(result).toMatchObject({ ok: true });
    expect((result as { body: { orderedItems: unknown[] } }).body.orderedItems).toEqual([
      { id: `${base}/notes/a`, type: "Note", attributedTo: `${base}/users/erin` },
      `${base}/notes/linked-ok`,
    ]);
    // Served from the cache, the page is filtered again.
    const again = await svc.fetch({ url: `${base}/outbox?page=1` });
    expect(again).toMatchObject({ ok: true, cached: true });
    expect((again as { body: { orderedItems: unknown[] } }).body.orderedItems).toHaveLength(2);

    routes.set(
      "/expanded-page",
      json(
        [
          {
            "@id": `${base}/expanded-page`,
            "https://www.w3.org/ns/activitystreams#orderedItems": {
              "@list": [{ "@id": `${base}/notes/x`, "https://www.w3.org/ns/activitystreams#attributedTo": [{ "@id": suspended }] }],
            },
          },
        ],
        "application/ld+json",
      ),
    );
    const expanded = await svc.fetch({ url: `${base}/expanded-page` });
    expect((expanded as { body: Array<Record<string, { "@list": unknown[] }>> }).body[0]!["https://www.w3.org/ns/activitystreams#orderedItems"]!["@list"]).toEqual([]);

    // Standard expanded form: the list sits in an array, [{ "@list": [...] }].
    routes.set(
      "/expanded-page-2",
      json(
        [
          {
            "@id": `${base}/expanded-page-2`,
            "https://www.w3.org/ns/activitystreams#orderedItems": [
              { "@list": [{ "@id": `${base}/notes/y`, "https://www.w3.org/ns/activitystreams#attributedTo": [{ "@id": suspended }] }] },
            ],
          },
        ],
        "application/ld+json",
      ),
    );
    const expanded2 = await svc.fetch({ url: `${base}/expanded-page-2` });
    expect((expanded2 as { body: Array<Record<string, Array<{ "@list": unknown[] }>>> }).body[0]!["https://www.w3.org/ns/activitystreams#orderedItems"]![0]!["@list"]).toEqual([]);

    // A collection whose first page is embedded, and a post whose replies are embedded.
    routes.set(
      "/outbox",
      json({
        id: `${base}/outbox`,
        type: "OrderedCollection",
        first: { type: "OrderedCollectionPage", orderedItems: [{ id: `${base}/notes/b`, type: "Note", attributedTo: suspended }] },
      }),
    );
    const outbox = await svc.fetch({ url: `${base}/outbox` });
    expect((outbox as { body: { first: { orderedItems: unknown[] } } }).body.first.orderedItems).toEqual([]);
    routes.set(
      "/notes/with-replies",
      json({
        id: `${base}/notes/with-replies`,
        type: "Note",
        attributedTo: `${base}/users/erin`,
        replies: { type: "Collection", first: { type: "CollectionPage", items: [{ id: `${base}/notes/r`, attributedTo: suspended }, `${base}/notes/r2`] } },
      }),
    );
    const note = await svc.fetch({ url: `${base}/notes/with-replies` });
    expect((note as { body: { replies: { first: { items: unknown[] } } } }).body.replies.first.items).toEqual([`${base}/notes/r2`]);
  });

  it("reads the words of a post in Turtle as it does in JSON", async () => {
    const terms = new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS_ALWAYS_REJECT: "forbiddenword" }));
    const { svc } = service({ refusesPost: async (post) => terms.match(activityPubTermFields(post))?.enforced === true });
    const turtle = (path: string, body: string) => routes.set(path, (_req, res) => {
      res.setHeader("content-type", "text/turtle");
      res.end(`@prefix as: <https://www.w3.org/ns/activitystreams#> .\n${body}`);
    });
    const read = async (path: string, body: string) => {
      turtle(path, body);
      return (await svc.fetch({ url: `${base}${path}`, accept: "text/turtle" })).ok;
    };
    expect(await read("/ttl/w1", '<#it> a as:Note ; as:content "forbidden\\u0077ord" .')).toBe(false);
    expect(await read("/ttl/w2", '<#it> a as:Note ; as:content "hi", "forbiddenword"@en .')).toBe(false);
    expect(await read("/ttl/w3", '<#it> a as:Note ; as:content "hi" ; as:tag [ a as:Hashtag ; as:name "#ForbiddenWord" ] .')).toBe(false);
    expect(await read("/ttl/w4", '<#it> a as:Note ; as:content "hi" ; as:attachment [ a as:Image ; as:name "forbiddenword" ] .')).toBe(false);
    expect(await read("/ttl/w7", '<#it> a as:Note ; as:content "hi" ; as:source [ as:content "forbiddenword" ; as:mediaType "text/plain" ] .')).toBe(false);
    expect(await read("/ttl/w8", '<#it> a as:Question ; as:content "hi" ; as:oneOf [ a as:Note ; as:name "forbiddenword" ] .')).toBe(false);
    expect(await read("/ttl/w5", '<#me> a as:Note ; as:content "hi" . <#p> a as:Person ; as:summary "forbiddenword" .')).toBe(true);
    expect(await read("/ttl/w6", '<#it> a as:Note ; as:content "see" ; as:url <https://example.com/forbiddenword> .')).toBe(true);
  });

  it("screens the authors, actors and items named in Turtle and other RDF text", async () => {
    const suspended = `${base}/users/mallory`;
    const { svc } = service({ subjectPolicy: async ({ actorUri }) => (actorUri === suspended ? "reject" : "accept") });
    const turtle = (path: string, body: string, type = "text/turtle") =>
      routes.set(path, (_req, res) => {
        res.setHeader("content-type", type);
        res.end(body);
      });
    const AS = "@prefix as: <https://www.w3.org/ns/activitystreams#> .\n";
    turtle("/ttl/note", `${AS}<#it> a as:Note ; as:attributedTo <${suspended}> .`);
    expect(await svc.fetch({ url: `${base}/ttl/note`, accept: "text/turtle" })).toEqual({ ok: false, status: 403, reason: "policy" });
    // Another prefix, or none at all, makes no difference.
    turtle("/ttl/prefix", `@prefix x: <http://www.w3.org/ns/activitystreams#> .\n<#a> x:actor <${suspended}> .`);
    expect(await svc.fetch({ url: `${base}/ttl/prefix`, accept: "text/turtle" })).toEqual({ ok: false, status: 403, reason: "policy" });
    turtle("/nt/actor", `<${suspended}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://www.w3.org/ns/activitystreams#Person> .\n`, "application/n-triples");
    expect(await svc.fetch({ url: `${base}/nt/actor`, accept: "application/n-triples" })).toEqual({ ok: false, status: 403, reason: "policy" });
    // A collection naming a blocked account's post among its ordered items: the whole document goes.
    turtle("/ttl/outbox", `${AS}<#page> as:orderedItems ( <${base}/notes/ok> <${suspended}> ) .`);
    expect(await svc.fetch({ url: `${base}/ttl/outbox`, accept: "text/turtle" })).toEqual({ ok: false, status: 403, reason: "policy" });
    turtle("/ttl/items", `${AS}<#c> as:items <${suspended}> , <${base}/notes/ok> .`);
    expect(await svc.fetch({ url: `${base}/ttl/items`, accept: "text/turtle" })).toEqual({ ok: false, status: 403, reason: "policy" });

    // A list whose cells are named, not blank, is walked too.
    turtle(
      "/ttl/named-list",
      `${AS}@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n<#page> as:orderedItems <#l1> .\n<#l1> rdf:first <${base}/notes/ok> ; rdf:rest <#l2> .\n<#l2> rdf:first <${suspended}> ; rdf:rest rdf:nil .`,
    );
    expect(await svc.fetch({ url: `${base}/ttl/named-list`, accept: "text/turtle" })).toEqual({ ok: false, status: 403, reason: "policy" });

    // TriG: two named graphs reusing one list cell; the blocked member in the first graph still counts.
    turtle(
      "/trig/graphs",
      `${AS}@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n<#g1> { <#page> as:orderedItems <#cell> . <#cell> rdf:first <${suspended}> ; rdf:rest rdf:nil . }\n<#g2> { <#cell> rdf:first <${base}/notes/ok> ; rdf:rest rdf:nil . }`,
      "application/trig",
    );
    expect(await svc.fetch({ url: `${base}/trig/graphs`, accept: "application/trig" })).toEqual({ ok: false, status: 403, reason: "policy" });

    // Clean ActivityStreams Turtle and unrelated pod data go through.
    turtle("/ttl/clean", `${AS}<#it> a as:Note ; as:attributedTo <${base}/users/erin> .`);
    expect(await svc.fetch({ url: `${base}/ttl/clean`, accept: "text/turtle" })).toMatchObject({ ok: true, contentType: "text/turtle" });
    // A broken document is refused, not passed on unscreened.
    turtle("/ttl/broken", `${AS}<#it> as:attributedTo <${suspended}`);
    expect(await svc.fetch({ url: `${base}/ttl/broken`, accept: "text/turtle" })).toEqual({ ok: false, status: 502, reason: "invalid-rdf" });
  });

  it("walks lists that share a tail once, so a crafted document can't stall the sidecar", async () => {
    const heads = 10_000;
    let doc = "@prefix as: <https://www.w3.org/ns/activitystreams#> .\n@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n";
    for (let i = 0; i < heads; i += 1) {
      doc += `<#p${i}> as:orderedItems _:c${i} .\n_:c${i} rdf:first <${base}/notes/n${i % 50}> ; rdf:rest ${i + 1 < heads ? `_:c${i + 1}` : "rdf:nil"} .\n`;
    }
    routes.set("/ttl/shared-tails", (_req, res) => {
      res.setHeader("content-type", "text/turtle");
      res.end(doc);
    });
    const started = Date.now();
    const result = await service({ maxBytes: 4 * 1024 * 1024 }).svc.fetch({ url: `${base}/ttl/shared-tails`, accept: "text/turtle" });
    expect(result).toMatchObject({ ok: true });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("screens a cached Turtle answer again", async () => {
    let blocked = false;
    const { svc } = service({ subjectPolicy: async ({ actorUri }) => (blocked && actorUri === `${base}/users/erin` ? "reject" : "accept") });
    routes.set("/ttl/cached", (_req, res) => {
      res.setHeader("content-type", "text/turtle");
      res.end(`@prefix as: <https://www.w3.org/ns/activitystreams#> .\n<#it> as:attributedTo <${base}/users/erin> .`);
    });
    expect((await svc.fetch({ url: `${base}/ttl/cached`, accept: "text/turtle" })).ok).toBe(true);
    blocked = true;
    expect(await svc.fetch({ url: `${base}/ttl/cached`, accept: "text/turtle" })).toEqual({ ok: false, status: 403, reason: "policy" });
  });

  it("screens a cached answer again, so a block applies at once", async () => {
    routes.set("/notes/cached", json({ id: `${base}/notes/cached`, type: "Note", attributedTo: `${base}/users/erin` }));
    let blocked = false;
    const { svc } = service({ subjectPolicy: async ({ actorUri }) => (blocked && actorUri === `${base}/users/erin` ? "reject" : "accept") });
    expect((await svc.fetch({ url: `${base}/notes/cached` })).ok).toBe(true);
    blocked = true;
    expect(await svc.fetch({ url: `${base}/notes/cached` })).toEqual({ ok: false, status: 403, reason: "policy" });
  });

  it("reads RDF text from the origin asked for, and refuses it from anywhere else", async () => {
    routes.set("/pod/data.ttl", (_req, res) => {
      res.setHeader("content-type", "text/turtle; charset=utf-8");
      res.end('<#me> <http://xmlns.com/foaf/0.1/name> "Bob" .');
    });
    const { svc } = service();
    expect(await svc.fetch({ url: `${base}/pod/data.ttl`, accept: "text/turtle" })).toMatchObject({
      ok: true,
      contentType: "text/turtle",
      text: '<#me> <http://xmlns.com/foaf/0.1/name> "Bob" .',
    });
    expect(requests.at(-1)?.accept).toBe("text/turtle");

    const other = createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", `${base}/pod/data.ttl`);
      res.end();
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    try {
      const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
      expect(await svc.fetch({ url: `${otherBase}/x.ttl`, accept: "text/turtle" })).toEqual({ ok: false, status: 502, reason: "origin-mismatch" });
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it("refuses expanded JSON-LD that carries nodes of another origin", async () => {
    routes.set("/expanded", json([{ "@id": `${base}/expanded`, "@type": ["https://www.w3.org/ns/activitystreams#Note"] }, { "@id": "https://elsewhere.example/forged" }], "application/ld+json"));
    expect(await service().svc.fetch({ url: `${base}/expanded` })).toEqual({ ok: false, status: 502, reason: "origin-mismatch" });
  });

  it("passes the SemApps JsonLdContext header through and keys the cache on it", async () => {
    let hits = 0;
    routes.set("/ctx", (req, res) => {
      hits += 1;
      json({ id: `${base}/ctx`, type: "Note", ctx: req.headers["jsonldcontext"] ?? null })(req, res);
    });
    const { svc } = service();
    const context = JSON.stringify({ as: "https://www.w3.org/ns/activitystreams#" });
    expect(await svc.fetch({ url: `${base}/ctx`, jsonLdContext: context })).toMatchObject({ ok: true, body: { ctx: context } });
    expect(await svc.fetch({ url: `${base}/ctx` })).toMatchObject({ ok: true, body: { ctx: null } });
    expect(hits).toBe(2);
    expect(await svc.fetch({ url: `${base}/ctx`, jsonLdContext: "a\r\nInjected: 1" })).toEqual({ ok: false, status: 400, reason: "invalid-request" });
  });

  it("sends a system read unsigned when the instance actor can't sign, but never a user's read", async () => {
    routes.set("/public", json({ id: `${base}/public`, type: "Note" }));
    const { svc } = service({ sign: async () => null });
    expect(await svc.fetch({ url: `${base}/public` })).toMatchObject({ ok: true });
    expect(requests.at(-1)?.signature).toBeUndefined();
    expect(await svc.fetch({ url: `${base}/public`, signAs: "https://pod.example/alice" })).toEqual({ ok: false, status: 502, reason: "signing-failed" });
  });

  it("ends a body that keeps trickling in past the deadline", async () => {
    routes.set("/trickle", (_req, res) => {
      res.setHeader("content-type", "application/activity+json");
      res.write('{"id":"x","filler":"');
      const timer = setInterval(() => res.write("x"), 100);
      res.on("close", () => clearInterval(timer));
    });
    const started = Date.now();
    const result = await service({ timeoutMs: 1000 }).svc.fetch({ url: `${base}/trickle` });
    expect(result).toEqual({ ok: false, status: 504, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("does not wait on signing past the deadline", async () => {
    routes.set("/public", json({ id: `${base}/public`, type: "Note" }));
    const started = Date.now();
    const result = await service({ timeoutMs: 1000, sign: () => new Promise(() => undefined) }).svc.fetch({ url: `${base}/public` });
    expect(result).toEqual({ ok: false, status: 504, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("gives up at the overall deadline instead of per hop", async () => {
    routes.set("/slow", (_req, res) => {
      setTimeout(() => {
        res.statusCode = 302;
        res.setHeader("location", "/slow");
        res.end();
      }, 700);
    });
    const started = Date.now();
    const result = await service({ timeoutMs: 1000 }).svc.fetch({ url: `${base}/slow` });
    expect(result).toMatchObject({ ok: false, status: 504, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

describe("POST /internal/ap/fetch", () => {
  async function app() {
    const instance = Fastify();
    const { svc } = service();
    registerRemoteFetchRoute(instance, { service: svc, token: "sidecar-token", localActorOrigins: ["https://pod.example"] });
    await instance.ready();
    return instance;
  }

  it("says what the remote server answered, and whether it was asked at all", async () => {
    routes.set("/limited", (_req, res) => {
      res.statusCode = 429;
      res.end();
    });
    const instance = await app();
    const read = (path: string) => instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer sidecar-token" },
      payload: { url: `${base}${path}` },
    });
    const limited = await read("/limited");
    expect(limited.statusCode).toBe(502);
    expect(limited.json()).toEqual({ error: "remote-status", remoteStatus: 429 });
    expect((await read("/users/bob")).json()).toMatchObject({ cached: false });
    expect((await read("/users/bob")).json()).toMatchObject({ cached: true });
  });

  it("needs the sidecar token", async () => {
    const instance = await app();
    const response = await instance.inject({ method: "POST", url: "/internal/ap/fetch", payload: { url: `${base}/users/bob` } });
    expect(response.statusCode).toBe(401);
    const wrong = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer nope" },
      payload: { url: `${base}/users/bob` },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it("signs only as an actor of this provider", async () => {
    const instance = await app();
    const response = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer sidecar-token" },
      payload: { url: `${base}/users/bob`, signAs: "https://elsewhere.example/eve" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid-signer" });
  });

  it("passes RDF text and the JsonLdContext through, and checks their types", async () => {
    routes.set("/pod/card.ttl", (_req, res) => {
      res.setHeader("content-type", "text/turtle");
      res.end("<#me> a <http://xmlns.com/foaf/0.1/Person> .");
    });
    const instance = await app();
    const response = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer sidecar-token" },
      payload: { url: `${base}/pod/card.ttl`, accept: "text/turtle", jsonLdContext: "{}" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ contentType: "text/turtle", text: "<#me> a <http://xmlns.com/foaf/0.1/Person> .", finalUrl: `${base}/pod/card.ttl`, cached: false });
    expect(requests.at(-1)?.context).toBe("{}");
    const bad = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer sidecar-token" },
      payload: { url: `${base}/pod/card.ttl`, jsonLdContext: { "@vocab": "x" } },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("returns the object, uncacheable", async () => {
    routes.set("/users/bob", json({ id: `${base}/users/bob`, type: "Person" }));
    const instance = await app();
    const response = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer sidecar-token" },
      payload: { url: `${base}/users/bob`, signAs: "https://pod.example/alice" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({ body: { type: "Person" }, finalUrl: `${base}/users/bob` });
  });
});
