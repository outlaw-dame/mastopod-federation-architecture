/** A fake set of remote repos for block-list and remote-block tests (no network). */
import { vi } from "vitest";
import { AtRemoteRepoError, type AtRemoteRecord, type AtRemoteRepoReader } from "../AtRemoteRepoReader.js";

export const MODLIST = "app.bsky.graph.defs#modlist";
export const CURATELIST = "app.bsky.graph.defs#curatelist";

export function listUri(owner: string, rkey: string): string {
  return `at://${owner}/app.bsky.graph.list/${rkey}`;
}

export class FakeRemoteRepos implements AtRemoteRepoReader {
  /** did -> collection -> records in order */
  readonly repos = new Map<string, Map<string, AtRemoteRecord[]>>();
  /** DIDs whose PDS fails every request */
  readonly failing = new Set<string>();
  /** DID -> page index (0-based) at which listRecords starts failing */
  readonly failAtPage = new Map<string, number>();
  /** "<DID> <collection>" -> page index (0-based) at which listRecords of that collection starts failing */
  readonly failCollectionAtPage = new Map<string, number>();
  /** DIDs whose records come by record key, as a PDS sends them: from the last down, or reversed from the first up */
  readonly keyOrdered = new Set<string>();
  pageSize = 2;
  readonly listRecords = vi.fn(this.doListRecords.bind(this));
  readonly getRecord = vi.fn(this.doGetRecord.bind(this));

  put(did: string, collection: string, rkey: string, value: Record<string, unknown>): void {
    let collections = this.repos.get(did);
    if (!collections) {
      collections = new Map();
      this.repos.set(did, collections);
    }
    const records = collections.get(collection) ?? [];
    const uri = `at://${did}/${collection}/${rkey}`;
    const next = records.filter((record) => record.rkey !== rkey);
    next.push({ uri, rkey, cid: `cid-${rkey}`, value: { $type: collection, ...value } });
    collections.set(collection, next);
  }

  delete(did: string, collection: string, rkey: string): void {
    const collections = this.repos.get(did);
    const records = collections?.get(collection);
    if (records) collections!.set(collection, records.filter((record) => record.rkey !== rkey));
  }

  addList(owner: string, rkey: string, purpose: string, name = "A list"): string {
    this.put(owner, "app.bsky.graph.list", rkey, { purpose, name, createdAt: "2026-12-01T00:00:00.000Z" });
    return listUri(owner, rkey);
  }

  addListItem(owner: string, rkey: string, list: string, subject: string): void {
    this.put(owner, "app.bsky.graph.listitem", rkey, { list, subject, createdAt: "2026-12-01T00:00:00.000Z" });
  }

  private async doListRecords(
    did: string,
    collection: string,
    options: { cursor?: string | null; limit?: number; reverse?: boolean } = {},
  ): Promise<{ records: AtRemoteRecord[]; cursor: string | null }> {
    if (this.failing.has(did)) throw new AtRemoteRepoError("unavailable", `PDS of ${did} is down`);
    let records = this.repos.get(did)?.get(collection) ?? [];
    if (this.keyOrdered.has(did)) {
      records = [...records].sort((a, b) => (a.rkey < b.rkey ? 1 : -1));
      if (options.reverse) records.reverse();
    }
    const start = options.cursor ? Number(options.cursor) : 0;
    const page = Math.floor(start / this.pageSize);
    const failAt = Math.min(
      this.failAtPage.get(did) ?? Number.POSITIVE_INFINITY,
      this.failCollectionAtPage.get(`${did} ${collection}`) ?? Number.POSITIVE_INFINITY,
    );
    if (failAt <= page) {
      throw new AtRemoteRepoError("unavailable", `page ${page} of ${did} failed`);
    }
    const slice = records.slice(start, start + this.pageSize);
    const next = start + slice.length;
    return { records: slice, cursor: next < records.length ? String(next) : null };
  }

  private async doGetRecord(did: string, collection: string, rkey: string): Promise<AtRemoteRecord | null> {
    if (this.failing.has(did)) throw new AtRemoteRepoError("unavailable", `PDS of ${did} is down`);
    return this.repos.get(did)?.get(collection)?.find((record) => record.rkey === rkey) ?? null;
  }
}
