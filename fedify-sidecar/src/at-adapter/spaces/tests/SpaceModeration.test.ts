import { describe, expect, it, vi } from 'vitest';
import { AtSpaceXrpc } from '../AtSpaceXrpc.js';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const READER_SPACE_AUTHORITY = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const SPACE = `at:space/${READER_SPACE_AUTHORITY}/com.example.group/self`;
const SESSION = { canonicalAccountId: 'acct', did: DID, handle: 'a.example', scope: 'full' } as never;

function setup(opts: { authorityStatus?: string } = {}) {
  const spaceCall = vi.fn(async (_did: string, method: string, input: Record<string, unknown>) => {
    if (method === 'spaceApplyWrites') {
      return { commit: null, results: (input['writes'] as Array<Record<string, unknown>>).map((w) => ({ action: w['action'], uri: 'u', cid: 'c' })) };
    }
    if (method === 'spaceGetLatestCommit') return { commit: null };
    return {};
  });
  const bindings: Record<string, Record<string, unknown>> = {
    [DID]: { atprotoDid: DID, status: 'active' },
    [READER_SPACE_AUTHORITY]: { atprotoDid: READER_SPACE_AUTHORITY, status: opts.authorityStatus ?? 'active' },
  };
  const screened: string[] = [];
  const xrpc = new AtSpaceXrpc({
    podRepo: { spaceCall } as never,
    identityRepo: {
      getByCanonicalAccountId: async () => bindings[DID] as never,
      getByAtprotoDid: async (did: string) => (bindings[did] ?? null) as never,
    },
    credentials: { verifyRequest: async () => ({ space: SPACE, audience: DID, iss: READER_SPACE_AUTHORITY, jti: 'j' }) } as never,
    screenRecord: (record, uri) => {
      screened.push(uri);
      return JSON.stringify(record).includes('forbidden');
    },
  });
  return { xrpc, spaceCall, screened };
}

describe('moderation inside spaces', () => {
  it('runs the server’s content-term filter on records written into a space', async () => {
    const { xrpc, spaceCall, screened } = setup();
    const refused = await xrpc.handle(
      '/xrpc/com.atproto.space.createRecord',
      { repo: DID, space: SPACE, collection: 'com.example.note', record: { text: 'a forbidden word' } },
      SESSION,
    );
    expect(refused).toMatchObject({ status: 400, body: { error: 'InvalidRequest' } });
    expect(spaceCall).not.toHaveBeenCalledWith(DID, 'spaceApplyWrites', expect.anything());
    const batch = await xrpc.handle(
      '/xrpc/com.atproto.space.applyWrites',
      {
        repo: DID,
        space: SPACE,
        writes: [
          { $type: 'com.atproto.space.applyWrites#create', collection: 'com.example.note', value: { text: 'fine' } },
          { $type: 'com.atproto.space.applyWrites#update', collection: 'com.example.note', rkey: 'a', value: { text: 'forbidden' } },
        ],
      },
      SESSION,
    );
    expect(batch.status).toBe(400);
    const ok = await xrpc.handle(
      '/xrpc/com.atproto.space.createRecord',
      { repo: DID, space: SPACE, collection: 'com.example.note', rkey: 'k', record: { text: 'fine' } },
      SESSION,
    );
    expect(ok.status).toBe(200);
    expect(screened).toContain(`${SPACE}/${DID}/com.example.note/k`);
  });

  it('refuses credential reads of a space whose authority here is taken down', async () => {
    const headers = { 'accept-signature': 'sig1=("@status");tag="atproto-space-commit"' };
    const live = setup();
    expect((await live.xrpc.handleCredentialRead('/xrpc/com.atproto.space.getLatestCommit', { space: SPACE, repo: DID }, headers)).status).toBe(200);
    const down = setup({ authorityStatus: 'suspended' });
    expect(await down.xrpc.handleCredentialRead('/xrpc/com.atproto.space.getLatestCommit', { space: SPACE, repo: DID }, headers)).toMatchObject({
      status: 400,
      body: { error: 'RepoTakendown' },
    });
  });
});
