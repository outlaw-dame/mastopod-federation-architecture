import { writeSpaceMetaStar } from '@atproto/space';
import { describe, expect, it, vi } from 'vitest';
import { PodRepoError } from '../../repo/PodRepoClient.js';
import { AtSpaceXrpc } from '../AtSpaceXrpc.js';

// Moving a space with its authority (spaces step 4): com.atproto.space.exportSpaceMeta, importSpaceMeta and importRepo,
// passed to the Pod's repository (activity-pods lib/atproto-repo) as STAR archives.

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const ACCOUNT = 'http://localhost:3000/alice';
const AUTHORITY = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const OWN = `at:space/${DID}/com.example.group/self`;
const THEIRS = `at:space/${AUTHORITY}/com.example.group/club`;
const FULL = { canonicalAccountId: ACCOUNT, did: DID, handle: 'alice.example.org', scope: 'full' } as never;
const APP_PASSWORD = { canonicalAccountId: ACCOUNT, did: DID, handle: 'alice.example.org', scope: 'app_password_restricted' } as never;
const STAR = 'application/vnd.dasl.star';

function setup(opts: { status?: string; space?: string } = {}) {
  const binding = { atprotoDid: DID, status: opts.status ?? 'active' };
  const commit = { ver: 1, repo: DID, space: opts.space ?? OWN, rev: '3l3qo2vutsw2b', data: 'AAEC' };
  const podRepo = {
    spaceCall: vi.fn(async () => ({})),
    spaceGetRepo: vi.fn(),
    spaceExportMeta: vi.fn(async () => Buffer.from('meta-star')),
    spaceImport: vi.fn(async (_did: string, method: string) =>
      method === 'spaceImportMeta' ? { space: OWN } : { space: commit.space, commit },
    ),
  };
  const authority = { recordOwnCommit: vi.fn(async () => undefined) };
  const notifier = { notify: vi.fn(async () => 'sent' as const) };
  const xrpc = new AtSpaceXrpc({
    podRepo: podRepo as never,
    identityRepo: { getByCanonicalAccountId: async () => binding as never, getByAtprotoDid: async () => binding as never },
    notifier,
    authority: authority as never,
  });
  return { xrpc, podRepo, authority, notifier, commit };
}

describe('moving a space with its authority', () => {
  it('exports the settings of a space the account governs, with full access only', async () => {
    const { xrpc, podRepo } = setup();
    const exported = await xrpc.handle('/xrpc/com.atproto.space.exportSpaceMeta', { space: OWN }, FULL);
    expect(exported).toMatchObject({ status: 200, headers: { 'content-type': STAR }, body: Buffer.from('meta-star') });
    expect(podRepo.spaceExportMeta).toHaveBeenCalledWith(DID, { space: OWN });

    expect(await xrpc.handle('/xrpc/com.atproto.space.exportSpaceMeta', { space: THEIRS }, FULL)).toMatchObject({
      status: 400,
      body: { error: 'NotAuthorized' },
    });
    expect(await xrpc.handle('/xrpc/com.atproto.space.exportSpaceMeta', { space: OWN }, APP_PASSWORD)).toMatchObject({
      status: 403,
      body: { error: 'InvalidToken' },
    });
    expect(podRepo.spaceExportMeta).toHaveBeenCalledTimes(1);
  });

  it('imports settings and then the repo of an own space; the writer set hears of the new commit', async () => {
    const { xrpc, podRepo, authority, notifier, commit } = setup({ status: 'deactivated' });
    // A migrating account is still deactivated while its data comes in.
    const meta = await xrpc.handleImport('/xrpc/com.atproto.space.importSpaceMeta', Buffer.from('m'), STAR, FULL);
    expect(meta).toMatchObject({ status: 200, body: {} });
    expect(podRepo.spaceImport).toHaveBeenCalledWith(DID, 'spaceImportMeta', Buffer.from('m'));

    const repo = await xrpc.handleImport('/xrpc/com.atproto.space.importRepo', Buffer.from('r'), `${STAR}; x=1`, FULL);
    expect(repo).toMatchObject({ status: 200, body: {} });
    expect(authority.recordOwnCommit).toHaveBeenCalledWith(DID, commit);
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('a repo in someone else’s space tells that space’s host, as after a write', async () => {
    const { xrpc, authority, notifier, commit } = setup({ space: THEIRS });
    await xrpc.handleImport('/xrpc/com.atproto.space.importRepo', Buffer.from('r'), STAR, FULL);
    expect(notifier.notify).toHaveBeenCalledWith(
      { space: THEIRS, repo: DID, repoRev: commit.rev, data: commit.data },
      ACCOUNT,
    );
    expect(authority.recordOwnCommit).not.toHaveBeenCalled();
  });

  it('refuses app passwords, other bodies, empty archives, taken-down accounts and the Pod’s refusals', async () => {
    const { xrpc, podRepo } = setup();
    const route = '/xrpc/com.atproto.space.importRepo';
    expect(await xrpc.handleImport(route, Buffer.from('r'), STAR, APP_PASSWORD)).toMatchObject({ status: 403 });
    expect(await xrpc.handleImport(route, Buffer.from('{}'), 'application/json', FULL)).toMatchObject({ status: 415 });
    expect(await xrpc.handleImport(route, Buffer.alloc(0), STAR, FULL)).toMatchObject({ status: 400 });
    expect(await xrpc.handleImport('/xrpc/com.atproto.space.nope', Buffer.from('r'), STAR, FULL)).toMatchObject({
      status: 404,
    });
    expect(podRepo.spaceImport).not.toHaveBeenCalled();

    podRepo.spaceImport.mockRejectedValueOnce(new PodRepoError(400, 'RepoMismatch', 'Repo does not match the authenticated account'));
    expect(await xrpc.handleImport(route, Buffer.from('r'), STAR, FULL)).toMatchObject({
      status: 400,
      body: { error: 'RepoMismatch' },
    });

    const suspended = setup({ status: 'suspended' });
    expect(await suspended.xrpc.handleImport(route, Buffer.from('r'), STAR, FULL)).toMatchObject({
      status: 400,
      body: { error: 'RepoTakendown' },
    });
    expect(suspended.podRepo.spaceImport).not.toHaveBeenCalled();
  });

  it('checks an app’s OAuth grants against the space the archive names', async () => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of writeSpaceMetaStar({
      space: OWN as never,
      policy: { $type: 'com.atproto.personalspace.policy' },
      policyState: [],
      writers: [],
    })) {
      chunks.push(chunk);
    }
    const meta = Buffer.concat(chunks);
    const oauth = (...scopes: string[]) =>
      ({ canonicalAccountId: ACCOUNT, did: DID, handle: 'a', scope: 'app_password_restricted', oauthScopes: ['atproto', ...scopes] }) as never;
    const { xrpc, podRepo } = setup();
    const createOnly = await xrpc.handleImport('/xrpc/com.atproto.space.importSpaceMeta', meta, STAR, oauth('space:com.example.group?manage=create'));
    expect(createOnly).toMatchObject({ status: 403, body: { error: 'ScopeMissingError' } });
    const manage = oauth('space:com.example.group?manage=create&manage=update');
    expect((await xrpc.handleImport('/xrpc/com.atproto.space.importSpaceMeta', meta, STAR, manage)).status).toBe(200);
    expect(podRepo.spaceImport).toHaveBeenCalledTimes(1);
    const broken = await xrpc.handleImport('/xrpc/com.atproto.space.importSpaceMeta', Buffer.from('not a star'), STAR, manage);
    expect(broken).toMatchObject({ status: 400, body: { error: 'InvalidSpaceMeta' } });
    expect((await xrpc.handle('/xrpc/com.atproto.space.exportSpaceMeta', { space: OWN }, oauth('space:com.example.group?action=read_self'))).status).toBe(200);
    expect((await xrpc.handle('/xrpc/com.atproto.space.exportSpaceMeta', { space: OWN }, oauth('transition:generic'))).status).toBe(403);
  });
});
