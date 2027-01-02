/**
 * Resolving an app's requested OAuth scope into concrete permissions when the account grants it, as Bluesky's
 * authorization server does (oauth-provider/src/lexicon/lexicon-manager.ts buildTokenScope):
 *
 *  - `include:<nsid>` (a permission set) is replaced by the permissions the set's published lexicon lists, limited
 *    as IncludeScope.toScopes limits them to the set's own namespace.
 *  - A bare `space:<type>` grant takes the collections its space type's lexicon declares, so an app that asks only
 *    for the space type can also write its records there, as the spaces field guide describes. A grant that names
 *    its collections is left as it is.
 *  - `authority=self` is written as the granting account's DID.
 *
 * Lexicons are found as the Lexicon spec says (and @atproto/lex-resolver does): the `_lexicon.<authority>` DNS TXT
 * record names a DID, and that DID's repo holds the `com.atproto.lexicon.schema` record for the NSID. The record is
 * fetched with com.atproto.sync.getRecord and accepted only with a commit signed by the DID's #atproto key that
 * proves it. A declaration or set that cannot be resolved refuses the grant, rather than minting a token narrower or
 * wider than the account consented to.
 */

import { resolveTxt } from "node:dns/promises";
import {
  IncludeScope,
  SpacePermission,
  isNonEmpty,
} from "@atproto/oauth-scopes";
import {
  MST,
  MemoryBlockstore,
  def as repoDef,
  readCarWithRoot,
  verifyCommitSig,
} from "@atproto/repo";
import { fetch as undiciFetch } from "undici";
import { parsePublicHttpUrl, publicDispatcher } from "../../utils/safeHttp.js";
import { atprotoDidKey } from "../spaces/SpaceCredentials.js";

type PermissionSet = Parameters<IncludeScope["toScopes"]>[0];
type SpaceCollections = Parameters<
  SpacePermission["withDefaultCollections"]
>[0];

export class LexiconResolutionError extends Error {}

export interface OAuthScopeExpanderOptions {
  resolveDidDocument(did: string): Promise<Record<string, unknown> | null>;
  resolveTxtRecords?: (name: string) => Promise<string[][]>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const NSID_RE =
  /^[a-zA-Z](?:[a-zA-Z0-9-]{0,62}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,62}[a-zA-Z0-9])?)+\.[a-zA-Z][a-zA-Z0-9]{0,62}$/;
const DID_RE = /^did:(plc|web):[A-Za-z0-9._:%-]+$/;
const CACHE_MS = 60 * 60_000;
const CACHE_MAX = 500;
const MAX_RECORD_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
/** A granted scope stays within what the token, its stores and SpaceGrants handle. */
const MAX_SCOPE_VALUES = 256;
const MAX_SCOPE_CHARS = 16_384;

/** The lexicon schema record's main definition, or null when it is not one. */
type MainDef = {
  type?: unknown;
  collections?: unknown;
  permissions?: unknown;
  title?: unknown;
};

export class OAuthScopeExpander {
  private readonly cache = new Map<string, { def: MainDef; until: number }>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  public constructor(private readonly options: OAuthScopeExpanderOptions) {
    this.fetchImpl =
      options.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
    this.now = options.now ?? Date.now;
  }

  /** Whether a scope string needs any lexicon or account to be resolved. */
  public static needsExpansion(scope: string): boolean {
    return scope
      .split(" ")
      .some(
        (value) => value.startsWith("include:") || value.startsWith("space:"),
      );
  }

  /** The scope to grant for `scope`, requested by an app and granted by `did`. */
  public async expand(scope: string, did: string): Promise<string> {
    const values = scope.split(" ").filter(Boolean);
    const concrete: string[] = [];
    for (const value of values) {
      const include = IncludeScope.fromString(value);
      if (!include) {
        concrete.push(value);
        continue;
      }
      const def = await this.mainDef(include.nsid, "permission-set");
      concrete.push(...include.toScopes(def as unknown as PermissionSet));
    }
    const out: string[] = [];
    for (const value of concrete) {
      let permission = SpacePermission.fromString(value);
      if (!permission) {
        out.push(value);
        continue;
      }
      if (permission.spaceType !== "*" && !permission.hasCollections) {
        const def = await this.mainDef(permission.spaceType, "space");
        const collections = Array.isArray(def.collections)
          ? (def.collections as SpaceCollections)
          : [];
        if (isNonEmpty(collections))
          permission = permission.withDefaultCollections(collections);
      }
      if (permission.isSelfAuthority)
        permission = permission.withResolvedAuthority(
          did as `did:${string}:${string}`,
        );
      out.push(permission.toString());
    }
    const unique = [...new Set(out)];
    const granted = unique.join(" ");
    if (unique.length > MAX_SCOPE_VALUES || granted.length > MAX_SCOPE_CHARS) {
      throw new LexiconResolutionError(
        "The requested permissions expand to more than can be granted",
      );
    }
    return granted;
  }

  private async mainDef(
    nsid: string,
    type: "space" | "permission-set",
  ): Promise<MainDef> {
    const cached = this.cache.get(nsid);
    let def = cached && cached.until > this.now() ? cached.def : undefined;
    if (!def) {
      def = await this.resolve(nsid);
      if (this.cache.size >= CACHE_MAX) this.cache.clear();
      this.cache.set(nsid, { def, until: this.now() + CACHE_MS });
    }
    if (def.type !== type)
      throw new LexiconResolutionError(`Lexicon ${nsid} is not a ${type}`);
    return def;
  }

  private async resolve(nsid: string): Promise<MainDef> {
    if (!NSID_RE.test(nsid))
      throw new LexiconResolutionError(`Invalid NSID: ${nsid}`);
    const segments = nsid.split(".");
    const authority = segments.slice(0, -1).reverse().join(".").toLowerCase();
    const txt = await (this.options.resolveTxtRecords ?? resolveTxt)(
      `_lexicon.${authority}`,
    ).catch(() => [] as string[][]);
    const dids = txt
      .map((chunks) => chunks.join(""))
      .filter((line) => line.startsWith("did="));
    if (dids.length !== 1)
      throw new LexiconResolutionError(
        `No single lexicon DID published for ${authority}`,
      );
    const did = (dids[0] as string).slice(4);
    if (!DID_RE.test(did))
      throw new LexiconResolutionError(`Invalid lexicon DID for ${authority}`);

    const doc = await this.options.resolveDidDocument(did);
    const key = atprotoDidKey(doc);
    const services = Array.isArray(doc?.["service"])
      ? (doc["service"] as Record<string, unknown>[])
      : [];
    const pds = services.find(
      (s) =>
        s && (s["id"] === "#atproto_pds" || s["id"] === `${did}#atproto_pds`),
    );
    const base =
      typeof pds?.["serviceEndpoint"] === "string"
        ? parsePublicHttpUrl(pds["serviceEndpoint"])
        : null;
    if (!key || !base || base.protocol !== "https:")
      throw new LexiconResolutionError(`No repo or key for ${did}`);

    const url = new URL("/xrpc/com.atproto.sync.getRecord", base);
    url.searchParams.set("did", did);
    url.searchParams.set("collection", "com.atproto.lexicon.schema");
    url.searchParams.set("rkey", nsid);
    const response = (await this.fetchImpl(url.toString(), {
      redirect: "manual",
      headers: { accept: "application/vnd.ipld.car" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(this.options.fetchImpl ? {} : { dispatcher: publicDispatcher() }),
    } as RequestInit)) as Response;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new LexiconResolutionError(
        `Lexicon ${nsid} could not be fetched (${response.status})`,
      );
    }
    const bytes = await readCapped(response, MAX_RECORD_BYTES, nsid);

    // As @atproto/lex-resolver verifyRecordProof: a commit by the DID, signed by its key, whose tree holds the record.
    const { root, blocks } = await readCarWithRoot(bytes);
    const store = new MemoryBlockstore(blocks);
    const commit = await store.readObj(root, repoDef.commit);
    if (commit.did !== did)
      throw new LexiconResolutionError(
        `Lexicon ${nsid} proof is for another repo`,
      );
    if (!(await verifyCommitSig(commit, key))) {
      throw new LexiconResolutionError(
        `Lexicon ${nsid} proof is not signed by ${did}`,
      );
    }
    const cid = await MST.load(store, commit.data).get(
      `com.atproto.lexicon.schema/${nsid}`,
    );
    if (!cid)
      throw new LexiconResolutionError(`Lexicon ${nsid} is not in its proof`);
    const record = (await store.readRecord(cid)) as {
      id?: unknown;
      defs?: { main?: MainDef };
    };
    if (record.id !== nsid || !record.defs?.main)
      throw new LexiconResolutionError(
        `Lexicon ${nsid} has no main definition`,
      );
    return record.defs.main;
  }
}

/** The body, refused past `max` bytes without reading the rest. */
async function readCapped(
  response: Response,
  max: number,
  nsid: string,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > max) {
    await response.body?.cancel().catch(() => undefined);
    throw new LexiconResolutionError(`Lexicon ${nsid} is too large`);
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new LexiconResolutionError(`Lexicon ${nsid} is too large`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
