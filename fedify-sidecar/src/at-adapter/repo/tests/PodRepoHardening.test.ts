/**
 * Review hardening for the sidecar on the real Pod repository: the readiness gate runs before any blob is linked,
 * shard addresses are rebuilt from their parsed parts, and only the repository service's own error names reach
 * clients.
 */
import { describe, expect, it, vi } from 'vitest';
import { DefaultAtProjectionWorker } from '../../projection/AtProjectionWorker.js';
import { InMemoryAtAliasStore } from '../AtAliasStore.js';
import { AtprotoRepositoryNotReadyError } from '../AtprotoRepositoryReadiness.js';
import { PodRepoError } from '../PodRepoClient.js';
import { parsePodRepoShardMap } from '../PodRepoShardMap.js';
import { mapToXrpcError } from '../../xrpc/middleware/XrpcErrorMapper.js';
import { recordingRepoWriter } from './recordingRepoWriter.js';

const ALICE = 'did:plc:alice';
const binding = {
  canonicalAccountId: 'acct:alice',
  atprotoDid: ALICE,
  atprotoHandle: 'alice.example.com',
  atprotoSource: 'local',
  atprotoManaged: true,
  status: 'active',
};

function worker(repoWriter: ReturnType<typeof recordingRepoWriter> & { assertReady?: () => Promise<void> }) {
  const blobLifecycle = {
    prepareWrites: vi.fn(async () => ({ links: [], releases: [] })),
    linkWrites: vi.fn(async () => undefined),
    releaseWrites: vi.fn(async () => undefined),
  };
  const aliasStore = new InMemoryAtAliasStore();
  const projection = new DefaultAtProjectionWorker(
    { canProjectSocialAction: vi.fn().mockReturnValue({ allowed: true }) } as any,
    { getByCanonicalAccountId: vi.fn().mockResolvedValue(binding) } as any,
    repoWriter as any,
    {} as any,
    {} as any,
    {} as any,
    { postRkey: vi.fn().mockReturnValue('3kgenerated') } as any,
    aliasStore,
    { publish: vi.fn().mockResolvedValue(undefined) } as any,
    {
      mediaResolver: {} as any,
      facetBuilder: {} as any,
      embedBuilder: {} as any,
      recordRefResolver: {} as any,
      subjectResolver: {} as any,
      targetAliasResolver: {} as any,
      followSerializer: {} as any,
      likeSerializer: {} as any,
      repostSerializer: {} as any,
      blobLifecycle: blobLifecycle as any,
    },
  );
  return { projection, blobLifecycle, aliasStore };
}

const blockEvent = {
  blocker: { id: 'acct:alice' },
  block: { id: 'block-1', subjectDid: 'did:plc:bob', createdAt: '2026-12-10T10:00:00.000Z' },
  emittedAt: '2026-12-10T10:00:00.000Z',
} as any;

describe('sidecar on the real Pod repository: review hardening', () => {
  it('checks readiness before any blob is linked or anything is committed', async () => {
    const repoWriter = Object.assign(recordingRepoWriter(), {
      assertReady: vi.fn(async () => {
        throw new AtprotoRepositoryNotReadyError();
      }),
    });
    const { projection, blobLifecycle } = worker(repoWriter);
    await expect(projection.onBlockCreated(blockEvent)).rejects.toBeInstanceOf(AtprotoRepositoryNotReadyError);
    expect(blobLifecycle.prepareWrites).not.toHaveBeenCalled();
    expect(blobLifecycle.linkWrites).not.toHaveBeenCalled();
    expect(repoWriter.commit).not.toHaveBeenCalled();
  });

  it('a block whose first commit failed is created, not updated, on the next try', async () => {
    const repoWriter = recordingRepoWriter();
    const { projection } = worker(repoWriter);
    repoWriter.commit.mockRejectedValueOnce(new Error('shard unavailable'));
    await expect(projection.onBlockCreated(blockEvent)).rejects.toThrow('shard unavailable');
    await projection.onBlockCreated(blockEvent);
    expect(repoWriter.commit).toHaveBeenLastCalledWith([expect.objectContaining({ opType: 'create' })], expect.anything());
  });

  it('builds shard paths from the parsed address, so a bare trailing ? or # cannot break them', () => {
    const map = parsePodRepoShardMap(JSON.stringify({
      0: { vshards: '00-7f', url: 'https://repo-0.example.org/base/?' },
      1: { vshards: '80-ff', url: 'https://repo-1.example.org#' },
    }));
    expect(map.shards.map((shard) => shard.url)).toEqual(['https://repo-0.example.org/base', 'https://repo-1.example.org']);
  });

  it('passes on only the repository service own error names, never an inherited property name', () => {
    const inherited = mapToXrpcError(new PodRepoError(400, 'constructor', 'odd'));
    expect(inherited.status).toBe(500);
    expect(JSON.stringify(inherited.body)).not.toContain('constructor');
    expect(mapToXrpcError(new PodRepoError(400, 'toString', 'odd')).status).toBe(500);
  });
});
