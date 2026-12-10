/**
 * A stand-in for AtRepoCommitService in projection-worker unit tests: records each commit's ops and answers a
 * plausible result without a repository shard. Tests that need real commits use fakePodRepoShard.ts instead.
 */
import { vi } from 'vitest';
import type { AtRepoOpV1 } from '../../events/AtRepoEvents.js';
import type { AtRepoCommitResult, AtRepoCommitWriter } from '../AtRepoCommitService.js';

export function recordingRepoWriter(options: { exists?: boolean } = {}) {
  const commit = vi.fn(async (ops: AtRepoOpV1[], _options: { idempotencyKey: string }): Promise<AtRepoCommitResult> => ({
    did: ops[0]!.did,
    rev: '3ktestrevaaaa',
    commitCid: 'bafyreitestcommit',
    ops: ops.map((op) => ({
      ...op,
      uri: `at://${op.did}/${op.collection}/${op.rkey}`,
      cid: op.opType === 'delete' ? null : 'bafyreitestrecord',
    })),
  }));
  const recordExists = vi.fn(async (_did: string, _collection: string, _rkey: string) => options.exists ?? false);
  const writer: AtRepoCommitWriter & { commit: typeof commit; recordExists: typeof recordExists } = { commit, recordExists };
  return writer;
}
