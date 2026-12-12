/**
 * AT Record Reader: getRecord and listRecords for hosted repositories.
 *
 * Records are read from the account's real repository on its Pod repository shard (PodRepoClient): the full record
 * value and its CID as committed, never the alias store's bookkeeping.
 *
 * Security:
 *   - Inputs are validated by the routes and again by the client (DID grammar) before any request.
 *   - A missing record answers null (RecordNotFound at the route); every other shard error propagates to the XRPC
 *     error mapper, which never exposes internal detail.
 */

import { HandleResolutionReader } from '../identity/HandleResolutionReader.js';
import { PodRepoError, type PodRepoClient } from './PodRepoClient.js';

export interface AtStoredRecord {
  did: string;
  collection: string;
  rkey: string;
  uri: string;
  cid: string;
  value: unknown;
  indexedAt: string;
}

export interface ListRecordsInput {
  repo: string;
  collection: string;
  limit?: number;
  cursor?: string;
  reverse?: boolean;
}

export interface ListRecordsResult {
  records: AtStoredRecord[];
  cursor?: string;
  repoRev?: string;
}

export interface AtRecordReader {
  getRecord(repo: string, collection: string, rkey: string, cid?: string): Promise<AtStoredRecord | null>;
  listRecords(input: ListRecordsInput): Promise<ListRecordsResult>;
}

export class PodRepoRecordReader implements AtRecordReader {
  constructor(
    private readonly handleResolver: HandleResolutionReader,
    private readonly podRepo: PodRepoClient
  ) {}

  async getRecord(
    repo: string,
    collection: string,
    rkey: string,
    cid?: string
  ): Promise<AtStoredRecord | null> {
    const resolved = await this.handleResolver.resolveRepoInput(repo);
    if (!resolved) return null;
    try {
      const record = await this.podRepo.getRecord(resolved.did, collection, rkey, cid);
      return {
        did: resolved.did,
        collection,
        rkey,
        uri: record.uri,
        cid: record.cid,
        value: record.value,
        indexedAt: new Date().toISOString(),
      };
    } catch (error) {
      if (error instanceof PodRepoError && error.status === 404 && error.error === 'RecordNotFound') return null;
      throw error;
    }
  }

  async listRecords(input: ListRecordsInput): Promise<ListRecordsResult> {
    const resolved = await this.handleResolver.resolveRepoInput(input.repo);
    if (!resolved) {
      throw new PodRepoError(404, 'RepoNotFound', 'Repository not found');
    }
    const page = await this.podRepo.listRecords({
      did: resolved.did,
      collection: input.collection,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.reverse ? { reverse: true } : {}),
    });
    const now = new Date().toISOString();
    return {
      records: page.records.map((record) => {
        const rkey = record.uri.slice(record.uri.lastIndexOf('/') + 1);
        return {
          did: resolved.did,
          collection: input.collection,
          rkey,
          uri: record.uri,
          cid: record.cid,
          value: record.value,
          indexedAt: now,
        };
      }),
      ...(page.cursor ? { cursor: page.cursor } : {}),
    };
  }
}
