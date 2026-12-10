/**
 * A stand-in for AtRepoCommitService in projection-worker unit tests: records each commit's ops and answers a
 * plausible result without a repository shard. Like a repository, it remembers which records its commits wrote, so
 * `recordExists` answers true for a record committed (and not deleted) earlier. Tests that need real commits use
 * fakePodRepoShard.ts instead.
 */
import { vi } from 'vitest';
import type { AtRepoOpV1 } from '../../events/AtRepoEvents.js';
import type { AtRepoCommitResult, AtRepoCommitWriter } from '../AtRepoCommitService.js';

export function recordingRepoWriter(options: { exists?: boolean } = {}) {
  const written = new Set<string>();
  const path = (did: string, collection: string, rkey: string) => `${did}/${collection}/${rkey}`;
  const commit = vi.fn(async (ops: AtRepoOpV1[], _options: { idempotencyKey: string }): Promise<AtRepoCommitResult> => {
    for (const op of ops) {
      if (op.opType === 'delete') written.delete(path(op.did, op.collection, op.rkey));
      else written.add(path(op.did, op.collection, op.rkey));
    }
    return {
      did: ops[0]!.did,
      rev: '3ktestrevaaaa',
      commitCid: 'bafyreitestcommit',
      ops: ops.map((op) => ({
        ...op,
        uri: `at://${op.did}/${op.collection}/${op.rkey}`,
        cid: op.opType === 'delete' ? null : 'bafyreitestrecord',
      })),
    };
  });
  const recordExists = vi.fn(async (did: string, collection: string, rkey: string) =>
    options.exists ?? written.has(path(did, collection, rkey)));
  const writer: AtRepoCommitWriter & { commit: typeof commit; recordExists: typeof recordExists } = { commit, recordExists };
  return writer;
}
