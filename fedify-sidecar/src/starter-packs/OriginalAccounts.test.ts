import { describe, expect, it, vi } from 'vitest';
import { OriginalAccounts } from './OriginalAccounts.js';

const NATIVE = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const COPY = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const BOB = 'https://masto.example/users/bob';
const LABEL = { src: COPY, val: 'bridged-from-bridgy-fed-activitypub' };
const ASKS = { interactionPolicy: { canFeature: { automaticApproval: ['https://www.w3.org/ns/activitystreams#Public'] } } };

function setup({ alsoKnownAs = [`at://bob.masto.example.ap.brid.gy`, BOB], profile = {}, actor = {}, keeps = COPY as string | null, shown = true }: {
  alsoKnownAs?: string[]; profile?: object; actor?: object; keeps?: string | null; shown?: boolean;
} = {}) {
  const appView = vi.fn(async (_method: string, params: Record<string, string | string[]>) => ({
    profiles: (params['actors'] as string[]).flatMap((did) => (did !== COPY
      ? [{ did, handle: 'someone.bsky.social' }]
      : shown ? [{ did, handle: 'bob.masto.example.ap.brid.gy', ...profile }] : [])),
  }));
  const document = { id: BOB, type: 'Person', ...ASKS, ...actor };
  const readActor = vi.fn(async (url: string) => (url === BOB || url === 'https://masto.example/@bob' ? document : null));
  const resolve = vi.fn(async (url: string) => ({ did: url === document.id ? keeps : null, transient: false }));
  const resolveDocument = vi.fn(async (_did: string) => ({ didDocument: { alsoKnownAs } as Record<string, unknown> }));
  return { accounts: new OriginalAccounts({ appView, readActor, resolveDocument, bridged: { resolve } }), appView, readActor, resolve, resolveDocument };
}

describe('the person behind a bridged account', () => {
  it('is the ATProto account a bridged address names, without asking anyone', async () => {
    const { accounts, appView } = setup();
    expect(await accounts.originals([`https://bsky.brid.gy/ap/${NATIVE}`, BOB])).toEqual(new Map([[`https://bsky.brid.gy/ap/${NATIVE}`, NATIVE]]));
    expect(appView).not.toHaveBeenCalled();
  });

  it('is the fediverse actor behind an account the bridge keeps; other accounts are not looked into', async () => {
    const { accounts, resolveDocument } = setup();
    expect(await accounts.lookup([NATIVE, COPY])).toEqual({ originals: new Map([[COPY, BOB]]), copies: new Map(), members: new Map([[COPY, BOB]]), unknown: [] });
    expect(resolveDocument.mock.calls.every(([did]) => did === COPY)).toBe(true);
  });

  it('is found by the account\'s website when its DID document names no actor, also under a handle of its own', async () => {
    // As real bridged accounts are: an older one, and one whose website is the profile page.
    for (const website of [BOB, 'https://masto.example/@bob']) {
      const { accounts } = setup({ alsoKnownAs: ['at://bob.example'], profile: { handle: 'bob.example', labels: [LABEL], website } });
      expect(await accounts.originals([COPY])).toEqual(new Map([[COPY, BOB]]));
    }
  });

  it('is never taken from an account that only claims it', async () => {
    expect(await setup({ keeps: null }).accounts.originals([COPY])).toEqual(new Map());
    expect(await setup({ keeps: NATIVE }).accounts.originals([COPY])).toEqual(new Map());
    // An address on another server than the one that answered.
    expect(await setup({ actor: { id: 'https://victim.example/users/bob' } }).accounts.originals([COPY])).toEqual(new Map());
  });

  it('leaves accounts as they are when they cannot be looked up', async () => {
    const down = setup();
    down.appView.mockRejectedValue(new Error('down'));
    expect(await down.accounts.lookup([COPY])).toEqual({ originals: new Map(), copies: new Map(), members: new Map(), unknown: [COPY] });
    const bridge = setup();
    bridge.resolve.mockResolvedValue({ did: null, transient: true });
    expect(await bridge.accounts.lookup([COPY])).toEqual({ originals: new Map(), copies: new Map(), members: new Map(), unknown: [COPY] });
  });
});

describe('who a pack names', () => {
  const silent = { interactionPolicy: undefined };

  it('asks at their own server when it answers pack requests, or their profile says no', async () => {
    for (const actor of [{}, { ...silent, discoverable: false }, { ...silent, indexable: false }]) {
      const { accounts } = setup({ actor });
      expect((await accounts.lookup([COPY])).members).toEqual(new Map([[COPY, BOB]]));
      expect(await accounts.lookup([BOB])).toMatchObject({ copies: new Map([[BOB, COPY]]), members: new Map() });
    }
  });

  it('names the bridged account when their server never answers, by either address', async () => {
    const { accounts } = setup({ actor: silent });
    expect(await accounts.lookup([COPY])).toEqual({ originals: new Map([[COPY, BOB]]), copies: new Map(), members: new Map(), unknown: [] });
    expect(await accounts.lookup([BOB])).toEqual({ originals: new Map(), copies: new Map([[BOB, COPY]]), members: new Map([[BOB, COPY]]), unknown: [] });
  });

  it('leaves someone who is not bridged, or no longer, as given', async () => {
    expect((await setup({ actor: silent, keeps: null }).accounts.lookup([BOB])).members).toEqual(new Map());
    expect((await setup({ actor: silent, shown: false }).accounts.lookup([BOB])).members).toEqual(new Map());
  });
});
