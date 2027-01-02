/**
 * Linking outside ATProto accounts is retired. A binding that is still
 * external at runtime (before the operator detaches it) must be refused for
 * writes and sessions, and answered as "not hosted here" for repo reads.
 */
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { DefaultAtSessionService } from '../auth/DefaultAtSessionService.js';
import type {
  AtAccountResolver,
  AtPasswordVerifier,
  AtSessionContext,
  AtSessionTokenService,
  ResolvedAtAccount,
} from '../auth/AtSessionTypes.js';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type { HandleResolutionReader } from '../identity/HandleResolutionReader.js';
import { isExternalAtprotoBinding } from '../identity/ExternalAccountMode.js';
import type { AtWriteGateway } from '../writes/AtWriteTypes.js';
import type { AtRecordReader } from '../repo/AtRecordReader.js';
import type { PodRepoClient } from '../repo/PodRepoClient.js';
import type { RepoRevLookup } from '../xrpc/middleware/AtRepoRevHeader.js';
import type { AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import { XrpcError } from '../xrpc/middleware/XrpcErrorMapper.js';
import { RepoCreateRecordRoute } from '../xrpc/routes/RepoCreateRecordRoute.js';
import { RepoPutRecordRoute } from '../xrpc/routes/RepoPutRecordRoute.js';
import { RepoDeleteRecordRoute } from '../xrpc/routes/RepoDeleteRecordRoute.js';
import { RepoGetRecordRoute } from '../xrpc/routes/RepoGetRecordRoute.js';
import { RepoListRecordsRoute } from '../xrpc/routes/RepoListRecordsRoute.js';
import { RepoDescribeRepoRoute } from '../xrpc/routes/RepoDescribeRepoRoute.js';
import { SyncGetRepoRoute } from '../xrpc/routes/SyncGetRepoRoute.js';
import { SyncGetLatestCommitRoute } from '../xrpc/routes/SyncGetLatestCommitRoute.js';
import { RepoUploadBlobRoute } from '../xrpc/routes/RepoUploadBlobRoute.js';
import { DefaultAtXrpcServer } from '../xrpc/AtXrpcServer.js';

const DID = 'did:plc:linked0000000000000000000';
const HANDLE = 'linked.bsky.example';
const ACCOUNT_ID = 'https://pods.test/linked';
const LINKED_MESSAGE = 'Linked accounts are no longer supported; migrate the account into this server';

const EXTERNAL_BINDING = {
  canonicalAccountId: ACCOUNT_ID,
  webId: ACCOUNT_ID,
  atprotoDid: DID,
  atprotoHandle: HANDLE,
  atprotoPdsEndpoint: 'https://pds.elsewhere.example',
  atprotoSource: 'external',
  atprotoManaged: false,
  status: 'active',
} as unknown as IdentityBinding;

const AUTH: AtSessionContext = {
  canonicalAccountId: ACCOUNT_ID,
  did: DID,
  handle: HANDLE,
  scope: 'full',
  tokenId: 'local-jti',
};

function identityRepo(binding: IdentityBinding | null = EXTERNAL_BINDING) {
  return {
    getByAtprotoDid: vi.fn().mockResolvedValue(binding),
    getByAtprotoHandle: vi.fn().mockResolvedValue(binding),
    getByCanonicalAccountId: vi.fn().mockResolvedValue(binding),
  } as unknown as IdentityBindingRepository;
}

function handleResolver(): HandleResolutionReader {
  return {
    resolveHandle: vi.fn().mockResolvedValue(DID),
    resolveRepoInput: vi.fn().mockResolvedValue({ did: DID }),
  } as unknown as HandleResolutionReader;
}

function writeGateway() {
  return {
    createRecord: vi.fn(),
    putRecord: vi.fn(),
    deleteRecord: vi.fn(),
  } as unknown as AtWriteGateway & {
    createRecord: ReturnType<typeof vi.fn>;
    putRecord: ReturnType<typeof vi.fn>;
    deleteRecord: ReturnType<typeof vi.fn>;
  };
}

/** Local stores that would answer if the external check were skipped. */
function podRepo() {
  return {
    getHead: vi.fn().mockResolvedValue({ did: DID, cid: 'bafyroot', dataCid: 'bafydata', rev: '3' }),
    describeRepo: vi.fn().mockResolvedValue({ did: DID, rev: '3', collections: [] }),
    getRepo: vi.fn(),
  } as unknown as PodRepoClient & Record<string, ReturnType<typeof vi.fn>>;
}

const revLookup: RepoRevLookup = { getCurrentRev: vi.fn().mockResolvedValue('3') };

function recordReader() {
  return {
    getRecord: vi.fn().mockResolvedValue({ uri: `at://${DID}/app.bsky.feed.post/abc`, cid: 'bafy', value: {} }),
    listRecords: vi.fn().mockResolvedValue({ records: [], cursor: undefined }),
  } as unknown as AtRecordReader & {
    getRecord: ReturnType<typeof vi.fn>;
    listRecords: ReturnType<typeof vi.fn>;
  };
}

async function expectXrpcError(promise: Promise<unknown>, status: number, error: string, message?: string) {
  const caught = await promise.then(
    () => {
      throw new Error('expected the call to be refused');
    },
    (err: unknown) => err
  );
  expect(caught).toBeInstanceOf(XrpcError);
  const xrpc = caught as XrpcError;
  expect(xrpc.status).toBe(status);
  expect(xrpc.error).toBe(error);
  if (message) expect(xrpc.message).toBe(message);
}

describe('isExternalAtprotoBinding', () => {
  it('recognises bindings that still point at an outside PDS', () => {
    expect(isExternalAtprotoBinding({ atprotoSource: 'external', atprotoManaged: false })).toBe(true);
    expect(isExternalAtprotoBinding({ atprotoSource: 'external', atprotoManaged: true })).toBe(true);
    expect(isExternalAtprotoBinding({ atprotoSource: 'local', atprotoManaged: false })).toBe(true);
    expect(isExternalAtprotoBinding({ atprotoSource: 'local', atprotoManaged: true })).toBe(false);
    expect(isExternalAtprotoBinding(null)).toBe(false);
  });
});

describe('writes for a still-external binding are refused', () => {
  it('createRecord refuses and never writes locally', async () => {
    const gateway = writeGateway();
    const route = new RepoCreateRecordRoute(gateway, identityRepo());
    await expectXrpcError(
      route.handle({ repo: DID, collection: 'app.bsky.feed.post', record: { text: 'hi' } }, AUTH),
      400,
      'InvalidRequest',
      LINKED_MESSAGE
    );
    expect(gateway.createRecord).not.toHaveBeenCalled();
  });

  it('putRecord refuses and never writes locally', async () => {
    const gateway = writeGateway();
    const route = new RepoPutRecordRoute(gateway, identityRepo());
    await expectXrpcError(
      route.handle({ repo: DID, collection: 'app.bsky.actor.profile', rkey: 'self', record: {} }, AUTH),
      400,
      'InvalidRequest',
      LINKED_MESSAGE
    );
    expect(gateway.putRecord).not.toHaveBeenCalled();
  });

  it('deleteRecord refuses and never writes locally', async () => {
    const gateway = writeGateway();
    const route = new RepoDeleteRecordRoute(gateway, identityRepo());
    await expectXrpcError(
      route.handle({ repo: DID, collection: 'app.bsky.feed.post', rkey: 'abc' }, AUTH),
      400,
      'InvalidRequest',
      LINKED_MESSAGE
    );
    expect(gateway.deleteRecord).not.toHaveBeenCalled();
  });

  it('uploadBlob refuses through the server wiring', async () => {
    const putTemporary = vi.fn();
    const route = new RepoUploadBlobRoute({
      blobLifecycle: { putTemporary } as unknown as AtBlobLifecycle,
      maxBytes: 1024,
      rejectLocationMetadata: true,
      isExternalAccount: async () => true,
    });
    await expectXrpcError(route.handle(Readable.from([Buffer.from('x')]), 'image/png', AUTH), 400, 'InvalidRequest', LINKED_MESSAGE);
    expect(putTemporary).not.toHaveBeenCalled();
  });

  it('local bindings still write through the local gateway', async () => {
    const gateway = writeGateway();
    gateway.createRecord.mockResolvedValue({ uri: `at://${DID}/app.bsky.feed.post/abc`, cid: 'bafy' });
    const local = { ...EXTERNAL_BINDING, atprotoSource: 'local', atprotoManaged: true } as IdentityBinding;
    const route = new RepoCreateRecordRoute(gateway, identityRepo(local));
    const result = await route.handle(
      { repo: DID, collection: 'app.bsky.feed.post', record: { text: 'hi' } },
      AUTH
    );
    expect(gateway.createRecord).toHaveBeenCalledOnce();
    expect(result.body).toEqual({ uri: `at://${DID}/app.bsky.feed.post/abc`, cid: 'bafy' });
  });
});

describe('reads for a still-external binding answer as a repo not hosted here', () => {
  it('getRecord', async () => {
    const reader = recordReader();
    const route = new RepoGetRecordRoute(reader, handleResolver(), revLookup, identityRepo());
    await expectXrpcError(route.handle(DID, 'app.bsky.feed.post', 'abc'), 404, 'RepoNotFound');
    expect(reader.getRecord).not.toHaveBeenCalled();
  });

  it('listRecords', async () => {
    const reader = recordReader();
    const route = new RepoListRecordsRoute(reader, handleResolver(), revLookup, identityRepo());
    await expectXrpcError(route.handle(DID, 'app.bsky.feed.post'), 404, 'RepoNotFound');
    expect(reader.listRecords).not.toHaveBeenCalled();
  });

  it('describeRepo', async () => {
    const repo = podRepo();
    const route = new RepoDescribeRepoRoute(repo, handleResolver(), identityRepo());
    await expectXrpcError(route.handle(DID), 404, 'RepoNotFound');
    expect(repo.describeRepo).not.toHaveBeenCalled();
  });

  it('sync.getRepo', async () => {
    const repo = podRepo();
    const route = new SyncGetRepoRoute({
      podRepo: repo,
      handleResolutionReader: handleResolver(),
      identityRepo: identityRepo(),
    });
    await expectXrpcError(route.handle(DID), 404, 'RepoNotFound');
    expect(repo.getRepo).not.toHaveBeenCalled();
  });

  it('sync.getLatestCommit', async () => {
    const repo = podRepo();
    const route = new SyncGetLatestCommitRoute(repo, handleResolver(), identityRepo());
    await expectXrpcError(route.handle(DID), 404, 'RepoNotFound');
    expect(repo.getHead).not.toHaveBeenCalled();
  });
});

describe('the XRPC server takes no external gateways', () => {
  it('constructs with only local dependencies', () => {
    expect(
      () =>
        new DefaultAtXrpcServer({
          podRepo: podRepo(),
          recordReader: recordReader(),
          handleResolutionReader: handleResolver(),
          firehoseSubscriptions: {} as never,
          identityRepo: identityRepo(),
        })
    ).not.toThrow();
  });
});

describe('sessions for a still-external binding are refused', () => {
  const externalAccount: ResolvedAtAccount = {
    canonicalAccountId: ACCOUNT_ID,
    webId: ACCOUNT_ID,
    did: DID,
    handle: HANDLE,
    status: 'active',
    atprotoManaged: false,
    atprotoSource: 'external',
    atprotoPdsUrl: 'https://pds.elsewhere.example',
  };

  function tokenService() {
    return {
      mintSessionPair: vi.fn(),
      rotateRefreshSession: vi.fn(),
      mintAccessToken: vi.fn(),
      mintRefreshToken: vi.fn(),
      verifyAccessToken: vi.fn(),
      verifyRefreshToken: vi.fn().mockResolvedValue({ ...AUTH, tokenId: 'refresh-jti' }),
      revokeRefreshToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as AtSessionTokenService & Record<string, ReturnType<typeof vi.fn>>;
  }

  const resolver: AtAccountResolver = {
    resolveByIdentifier: vi.fn().mockResolvedValue(externalAccount),
  };

  it('createSession refuses with a clear error once the password checks out', async () => {
    const tokens = tokenService();
    const verifier: AtPasswordVerifier = { verify: vi.fn().mockResolvedValue('full') };
    const service = new DefaultAtSessionService(resolver, verifier, tokens);
    await expectXrpcError(service.createSession(HANDLE, 'pod-password'), 400, 'InvalidRequest', LINKED_MESSAGE);
    expect(tokens.mintSessionPair).not.toHaveBeenCalled();
  });

  it('createSession with a wrong password stays the generic auth failure', async () => {
    const tokens = tokenService();
    const verifier: AtPasswordVerifier = { verify: vi.fn().mockRejectedValue(new Error('bad password')) };
    const service = new DefaultAtSessionService(resolver, verifier, tokens);
    await expectXrpcError(
      service.createSession(HANDLE, 'wrong'),
      401,
      'AuthRequired',
      'Invalid identifier or password'
    );
    expect(tokens.mintSessionPair).not.toHaveBeenCalled();
  });

  it('refreshSession refuses, revokes the leftover refresh token and never rotates', async () => {
    const tokens = tokenService();
    const verifier: AtPasswordVerifier = { verify: vi.fn() };
    const service = new DefaultAtSessionService(resolver, verifier, tokens);
    await expectXrpcError(service.refreshSession('refresh.jwt'), 400, 'ExpiredToken', LINKED_MESSAGE);
    expect(tokens.revokeRefreshToken).toHaveBeenCalledWith('refresh-jti');
    expect(tokens.rotateRefreshSession).not.toHaveBeenCalled();
  });

  it('a binding marked external by source alone is refused too', async () => {
    const tokens = tokenService();
    const verifier: AtPasswordVerifier = { verify: vi.fn().mockResolvedValue('full') };
    const sourceOnly: AtAccountResolver = {
      resolveByIdentifier: vi.fn().mockResolvedValue({ ...externalAccount, atprotoManaged: true }),
    };
    const service = new DefaultAtSessionService(sourceOnly, verifier, tokens);
    await expectXrpcError(service.createSession(HANDLE, 'pod-password'), 400, 'InvalidRequest', LINKED_MESSAGE);
    expect(tokens.mintSessionPair).not.toHaveBeenCalled();
  });
});
