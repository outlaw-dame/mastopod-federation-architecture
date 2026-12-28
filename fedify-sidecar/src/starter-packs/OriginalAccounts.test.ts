import { describe, expect, it, vi } from 'vitest';
import { BridgedActorDidResolver } from '../at-adapter/starterpacks/BridgedActorDidResolver.js';
import { OriginalAccounts } from './OriginalAccounts.js';

const NATIVE = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const COPY = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const BOB = 'https://masto.example/users/bob';

function setup({ actor = BOB, handle = 'bob.masto.example.ap.brid.gy', pds = 'https://atproto.brid.gy', resolvesTo = COPY, username = 'bob' as string | null } = {}) {
  const redis = new Map<string, string>();
  const resolveDocument = vi.fn(async (_did: string) => ({
    didDocument: { alsoKnownAs: [`at://${handle}`, actor] } as Record<string, unknown>,
    handle,
    pdsEndpoint: pds,
  }));
  const appView = vi.fn(async (_method: string, params: Record<string, string | string[]>) => ({
    profiles: (params['actors'] as string[]).map((did) => ({ did, handle: did === COPY ? handle : 'someone.bsky.social' })),
  }));
  const usernameOf = vi.fn(async () => username);
  const bridged = new BridgedActorDidResolver({
    redis: { get: async (key) => redis.get(key) ?? null, set: async (key, value) => { redis.set(key, value); } },
    resolveHandleToDid: async (asked) => (asked === handle ? resolvesTo : null),
    resolveDocument,
    usernameOf,
  });
  return { accounts: new OriginalAccounts({ appView, resolveDocument, bridged }), appView, resolveDocument, usernameOf };
}

describe('the person behind a bridged account', () => {
  it('is the ATProto account a bridged address names, without asking anyone', async () => {
    const { accounts, appView } = setup();
    expect(await accounts.originals([`https://bsky.brid.gy/ap/${NATIVE}`, BOB])).toEqual(new Map([[`https://bsky.brid.gy/ap/${NATIVE}`, NATIVE]]));
    expect(appView).not.toHaveBeenCalled();
  });

  it('is the fediverse actor behind a bridge handle; other accounts are not looked into', async () => {
    const { accounts, resolveDocument } = setup();
    expect(await accounts.lookup([NATIVE, COPY])).toEqual({ originals: new Map([[COPY, BOB]]), complete: true });
    expect(resolveDocument.mock.calls.every(([did]) => did === COPY)).toBe(true);
  });

  it('is found where the server numbers its actors, by the name the actor states', async () => {
    const numbered = 'https://masto.example/ap/users/115';
    const { accounts, usernameOf } = setup({ actor: numbered });
    expect(await accounts.originals([COPY])).toEqual(new Map([[COPY, numbered]]));
    expect(usernameOf).toHaveBeenCalledWith(numbered);
    expect(await setup({ actor: numbered, username: 'mallory' }).accounts.originals([COPY])).toEqual(new Map());
  });

  it('is never taken from an account that only claims it', async () => {
    // Not on the bridge's PDS, or the handle belongs to another account.
    expect(await setup({ pds: 'https://pds.example' }).accounts.originals([COPY])).toEqual(new Map());
    expect(await setup({ resolvesTo: NATIVE }).accounts.originals([COPY])).toEqual(new Map());
    // The bridge handle is another server's than the actor's.
    expect(await setup({ actor: 'https://victim.example/users/bob' }).accounts.originals([COPY])).toEqual(new Map());
  });

  it('leaves accounts as they are when they cannot be looked up', async () => {
    const { accounts, appView } = setup();
    appView.mockRejectedValue(new Error('down'));
    expect(await accounts.lookup([COPY])).toEqual({ originals: new Map(), complete: false });
  });
});
