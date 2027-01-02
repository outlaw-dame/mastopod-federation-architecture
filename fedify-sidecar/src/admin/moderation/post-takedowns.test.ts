import { describe, expect, it, vi } from "vitest";
import {
  handleCreatePostTakedown,
  handleListPostTakedowns,
  handleSetSpaceTakedown,
  InMemoryPostTakedownStore,
  parseAtTarget,
  RemovedRemoteObjects,
  type PostTakedownDeps,
} from "./post-takedowns.js";
import { forbidden } from "../mrf/errors.js";
import { errorToResponse } from "../mrf/utils.js";

const LOCAL = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const REMOTE = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const SPACE = `at:space/${LOCAL}/app.example.group/club`;

function setup(overrides: Partial<PostTakedownDeps> = {}) {
  const keys = new Map<string, string>();
  const removed = new RemovedRemoteObjects({
    set: async (key, value) => void keys.set(key, value),
    exists: async (key) => (keys.has(key) ? 1 : 0),
  });
  const calls = {
    deleted: [] as unknown[],
    spaceDeleted: [] as unknown[],
    hidden: [] as unknown[],
    labels: [] as unknown[],
    search: [] as string[],
  };
  const deps: PostTakedownDeps = {
    adminToken: "admin-token",
    store: new InMemoryPostTakedownStore(),
    authorize: (req, permission) => {
      if (!(req.headers.get("x-provider-permissions") || "").split(",").includes(permission)) throw forbidden(`Missing ${permission}`);
    },
    actorFromRequest: () => "https://pods.example/admin",
    now: () => "2026-12-24T09:00:00.000Z",
    localApHosts: ["pods.example"],
    hostedAccount: async (did) =>
      did === LOCAL ? { did, canonicalAccountId: "acct-1", webId: "https://pods.example/alice" } : null,
    deleteHostedRecord: async (account, collection, rkey) => {
      calls.deleted.push([account.did, collection, rkey]);
      return rkey !== "missing";
    },
    deleteHostedSpaceRecord: async (account, space, collection, rkey) => {
      calls.spaceDeleted.push([account.did, space, collection, rkey]);
      return true;
    },
    setHostedSpaceHidden: async (account, space, hidden) => {
      calls.hidden.push([account.did, space, hidden]);
      return { changed: true };
    },
    blockRemoteObject: (id, ref) => removed.add(id, ref),
    removeFromSearch: async (id) => {
      calls.search.push(id);
      return true;
    },
    labelRecord: async (uri, val) => void calls.labels.push([uri, val]),
    ...overrides,
  };
  return { deps, calls, removed };
}

const request = (body: unknown, permission = "provider:write", path = "post-takedowns") =>
  new Request(`http://localhost/internal/admin/moderation/${path}`, {
    method: "POST",
    headers: { authorization: "Bearer admin-token", "content-type": "application/json", "x-provider-permissions": permission },
    body: JSON.stringify(body),
  });

const run = async (fn: () => Promise<Response>) => {
  try {
    return await fn();
  } catch (error) {
    return errorToResponse(error);
  }
};

describe("single-post takedowns", () => {
  it("deletes an ATProto record of one of our accounts through its own write path and names the author", async () => {
    const { deps, calls } = setup();
    const response = await handleCreatePostTakedown(
      request({ target: { atUri: `at://${LOCAL}/app.bsky.feed.post/3abc` }, reason: "harassment", caseId: "01case" }),
      deps,
    );
    expect(response.status).toBe(201);
    const { takedown } = (await response.json()) as any;
    expect(calls.deleted).toEqual([[LOCAL, "app.bsky.feed.post", "3abc"]]);
    expect(takedown).toMatchObject({ kind: "post", authorWebId: "https://pods.example/alice", effects: { deleted: true }, caseId: "01case" });
    expect(calls.labels).toEqual([]);
  });

  it("a record that is already gone is a 404, and nothing is recorded", async () => {
    const { deps } = setup();
    const response = await run(() => handleCreatePostTakedown(request({ target: { atUri: `at://${LOCAL}/app.bsky.feed.post/missing` } }), deps));
    expect(response.status).toBe(404);
    expect(await deps.store.list(10)).toEqual([]);
  });

  it("deletes a record in a space from our account's repo", async () => {
    const { deps, calls } = setup();
    const uri = `${SPACE}/${LOCAL}/app.example.post/r1`;
    const response = await handleCreatePostTakedown(request({ target: { atUri: uri } }), deps);
    expect(response.status).toBe(201);
    expect(calls.spaceDeleted).toEqual([[LOCAL, SPACE, "app.example.post", "r1"]]);
  });

  it("a space record from another server is refused, since it is only served by its own PDS", async () => {
    const { deps } = setup();
    const uri = `at:space/${REMOTE}/app.example.group/x/${REMOTE}/app.example.post/r1`;
    const response = await run(() => handleCreatePostTakedown(request({ target: { atUri: uri } }), deps));
    expect(response.status).toBe(400);
  });

  it("hides another PDS's record with a !hide label and takes it out of search", async () => {
    const { deps, calls } = setup();
    const uri = `at://${REMOTE}/app.bsky.feed.post/3xyz`;
    const response = await handleCreatePostTakedown(request({ target: { atUri: uri } }), deps);
    expect(response.status).toBe(201);
    expect(calls.labels).toEqual([[uri, "!hide"]]);
    expect(calls.search).toEqual([`at:${uri}`]);
    expect(calls.deleted).toEqual([]);
  });

  it("blocks a post from another fediverse server for good and takes it out of search", async () => {
    const { deps, calls, removed } = setup();
    const id = "https://mastodon.example/users/bob/statuses/1";
    const response = await handleCreatePostTakedown(request({ target: { apObjectId: id } }), deps);
    expect(response.status).toBe(201);
    expect(await removed.has(id)).toBe(true);
    expect(await removed.has("https://mastodon.example/users/bob/statuses/2")).toBe(false);
    expect(calls.search).toEqual([`ap:${id}`]);
  });

  it("refuses this server's own ActivityPub posts, which the Pod deletes from its outbox", async () => {
    const { deps, removed } = setup();
    const id = "https://pods.example/alice/data/post-1";
    const response = await run(() => handleCreatePostTakedown(request({ target: { apObjectId: id } }), deps));
    expect(response.status).toBe(400);
    expect(await removed.has(id)).toBe(false);
  });

  it("refuses bad targets and callers without write permission", async () => {
    const { deps } = setup();
    for (const body of [
      { target: {} },
      { target: { atUri: "at://not-a-did/app.bsky.feed.post/1" } },
      { target: { atUri: `at://${LOCAL}/app.bsky.feed.post/1`, apObjectId: "https://x.example/1" } },
      { target: { apObjectId: "javascript:alert(1)" } },
      { target: { atUri: `at://${LOCAL}/app.bsky.feed.post/1` }, caseId: "../etc" },
    ]) {
      expect((await run(() => handleCreatePostTakedown(request(body), deps))).status).toBe(400);
    }
    const read = await run(() => handleCreatePostTakedown(request({ target: { atUri: `at://${LOCAL}/app.bsky.feed.post/1` } }, "provider:read"), deps));
    expect(read.status).toBe(403);
    const noToken = new Request("http://localhost/x", { method: "POST", headers: { "x-provider-permissions": "provider:write" }, body: "{}" });
    expect((await run(() => handleCreatePostTakedown(noToken, deps))).status).toBe(401);
  });

  it("parses space record URIs into their space and record parts", () => {
    expect(parseAtTarget(`${SPACE}/${REMOTE}/app.example.post/r9`)).toMatchObject({
      kind: "space-record",
      space: SPACE,
      authority: LOCAL,
      did: REMOTE,
      collection: "app.example.post",
      rkey: "r9",
    });
  });
});

describe("whole-space takedowns", () => {
  it("hides and shows again a space governed by one of our accounts, naming its owner", async () => {
    const { deps, calls } = setup();
    const hide = await handleSetSpaceTakedown(request({ space: SPACE, hidden: true, reason: "spam ring" }, "provider:write", "space-takedowns"), deps);
    expect(hide.status).toBe(201);
    expect(((await hide.json()) as any).takedown).toMatchObject({ kind: "space", authorWebId: "https://pods.example/alice", effects: { spaceHidden: true } });
    await handleSetSpaceTakedown(request({ space: SPACE, hidden: false }, "provider:write", "space-takedowns"), deps);
    expect(calls.hidden).toEqual([[LOCAL, SPACE, true], [LOCAL, SPACE, false]]);
    const list = await handleListPostTakedowns(
      new Request("http://localhost/x?limit=5", { headers: { authorization: "Bearer admin-token", "x-provider-permissions": "provider:read" } }),
      deps,
    );
    expect(((await list.json()) as any).takedowns).toHaveLength(2);
  });

  it("refuses a space governed elsewhere and a missing hidden flag", async () => {
    const { deps } = setup();
    const elsewhere = `at:space/${REMOTE}/app.example.group/club`;
    expect((await run(() => handleSetSpaceTakedown(request({ space: elsewhere, hidden: true }, "provider:write", "space-takedowns"), deps))).status).toBe(400);
    expect((await run(() => handleSetSpaceTakedown(request({ space: SPACE }, "provider:write", "space-takedowns"), deps))).status).toBe(400);
  });

  it("reports a missing capability instead of claiming success", async () => {
    const { deps } = setup({ setHostedSpaceHidden: undefined });
    const response = await run(() => handleSetSpaceTakedown(request({ space: SPACE, hidden: true }, "provider:write", "space-takedowns"), deps));
    expect(response.status).toBe(400);
    expect(vi.isMockFunction(deps.store.put)).toBe(false);
    expect(await deps.store.list(5)).toEqual([]);
  });
});
