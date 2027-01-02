/**
 * An account leaves a Pod for Bluesky's own server software (@atproto/pds), with the calls of Bluesky's guide
 * (https://github.com/bluesky-social/pds/blob/main/ACCOUNT_MIGRATION.md), which tools like goat make too. Run by
 * .github/workflows/move-out-live.yml:
 *
 *   npm ci --prefix fedify-sidecar && npm ci --prefix fedify-sidecar/interop/at-move
 *   cd fedify-sidecar && npx vitest run --config interop/at-move/vitest.config.ts
 *
 * The new server and the identity directory run in this process, with nothing outside it. The directory checks every
 * change with Bluesky's own rules (@did-plc/lib). ActivityPods' part (the mailed code, what it signs, turning the
 * account off) is tested in activity-pods (tests/atproto-plc-recovery-key.test.ts); here it is played.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Secp256k1Keypair } from '@atproto/crypto';
import { cidForLex } from '@atproto/lex-cbor';
import * as plc from '@did-plc/lib';
import { AtBlobLifecycle, MemoryBlobLifecycleIndex } from '../../src/at-adapter/blob/AtBlobLifecycle.js';
import { DefaultAtBlobStore } from '../../src/at-adapter/blob/AtBlobStore.js';
import { AtAccountServerXrpc } from '../../src/at-adapter/identity/AtAccountServerXrpc.js';
import { AtPlcIdentityXrpc } from '../../src/at-adapter/identity/AtPlcIdentityXrpc.js';
import { buildPodRepoHarness, TEST_PASSWORD, type PodRepoHarness } from '../../src/at-adapter/tests/support/podRepoHarness.js';

const HERE = 'https://pod.old.test';
const NEW_HOST = 'pds.new.test';
const CODE = 'AAAAA-BBBBB';

/** A directory of identities in memory, as strict as the real one. */
function directory() {
  const logs = new Map<string, any[]>();
  const server = http.createServer(async (request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    try {
      const [, did = '', ...view] = decodeURIComponent(request.url ?? '').split('/');
      const log = logs.get(did) ?? [];
      if (request.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const operation = JSON.parse(Buffer.concat(chunks).toString());
        const now = new Date();
        await plc.assureValidNextOp(did, log, operation, now);
        logs.set(did, [...log, { did, operation, cid: await cidForLex(operation), nullified: false, createdAt: now }]);
        return send(200, {});
      }
      const last = log.at(-1);
      if (!last) return send(404, { message: 'DID not registered' });
      const what = view.join('/');
      if (what === 'log/last') return send(200, last.operation);
      const data = plc.opToData(did, last.operation)!;
      return send(200, what === 'data' ? data : await plc.formatDidDoc(data));
    } catch (error) {
      return send(400, { message: (error as Error).message });
    }
  });
  return { server, logs };
}
const listen = (server: http.Server) =>
  new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });

const plcServer = directory();
const rotation = await Secp256k1Keypair.create();
let plcClient: plc.Client;
let pds: any;
let newUrl = '';
let dataDir = '';
let harness: PodRepoHarness;
let oldUrl = '';
let did = '';
let blobs: AtBlobLifecycle;

beforeAll(async () => {
  const plcUrl = await listen(plcServer.server);
  plcClient = new plc.Client(plcUrl);

  // Bluesky's own server, where the account goes. Like bsky.social, it recommends two rotation keys.
  dataDir = await mkdtemp(path.join(tmpdir(), 'move-out-'));
  const { PDS, envToCfg, envToSecrets } = await import('@atproto/pds' as string);
  const hex = () => randomBytes(32).toString('hex');
  const env = {
    hostname: NEW_HOST,
    port: 0,
    devMode: true,
    disableSsrfProtection: true,
    inviteRequired: false,
    dataDirectory: dataDir,
    blobstoreDiskLocation: path.join(dataDir, 'blobs'),
    didPlcUrl: plcUrl,
    serviceHandleDomains: ['.new.test'],
    recoveryDidKey: (await Secp256k1Keypair.create()).did(),
    crawlers: [],
    jwtSecret: hex(),
    dpopSecret: hex(),
    adminPassword: hex(),
    plcRotationKeyK256PrivateKeyHex: hex(),
  };
  pds = await PDS.create(envToCfg(env), envToSecrets(env));
  await pds.start();
  newUrl = `http://127.0.0.1:${(pds.server.address() as AddressInfo).port}`;

  // The account at its Pod: its identity first, then its repository, whose key the identity then names.
  did = await plcClient.createDid({
    signingKey: rotation.did(),
    handle: 'alice.old.test',
    pds: HERE,
    rotationKeys: [rotation.did()],
    signer: rotation,
  });
  const store = new DefaultAtBlobStore();
  blobs = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex());
  let codeSent = false;
  harness = await buildPodRepoHarness({
    binding: { atprotoDid: did, atprotoHandle: 'alice.old.test', atprotoPdsEndpoint: HERE },
    xrpc: ({ identityRepo }) => ({
      blobStore: store,
      blobLifecycle: blobs,
      accountStatus: async (who: string) => (await identityRepo.getByAtprotoDid(who))?.status ?? null,
    }),
    bridge: ({ identityRepo, shard }) => {
      let status: 'active' | 'deactivated' = 'active';
      const pod = {
        call: async (method: string, { token, rotationKeys, alsoKnownAs, verificationMethods, services }: any) => {
          if (method === 'request-signature') codeSent = true;
          if (method === 'sign') {
            if (!codeSent || token !== CODE) return { status: 400, body: { type: 'InvalidToken', message: 'Token is invalid' } };
            const last = plcServer.logs.get(did)!.at(-1);
            const { sig: _sig, ...current } = last.operation;
            const operation = await plc.addSignature(
              { ...current, rotationKeys, alsoKnownAs, verificationMethods, services, prev: last.cid.toString() },
              rotation,
            );
            return { status: 200, body: { operation } };
          }
          if (method === 'activate' || method === 'deactivate') {
            status = method === 'activate' ? 'active' : 'deactivated';
            shard.setStatus(did, status === 'active' ? undefined : status);
          }
          return { status: 200, body: {} };
        },
      };
      return {
        plcIdentity: new AtPlcIdentityXrpc({ pod }),
        accountServer: new AtAccountServerXrpc({
          pod,
          identityRepo,
          blobs,
          signServiceAuth: async ({ aud, lxm, exp }) => {
            const iat = Math.floor(Date.now() / 1000);
            const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
            const input = `${part({ typ: 'JWT', alg: 'ES256K' })}.${part({
              iat, iss: did, aud, lxm, exp: exp ?? iat + 60, jti: randomBytes(16).toString('hex'),
            })}`;
            return { token: `${input}.${Buffer.from(await shard.sign(did, Buffer.from(input))).toString('base64url')}` };
          },
          syncAccount: async () => {
            await identityRepo.update({ ...(await identityRepo.getByAtprotoDid(did))!, status });
          },
        }),
      };
    },
  });
  await plcClient.updateAtprotoSigningKey(did, rotation, harness.shard.didKeyOf(did));
  oldUrl = await harness.app.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await harness?.close();
  await pds?.destroy();
  plcServer.server.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** One XRPC call; anything but 200 fails the test with the server's own words. */
const client = (base: string) => {
  let bearer = '';
  const call = async (nsid: string, { query, json, body, type, auth, post = json !== undefined || body !== undefined }: {
    query?: Record<string, string>; json?: object; body?: Uint8Array; type?: string; auth?: string; post?: boolean;
  } = {}) => {
    const sent = body ?? (json && JSON.stringify(json));
    const token = auth ?? bearer;
    const response = await fetch(`${base}/xrpc/${nsid}${query ? `?${new URLSearchParams(query)}` : ''}`, {
      method: post ? 'POST' : 'GET',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(sent ? { 'content-type': type ?? 'application/json' } : {}),
      },
      ...(sent ? { body: sent } : {}),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (response.status !== 200) throw new Error(`${nsid}: ${response.status} ${bytes.toString()}`);
    const isJson = response.headers.get('content-type')?.startsWith('application/json');
    return { bytes, type: response.headers.get('content-type') ?? '', body: isJson && bytes.length ? JSON.parse(bytes.toString()) : {} };
  };
  return { call, signIn: (token: string) => { bearer = token; } };
};

test('an account leaves for Bluesky’s own server with the calls of Bluesky’s guide', async () => {
  const before = client(oldUrl);
  const after = client(newUrl);
  const stranger = client(oldUrl);

  const signedIn = (await before.call('com.atproto.server.createSession', {
    json: { identifier: 'alice.old.test', password: TEST_PASSWORD },
  })).body;
  before.signIn(signedIn.accessJwt);

  // What the account has: two posts, one with a picture.
  const picture = Buffer.from('a picture, as far as this test cares');
  const { blob } = (await before.call('com.atproto.repo.uploadBlob', { body: picture, type: 'image/png' })).body;
  const write = (text: string, extra: object = {}) =>
    before.call('com.atproto.repo.createRecord', {
      json: {
        repo: did,
        collection: 'app.bsky.feed.post',
        record: { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString(), ...extra },
      },
    });
  await write('hello from the Pod');
  // The harness writes records without the blob side of a commit, so the record with the picture is linked by hand.
  await harness.podRepo.applyWrites({
    did,
    idempotencyKey: 'picture',
    writes: [{
      action: 'create', collection: 'app.bsky.feed.post', rkey: '3laaaaaaaaa2a',
      value: {
        $type: 'app.bsky.feed.post', text: 'with a picture', createdAt: new Date().toISOString(),
        embed: { $type: 'app.bsky.embed.images', images: [{ image: blob, alt: 'a picture' }] },
      },
    }],
  } as never);
  await blobs.linkImported(did, [{ cid: blob.ref.$link, recordUris: [`at://${did}/app.bsky.feed.post/3laaaaaaaaa2a`] }]);

  // 1. Create the account at the new server.
  const { did: newServer } = (await after.call('com.atproto.server.describeServer')).body;
  const { token } = (await before.call('com.atproto.server.getServiceAuth', {
    query: { aud: newServer, lxm: 'com.atproto.server.createAccount' },
  })).body;
  const created = (await after.call('com.atproto.server.createAccount', {
    auth: token,
    json: { did, handle: 'alice.new.test', email: 'alice@new.test', password: 'not-a-real-password' },
  })).body;
  expect(created.did).toBe(did);
  after.signIn(created.accessJwt);

  // 2. Take the data along.
  const car = await before.call('com.atproto.sync.getRepo', { query: { did } });
  await after.call('com.atproto.repo.importRepo', { body: car.bytes, type: 'application/vnd.ipld.car' });
  const { cids } = (await before.call('com.atproto.sync.listBlobs', { query: { did } })).body;
  expect(cids).toEqual([blob.ref.$link]);
  for (const cid of cids) {
    const got = await before.call('com.atproto.sync.getBlob', { query: { did, cid } });
    await after.call('com.atproto.repo.uploadBlob', { body: got.bytes, type: got.type });
  }
  expect((await after.call('com.atproto.server.checkAccountStatus')).body).toMatchObject({
    activated: false, validDid: false, expectedBlobs: 1, importedBlobs: 1,
  });

  // 3. Change the identity, with the code mailed by the old server.
  const recommended = (await after.call('com.atproto.identity.getRecommendedDidCredentials')).body;
  expect(recommended.rotationKeys).toHaveLength(2);
  await before.call('com.atproto.identity.requestPlcOperationSignature', { post: true });
  const { operation } = (await before.call('com.atproto.identity.signPlcOperation', {
    json: { token: CODE, ...recommended },
  })).body;
  await after.call('com.atproto.identity.submitPlcOperation', { json: { operation } });

  // 4. On there, off here.
  await after.call('com.atproto.server.activateAccount', { post: true });
  await before.call('com.atproto.server.deactivateAccount', { json: {} });

  const data = await plcClient.getDocumentData(did);
  expect(data.services.atproto_pds.endpoint).toBe(`https://${NEW_HOST}`);
  expect(data.alsoKnownAs).toEqual(['at://alice.new.test']);
  expect(data.rotationKeys).toEqual(recommended.rotationKeys);
  const { records } = (await client(newUrl).call('com.atproto.repo.listRecords', {
    query: { repo: did, collection: 'app.bsky.feed.post' },
  })).body;
  expect(records.map(({ value }: any) => value.text).sort()).toEqual(['hello from the Pod', 'with a picture']);
  expect((await client(newUrl).call('com.atproto.sync.getBlob', { query: { did, cid: blob.ref.$link } })).bytes).toEqual(picture);
  expect((await client(newUrl).call('com.atproto.sync.getRepoStatus', { query: { did } })).body.active).toBe(true);

  expect((await stranger.call('com.atproto.sync.getRepoStatus', { query: { did } })).body).toMatchObject({
    active: false, status: 'deactivated',
  });
  await expect(write('written here after the move')).rejects.toThrow();
  await expect(stranger.call('com.atproto.sync.getBlob', { query: { did, cid: blob.ref.$link } })).rejects.toThrow(/RepoDeactivated/);
  // A picture the new server missed can still be fetched, by its owner.
  expect((await before.call('com.atproto.sync.getBlob', { query: { did, cid: blob.ref.$link } })).bytes).toEqual(picture);
});
