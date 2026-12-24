import { describe, expect, it } from 'vitest';
import { AtSpaceXrpc } from '../AtSpaceXrpc.js';
import { SpaceGrants, hasSpaceGrant } from '../SpaceGrants.js';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const AUTHORITY = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const GROUP = `at:space/${AUTHORITY}/com.example.group/self`;
const OWN = `at:space/${DID}/com.example.group/mine`;
const binding = { atprotoDid: DID, status: 'active' };

function oauth(...scopes: string[]) {
  return { canonicalAccountId: 'acct', did: DID, handle: 'a.example', scope: 'app_password_restricted', oauthScopes: ['atproto', ...scopes] } as never;
}

function xrpc() {
  const calls: string[] = [];
  const spaceCall = async (_did: string, method: string, input: Record<string, unknown>) => {
    calls.push(method);
    if (method === 'spaceGetRecord') throw Object.assign(new Error('x'), { status: 404, error: 'RecordNotFound' });
    if (method === 'spaceApplyWrites') {
      return { commit: null, results: (input['writes'] as Array<Record<string, unknown>>).map((w) => ({ action: w['action'], uri: 'u', cid: 'c' })) };
    }
    if (method === 'spaceCreate') return { space: OWN, commit: null };
    return {};
  };
  const authority = {
    owner: async (route: string) => ({ status: 200, headers: {}, body: { route } }),
    failure: () => ({ status: 500, headers: {}, body: {} }),
  };
  const handler = new AtSpaceXrpc({
    podRepo: { spaceCall, spaceGetRepo: async () => ({ rev: 'r', star: Buffer.alloc(0) }) } as never,
    identityRepo: { getByCanonicalAccountId: async () => binding as never, getByAtprotoDid: async () => binding as never },
    signDelegation: async () => ({ token: 't' }),
    authority: authority as never,
  });
  return { handler, calls };
}

const create = (space: string, collection = 'com.example.note') => ({ repo: DID, space, collection, record: { $type: collection } });

describe('space grants', () => {
  it('lets an OAuth grant write only the collections and spaces it names', async () => {
    const { handler, calls } = xrpc();
    const session = oauth(`space:com.example.group?authority=${AUTHORITY}&collection=com.example.note`);
    expect((await handler.handle('/xrpc/com.atproto.space.createRecord', create(GROUP), session)).status).toBe(200);
    const other = await handler.handle('/xrpc/com.atproto.space.createRecord', create(GROUP, 'com.example.photo'), session);
    expect(other).toMatchObject({ status: 403, body: { error: 'ScopeMissingError' } });
    // authority defaults to the account itself, so a grant for another authority does not reach its own spaces.
    expect((await handler.handle('/xrpc/com.atproto.space.createRecord', create(OWN), session)).status).toBe(403);
    expect(calls.filter((m) => m === 'spaceApplyWrites')).toHaveLength(1);
  });

  it('resolves authority=self to the account, and checks every write of applyWrites', async () => {
    const { handler } = xrpc();
    const session = oauth('space:com.example.group?collection=com.example.note&action=create');
    expect((await handler.handle('/xrpc/com.atproto.space.createRecord', create(OWN), session)).status).toBe(200);
    expect((await handler.handle('/xrpc/com.atproto.space.createRecord', create(GROUP), session)).status).toBe(403);
    const writes = await handler.handle(
      '/xrpc/com.atproto.space.applyWrites',
      {
        repo: DID,
        space: OWN,
        writes: [
          { $type: 'com.atproto.space.applyWrites#create', collection: 'com.example.note', value: {} },
          { $type: 'com.atproto.space.applyWrites#delete', collection: 'com.example.note', rkey: 'a' },
        ],
      },
      session,
    );
    expect(writes).toMatchObject({ status: 403, body: { error: 'ScopeMissingError' } });
  });

  it('gives a bare grant reads but no writes, and needs a whole-space read for a delegation token', async () => {
    const { handler } = xrpc();
    const readSelf = oauth(`space:com.example.group?authority=${AUTHORITY}&action=read_self`);
    expect((await handler.handle('/xrpc/com.atproto.space.getLatestCommit', { space: GROUP, repo: DID }, readSelf)).status).toBe(200);
    expect((await handler.handle('/xrpc/com.atproto.space.getDelegationToken', { space: GROUP }, readSelf)).status).toBe(403);
    const bare = oauth(`space:com.example.group?authority=${AUTHORITY}`);
    expect((await handler.handle('/xrpc/com.atproto.space.getDelegationToken', { space: GROUP }, bare)).status).toBe(200);
    expect((await handler.handle('/xrpc/com.atproto.space.createRecord', create(GROUP), bare)).status).toBe(403);
  });

  it('needs a grant for any space to list them unfiltered, and manage grants for the authority methods', async () => {
    const { handler } = xrpc();
    const one = oauth('space:com.example.group');
    expect((await handler.handle('/xrpc/com.atproto.space.listSpaces', {}, one)).status).toBe(403);
    expect((await handler.handle('/xrpc/com.atproto.space.listSpaces', { spaceType: 'com.example.group', spaceDid: DID }, one)).status).toBe(200);
    expect((await handler.handle('/xrpc/com.atproto.space.listSpaces', {}, oauth('space:*?authority=*'))).status).toBe(200);
    expect((await handler.handle('/xrpc/com.atproto.space.createSpace', { spaceType: 'com.example.group' }, one)).status).toBe(403);
    const manage = oauth('space:com.example.group?manage=create&manage=update');
    expect((await handler.handle('/xrpc/com.atproto.space.createSpace', { spaceType: 'com.example.group' }, manage)).status).toBe(200);
    expect((await handler.handle('/xrpc/com.atproto.space.updateSpace', { space: OWN }, manage)).status).toBe(200);
    expect((await handler.handle('/xrpc/com.atproto.space.deleteSpace', { space: OWN }, manage)).status).toBe(403);
  });

  it('refuses transition:generic and app passwords in spaces, and takes full password sessions', async () => {
    const { handler } = xrpc();
    expect((await handler.handle('/xrpc/com.atproto.space.listSpaces', { spaceDid: DID }, oauth('transition:generic'))).status).toBe(403);
    const appPassword = { canonicalAccountId: 'acct', did: DID, handle: 'a', scope: 'app_password_restricted' } as never;
    expect(await handler.handle('/xrpc/com.atproto.space.listSpaces', {}, appPassword)).toMatchObject({ status: 403, body: { error: 'InvalidToken' } });
    const full = { canonicalAccountId: 'acct', did: DID, handle: 'a', scope: 'full' } as never;
    expect((await handler.handle('/xrpc/com.atproto.space.createRecord', create(GROUP), full)).status).toBe(200);
  });

  it('only counts well-formed space grants, and never resolves self to another account', () => {
    expect(hasSpaceGrant(['atproto', 'space:'])).toBe(false);
    expect(hasSpaceGrant(['atproto', 'space:com.example.group'])).toBe(true);
    const grants = SpaceGrants.of(oauth('space:com.example.group?action=read'));
    expect(() => grants.assert({ authority: AUTHORITY, spaceType: 'com.example.group', skey: 'self' }, { action: 'read' })).toThrow();
    expect(() => grants.assert({ authority: DID, spaceType: 'com.example.group', skey: 'self' }, { action: 'read' })).not.toThrow();
  });
});
