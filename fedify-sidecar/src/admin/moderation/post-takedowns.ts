import { ulid } from "ulid";
import { assertAdminBearer } from "../mrf/auth.js";
import { HttpError, badRequest, notFound } from "../mrf/errors.js";
import { json } from "../mrf/utils.js";
import type { MRFPermission } from "../mrf/types.js";

/**
 * Takedowns of a single post, and the reversible hide of a whole permissioned space, from the provider's moderators
 * (the Pod's provider moderation routes call these, as they call /decisions).
 *
 * As in Mastodon (app/models/admin/moderation_action.rb), a takedown deletes the post: the Pod deletes an ActivityPub
 * post by one of our users from its own outbox (the Delete reaches every recipient, and the ATProto copy follows
 * through the bridge). This side handles what the Pod cannot:
 *   - an ATProto record in the repo of an account hosted here: deleted through the normal write path, as the
 *     account's own com.atproto.repo.deleteRecord would be (so the ActivityPub copy follows too);
 *   - a record in a permissioned space, in the repo of an account hosted here: deleted from that repo, and the space
 *     host told, as the account's own space.deleteRecord would. Bluesky's PDS refuses space-record takedowns; this
 *     goes further, at the provider's choice;
 *   - a post from another server: never fetched or accepted again here (inbound Create, Update and Announce of it
 *     are dropped), taken out of search, and for an ATProto record a !hide label is emitted on it. Nothing is sent to
 *     its server, as Mastodon sends nothing for a remote post.
 * A space whose authority is hosted here is hidden or shown again (space-authority.setSpaceHidden): reversible,
 * nothing deleted.
 */

export type PostTakedownTarget = { apObjectId: string } | { atUri: string };

export interface PostTakedownRecord {
  id: string;
  kind: "post" | "space";
  target: PostTakedownTarget | { space: string; hidden: boolean };
  reason?: string;
  caseId?: string;
  appliedBy: string;
  appliedAt: string;
  /** The account hosted here whose post was deleted, or who governs the space. */
  authorWebId?: string;
  effects: {
    deleted?: boolean;
    blocked?: boolean;
    searchRemoved?: boolean;
    labelled?: boolean;
    spaceHidden?: boolean;
  };
}

export interface PostTakedownStore {
  put(record: PostTakedownRecord): Promise<void>;
  list(limit: number): Promise<PostTakedownRecord[]>;
}

/** An account hosted here, as the identity bindings know it. */
export interface HostedAccount {
  did: string;
  canonicalAccountId: string;
  webId: string;
  handle?: string;
}

export interface PostTakedownDeps {
  adminToken: string;
  store: PostTakedownStore;
  authorize(req: Request, permission: MRFPermission): void;
  actorFromRequest(req: Request): string;
  now(): string;
  /** This server's own ActivityPub host: its posts are the Pod's to delete, never blocked here. */
  localApHosts: readonly string[];
  /** The account hosted here for a DID, or null (an outside account, or a retired linked one). */
  hostedAccount(did: string): Promise<HostedAccount | null>;
  /** Deletes a record of a hosted account as its own deleteRecord would; false if it does not exist. */
  deleteHostedRecord?(account: HostedAccount, collection: string, rkey: string): Promise<boolean>;
  /** Deletes a record of a hosted account in a space, telling the space host; false if it does not exist. */
  deleteHostedSpaceRecord?(account: HostedAccount, space: string, collection: string, rkey: string): Promise<boolean>;
  /** Hides (true) or shows again a space governed by a hosted account; changed is false if it already was. */
  setHostedSpaceHidden?(account: HostedAccount, space: string, hidden: boolean): Promise<{ changed: boolean }>;
  /** Keeps a post from another server from being accepted or fetched again here. */
  blockRemoteObject?(apObjectId: string, ref: string): Promise<void>;
  /** Takes a post from another server out of search (its stable search document id). */
  removeFromSearch?(stableDocId: string): Promise<boolean>;
  /** Emits a label on a record (here !hide on a record from another PDS). */
  labelRecord?(uri: string, val: string, reason?: string): Promise<void>;
}

/** ATProto's DID syntax (atproto.com/specs/did). */
const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/;
const NSID = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z][a-zA-Z0-9-]*){2,}$/;
const RKEY = /^[a-zA-Z0-9._:~-]{1,512}$/;
const SPACE_TYPE = NSID;
const SKEY = /^[a-zA-Z0-9._:~-]{1,512}$/;
const CASE_ID = /^[0-9a-z]{1,64}$/i;

type ParsedAt =
  | { kind: "record"; did: string; collection: string; rkey: string; uri: string }
  | { kind: "space-record"; space: string; authority: string; did: string; collection: string; rkey: string; uri: string };

/** at://did/collection/rkey, or at:space/authority/type/skey/did/collection/rkey (a record in a space). */
export function parseAtTarget(value: string): ParsedAt {
  if (value.length > 2048) throw badRequest("target.atUri is too long");
  if (value.startsWith("at://")) {
    const [did, collection, rkey, ...rest] = value.slice("at://".length).split("/");
    if (rest.length || !did || !DID.test(did) || !collection || !NSID.test(collection) || !rkey || !RKEY.test(rkey)) {
      throw badRequest("target.atUri must be at://did/collection/rkey");
    }
    return { kind: "record", did, collection, rkey, uri: value };
  }
  if (value.startsWith("at:space/")) {
    const [authority, spaceType, skey, did, collection, rkey, ...rest] = value.slice("at:space/".length).split("/");
    if (
      rest.length ||
      !authority || !DID.test(authority) ||
      !spaceType || !SPACE_TYPE.test(spaceType) ||
      !skey || !SKEY.test(skey) ||
      !did || !DID.test(did) ||
      !collection || !NSID.test(collection) ||
      !rkey || !RKEY.test(rkey)
    ) {
      throw badRequest("target.atUri for a space record must be at:space/authority/type/skey/did/collection/rkey");
    }
    return { kind: "space-record", space: `at:space/${authority}/${spaceType}/${skey}`, authority, did, collection, rkey, uri: value };
  }
  throw badRequest("target.atUri must be an at:// or at:space/ URI");
}

/** at:space/authority/type/skey. */
export function parseSpace(value: unknown): { space: string; authority: string } {
  if (typeof value !== "string" || !value.startsWith("at:space/") || value.length > 1024) throw badRequest("space must be an at:space/ URI");
  const [authority, spaceType, skey, ...rest] = value.slice("at:space/".length).split("/");
  if (rest.length || !authority || !DID.test(authority) || !spaceType || !SPACE_TYPE.test(spaceType) || !skey || !SKEY.test(skey)) {
    throw badRequest("space must be at:space/authority/type/skey");
  }
  return { space: value, authority };
}

function parseApObjectId(value: string, localHosts: readonly string[]): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest("target.apObjectId must be a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw badRequest("target.apObjectId must be an http(s) URL");
  if (url.username || url.password || value.length > 2048) throw badRequest("target.apObjectId must be a plain URL");
  if (localHosts.includes(url.host.toLowerCase())) {
    throw new HttpError(400, "LOCAL_POST", "A post of this server is deleted by its Pod, not here");
  }
  return url.toString();
}

function reasonOf(body: Record<string, unknown>): string | undefined {
  const raw = body["reason"];
  return typeof raw === "string" ? raw.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 500) || undefined : undefined;
}

function caseIdOf(body: Record<string, unknown>): string | undefined {
  const raw = body["caseId"];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !CASE_ID.test(raw)) throw badRequest("caseId must be a case id");
  return raw;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Body must be an object");
  return body as Record<string, unknown>;
}

const unavailable = (what: string) => new HttpError(400, "NOT_SUPPORTED", `${what} is not available on this server`);

export async function handleCreatePostTakedown(req: Request, deps: PostTakedownDeps): Promise<Response> {
  assertAdminBearer(req.headers, deps.adminToken);
  deps.authorize(req, "provider:write");
  const body = await readBody(req);
  const rawTarget = body["target"];
  if (!rawTarget || typeof rawTarget !== "object") throw badRequest("target is required");
  const value = rawTarget as Record<string, unknown>;
  const reason = reasonOf(body);
  const caseId = caseIdOf(body);
  const id = ulid();
  const ref = `post-takedown:${id}`;
  const record: PostTakedownRecord = {
    id,
    kind: "post",
    target: { apObjectId: "" },
    ...(reason ? { reason } : {}),
    ...(caseId ? { caseId } : {}),
    appliedBy: deps.actorFromRequest(req),
    appliedAt: deps.now(),
    effects: {},
  };

  if (typeof value["atUri"] === "string" && value["apObjectId"] === undefined) {
    const at = parseAtTarget(value["atUri"]);
    record.target = { atUri: at.uri };
    const account = await deps.hostedAccount(at.did);
    if (account) {
      record.authorWebId = account.webId;
      if (at.kind === "record") {
        if (!deps.deleteHostedRecord) throw unavailable("Deleting records");
        record.effects.deleted = await deps.deleteHostedRecord(account, at.collection, at.rkey);
      } else {
        if (!deps.deleteHostedSpaceRecord) throw unavailable("Deleting space records");
        record.effects.deleted = await deps.deleteHostedSpaceRecord(account, at.space, at.collection, at.rkey);
      }
      if (!record.effects.deleted) throw notFound("Record not found");
    } else {
      // Another PDS's record: a record in a space is read only from its own PDS, so there is nothing here to remove.
      if (at.kind === "space-record") throw new HttpError(400, "NOT_HOSTED_HERE", "A space record from another server can't be taken down here");
      if (!deps.labelRecord && !deps.removeFromSearch) throw unavailable("Hiding records");
      if (deps.labelRecord) {
        await deps.labelRecord(at.uri, "!hide", reason);
        record.effects.labelled = true;
      }
      if (deps.removeFromSearch) record.effects.searchRemoved = await deps.removeFromSearch(`at:${at.uri}`);
    }
  } else if (typeof value["apObjectId"] === "string" && value["atUri"] === undefined) {
    const apObjectId = parseApObjectId(value["apObjectId"], deps.localApHosts);
    record.target = { apObjectId };
    if (!deps.blockRemoteObject) throw unavailable("Blocking posts");
    await deps.blockRemoteObject(apObjectId, ref);
    record.effects.blocked = true;
    if (deps.removeFromSearch) record.effects.searchRemoved = await deps.removeFromSearch(`ap:${apObjectId}`);
  } else {
    throw badRequest("target needs exactly one of apObjectId or atUri");
  }

  await deps.store.put(record);
  return json({ takedown: record }, 201);
}

export async function handleSetSpaceTakedown(req: Request, deps: PostTakedownDeps): Promise<Response> {
  assertAdminBearer(req.headers, deps.adminToken);
  deps.authorize(req, "provider:write");
  const body = await readBody(req);
  const { space, authority } = parseSpace(body["space"]);
  if (typeof body["hidden"] !== "boolean") throw badRequest("hidden must be a boolean");
  const hidden = body["hidden"];
  const reason = reasonOf(body);
  const caseId = caseIdOf(body);
  const account = await deps.hostedAccount(authority);
  if (!account) throw new HttpError(400, "NOT_HOSTED_HERE", "Only a space governed by an account of this server can be hidden here");
  if (!deps.setHostedSpaceHidden) throw unavailable("Hiding spaces");
  const { changed } = await deps.setHostedSpaceHidden(account, space, hidden);
  const record: PostTakedownRecord = {
    id: ulid(),
    kind: "space",
    target: { space, hidden },
    ...(reason ? { reason } : {}),
    ...(caseId ? { caseId } : {}),
    appliedBy: deps.actorFromRequest(req),
    appliedAt: deps.now(),
    authorWebId: account.webId,
    effects: { spaceHidden: hidden },
  };
  await deps.store.put(record);
  return json({ takedown: record, changed }, changed ? 201 : 200);
}

export async function handleListPostTakedowns(req: Request, deps: PostTakedownDeps): Promise<Response> {
  assertAdminBearer(req.headers, deps.adminToken);
  deps.authorize(req, "provider:read");
  const limitParam = Number(new URL(req.url).searchParams.get("limit") ?? 50);
  const limit = Number.isInteger(limitParam) ? Math.max(1, Math.min(200, limitParam)) : 50;
  return json({ takedowns: await deps.store.list(limit) });
}

export class InMemoryPostTakedownStore implements PostTakedownStore {
  private readonly records = new Map<string, PostTakedownRecord>();
  async put(record: PostTakedownRecord): Promise<void> {
    this.records.set(record.id, structuredClone(record));
  }
  async list(limit: number): Promise<PostTakedownRecord[]> {
    return [...this.records.values()].sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, limit).map((r) => structuredClone(r));
  }
}

type RedisLike = {
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  exists(key: string): Promise<number>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
};

export class RedisPostTakedownStore implements PostTakedownStore {
  constructor(private readonly redis: RedisLike, private readonly prefix = "moderation:post-takedown") {}
  async put(record: PostTakedownRecord): Promise<void> {
    await this.redis.set(`${this.prefix}:${record.id}`, JSON.stringify(record));
    await this.redis.zadd(`${this.prefix}:index`, Date.parse(record.appliedAt) || Date.now(), record.id);
  }
  async list(limit: number): Promise<PostTakedownRecord[]> {
    const ids = await this.redis.zrevrange(`${this.prefix}:index`, 0, limit - 1);
    const raw = await Promise.all(ids.map((id) => this.redis.get(`${this.prefix}:${id}`)));
    return raw.filter((value): value is string => value !== null).map((value) => JSON.parse(value) as PostTakedownRecord);
  }
}

/**
 * Posts from other servers that the moderators took down: keyed by object id, kept for good, as Mastodon's
 * by-moderator tombstones are.
 */
export class RemovedRemoteObjects {
  constructor(private readonly redis: Pick<RedisLike, "set" | "exists">, private readonly prefix = "moderation:removed-object") {}
  async add(apObjectId: string, ref: string): Promise<void> {
    await this.redis.set(`${this.prefix}:${apObjectId}`, ref);
  }
  async has(apObjectId: string): Promise<boolean> {
    return (await this.redis.exists(`${this.prefix}:${apObjectId}`)) > 0;
  }
}
