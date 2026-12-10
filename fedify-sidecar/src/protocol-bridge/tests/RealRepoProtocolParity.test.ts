/**
 * ActivityPub and ATProto parity on the real repository: a post, its deletion and a profile update made on either
 * side end up as real signed records (AP→AT through applyWrites), and records written natively over XRPC (also
 * through applyWrites) reach ActivityPub through the at.commit.v1 event the bridge consumes. Both directions share
 * the canonical-intent model; neither protocol is the "real" one.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyRepoCar } from '@atproto/repo';
import { ActivityPubToCanonicalTranslator } from '../activitypub/ActivityPubToCanonicalTranslator.js';
import { AtprotoToCanonicalTranslator } from '../atproto/AtprotoToCanonicalTranslator.js';
import { AtprotoWriteGatewayPort } from '../adapters/AtprotoWriteGatewayPort.js';
import type { CanonicalActorRef } from '../canonical/CanonicalActorRef.js';
import type { CanonicalObjectRef } from '../canonical/CanonicalObjectRef.js';
import { buildCanonicalIntentId } from '../idempotency/CanonicalIntentIdBuilder.js';
import type { ProjectionContext, TranslationContext } from '../ports/ProtocolBridgePorts.js';
import { CanonicalToActivityPubProjector } from '../projectors/CanonicalToActivityPubProjector.js';
import { CanonicalToAtprotoProjector } from '../projectors/CanonicalToAtprotoProjector.js';
import { ProtocolBridgeRuntime } from '../runtime/ProtocolBridgeRuntime.js';
import {
  buildPodRepoHarness,
  TEST_ACTOR_URI,
  TEST_CANONICAL_ID,
  TEST_DID,
  TEST_HANDLE,
  type PodRepoHarness,
} from '../../at-adapter/tests/support/podRepoHarness.js';

const POST = 'app.bsky.feed.post';
const PROFILE = 'app.bsky.actor.profile';

describe('AP and AT parity on the real repository', () => {
  let harness: PodRepoHarness;
  let didKey: string;
  let translationContext: TranslationContext;
  let projectionContext: ProjectionContext;

  beforeEach(async () => {
    harness = await buildPodRepoHarness({ createRepo: false });
    didKey = (await harness.shard.createRepo(TEST_DID)).didKey;
    translationContext = {
      now: () => new Date('2026-12-10T12:00:00.000Z'),
      fetchLinkPreviews: false,
      resolveActorRef: async (ref: CanonicalActorRef) => ({
        ...ref,
        canonicalAccountId: TEST_CANONICAL_ID,
        did: TEST_DID,
        activityPubActorUri: TEST_ACTOR_URI,
        handle: TEST_HANDLE,
        webId: TEST_CANONICAL_ID,
      }),
      // Object refs come from the alias store, which now holds real CIDs from the repository.
      resolveObjectRef: async (ref: CanonicalObjectRef) => {
        const id = ref.canonicalObjectId ?? ref.activityPubObjectId ?? null;
        const alias = id ? await harness.aliasStore.getByCanonicalRefId(id) : null;
        return {
          ...ref,
          canonicalObjectId: ref.canonicalObjectId,
          atUri: alias && !alias.deletedAt ? alias.atUri : ref.atUri ?? null,
          cid: alias?.cid ?? ref.cid ?? null,
          activityPubObjectId: ref.activityPubObjectId ?? null,
          canonicalUrl: ref.canonicalUrl ?? null,
        };
      },
      resolveBlobUrl: async (did: string, cid: string) => `https://pds.test/xrpc/com.atproto.sync.getBlob?did=${did}&cid=${cid}`,
    };
    projectionContext = { ...translationContext, buildIntentId: buildCanonicalIntentId };
  });

  afterEach(async () => {
    await harness.close();
  });

  /** AP activity -> canonical intent -> AT commands -> the shared write path (applyWrites). */
  async function fromActivityPub(activity: Record<string, unknown>) {
    const intent = await new ActivityPubToCanonicalTranslator().translate(activity, translationContext);
    expect(intent).not.toBeNull();
    const projected = await new CanonicalToAtprotoProjector().project(intent!, projectionContext);
    expect(projected.kind).toBe('success');
    if (projected.kind !== 'success') throw new Error('projection failed');
    await new AtprotoWriteGatewayPort(harness.writeGateway, harness.accountResolver).apply(projected.commands);
    return projected.commands;
  }

  /** at.commit.v1 events -> the bridge runtime -> canonical intents -> ActivityPub activities. */
  async function toActivityPub(): Promise<Array<Record<string, unknown>>> {
    const activities: Array<Record<string, unknown>> = [];
    const translator = new AtprotoToCanonicalTranslator();
    const projector = new CanonicalToActivityPubProjector();
    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ['localhost:9092'],
        clientId: 'parity-test',
        consumerGroupId: 'parity-test',
        apSourceTopic: 'ap.stream1.local-public.v1',
        atCommitTopic: 'at.commit.v1',
        apIngressTopic: 'ap.atproto-ingress.v1',
        enableApToAt: false,
        enableAtToAp: true,
      },
      translationContext,
      atToApWorker: {
        process: async (input: unknown, context: TranslationContext) => {
          const intent = await translator.translate(input as never, context);
          if (!intent) return null;
          const projected = await projector.project(intent, projectionContext);
          if (projected.kind === 'success') {
            for (const command of projected.commands) activities.push(command.activity);
          }
          return intent;
        },
      } as never,
    });
    for (const { event } of harness.events.filter((published) => published.topic === 'at.commit.v1')) {
      await runtime.handleAtCommitEvent(event);
    }
    harness.events.length = 0;
    return activities;
  }

  async function verifiedRepo() {
    const { body } = await harness.podRepo.getRepo(TEST_DID);
    const parts: Buffer[] = [];
    for await (const chunk of body) parts.push(Buffer.from(chunk as Uint8Array));
    return verifyRepoCar(new Uint8Array(Buffer.concat(parts)), TEST_DID, didKey);
  }

  async function xrpc(method: string, payload: Record<string, unknown>) {
    const response = await harness.app.inject({
      method: 'POST',
      url: `/xrpc/com.atproto.repo.${method}`,
      headers: { authorization: `Bearer ${await harness.createAccessJwt()}` },
      payload,
    });
    expect(response.statusCode).toBe(200);
    return response.json() as { uri?: string; cid?: string; commit?: { cid: string; rev: string } };
  }

  it('AP→AT: a post, its deletion and a profile update become real signed records', async () => {
    const noteId = 'https://pods.test/users/alice/notes/1';
    await fromActivityPub({
      id: 'https://pods.test/activities/create-1',
      type: 'Create',
      actor: TEST_ACTOR_URI,
      published: '2026-12-10T11:00:00.000Z',
      to: ['https://www.w3.org/ns/activitystreams#Public'],
      object: {
        id: noteId,
        type: 'Note',
        attributedTo: TEST_ACTOR_URI,
        published: '2026-12-10T11:00:00.000Z',
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        content: '<p>Hello from ActivityPub</p>',
      },
    });

    const alias = await harness.aliasStore.getByCanonicalRefId(noteId);
    expect(alias?.cid).toMatch(/^bafyrei/);
    const stored = await harness.podRepo.getRecord(TEST_DID, POST, alias!.rkey);
    expect(stored.cid).toBe(alias!.cid);
    expect(stored.value).toMatchObject({ $type: POST, text: 'Hello from ActivityPub' });
    // The internal event carries the real CID and revision.
    const commitEvent = harness.events.find((event) => event.topic === 'at.commit.v1')!.event;
    expect(commitEvent).toMatchObject({ did: TEST_DID, commitCid: harness.shard.headOf(TEST_DID)!.cid, rev: harness.shard.headOf(TEST_DID)!.rev });
    expect((await verifiedRepo()).creates.map((op) => `${op.collection}/${op.rkey}`)).toContain(`${POST}/${alias!.rkey}`);

    await fromActivityPub({
      id: 'https://pods.test/activities/delete-1',
      type: 'Delete',
      actor: TEST_ACTOR_URI,
      object: { id: noteId, type: 'Note' },
    });
    await expect(harness.podRepo.getRecord(TEST_DID, POST, alias!.rkey)).rejects.toMatchObject({ status: 404 });
    expect((await harness.aliasStore.getByCanonicalRefId(noteId))?.deletedAt).toBeTruthy();

    await fromActivityPub({
      id: 'https://pods.test/activities/update-profile-1',
      type: 'Update',
      actor: TEST_ACTOR_URI,
      object: {
        id: TEST_ACTOR_URI,
        type: 'Person',
        name: 'Alice from ActivityPub',
        summary: '<p>Bio written on the ActivityPub side</p>',
      },
    });
    const profile = await harness.podRepo.getRecord(TEST_DID, PROFILE, 'self');
    expect(profile.value).toMatchObject({ $type: PROFILE, displayName: 'Alice from ActivityPub' });
    const verified = await verifiedRepo();
    expect(verified.creates.map((op) => `${op.collection}/${op.rkey}`)).toEqual([`${PROFILE}/self`]);
  });

  it('AT→AP: native XRPC writes commit through applyWrites and reach ActivityPub', async () => {
    const created = await xrpc('createRecord', {
      repo: TEST_DID,
      collection: POST,
      record: { $type: POST, text: 'Hello from an ATProto app', createdAt: '2026-12-10T11:30:00.000Z' },
    });
    expect(created.commit).toEqual({ cid: harness.shard.headOf(TEST_DID)!.cid, rev: harness.shard.headOf(TEST_DID)!.rev });
    const rkey = created.uri!.split('/').pop()!;
    expect((await harness.podRepo.getRecord(TEST_DID, POST, rkey)).cid).toBe(created.cid);

    const createActivities = await toActivityPub();
    expect(createActivities).toEqual([
      expect.objectContaining({
        type: 'Create',
        actor: TEST_ACTOR_URI,
        object: expect.objectContaining({ type: 'Note', content: expect.stringContaining('Hello from an ATProto app') }),
      }),
    ]);

    await xrpc('putRecord', {
      repo: TEST_DID,
      collection: PROFILE,
      rkey: 'self',
      record: { $type: PROFILE, displayName: 'Alice from ATProto', description: 'Bio written in an ATProto app' },
    });
    const profileActivities = await toActivityPub();
    expect(profileActivities).toEqual([
      expect.objectContaining({
        type: 'Update',
        object: expect.objectContaining({ type: 'Person', name: 'Alice from ATProto' }),
      }),
    ]);

    await xrpc('deleteRecord', { repo: TEST_DID, collection: POST, rkey });
    await expect(harness.podRepo.getRecord(TEST_DID, POST, rkey)).rejects.toMatchObject({ status: 404 });
    const deleteActivities = await toActivityPub();
    expect(deleteActivities).toEqual([expect.objectContaining({ type: 'Delete' })]);

    // Three commits after genesis, each one verified by the repository's own CAR.
    expect(harness.shard.commitCount).toBe(3);
    const verified = await verifiedRepo();
    expect(verified.creates.map((op) => `${op.collection}/${op.rkey}`)).toEqual([`${PROFILE}/self`]);
  });

  it('a block (or block list) whose first commit failed is created, not updated, when it is applied again', async () => {
    const block = {
      block: {
        id: 'block-retried-after-a-failed-commit',
        blockerId: TEST_CANONICAL_ID,
        subjectDid: 'did:plc:subjectbobaaaaaaaaaaaaaa',
        createdAt: '2026-12-10T10:00:00.000Z',
      },
      blocker: { id: TEST_CANONICAL_ID },
      atRecord: { collection: 'app.bsky.graph.block', rkey: '3kretriedblk2' },
      emittedAt: '2026-12-10T10:00:01.000Z',
    };
    const listBlock = {
      listBlock: {
        id: 'listblock-retried-after-a-failed-commit',
        subscriberId: TEST_CANONICAL_ID,
        listUri: 'at://did:plc:listownerbobaaaaaaaaaaaaa/app.bsky.graph.list/3kmodlist2222',
        createdAt: '2026-12-10T10:00:00.000Z',
      },
      subscriber: { id: TEST_CANONICAL_ID },
      atRecord: { collection: 'app.bsky.graph.listblock', rkey: '3kretriedlst2' },
      emittedAt: '2026-12-10T10:00:01.000Z',
    };
    // The shard refuses the first commit of each (any failure: unavailable, timed out, 5xx).
    harness.shard.faults.push({ route: 'applyWrites', status: 500, error: 'InternalServerError', times: 2 });
    await expect(harness.projectionWorker.onBlockCreated(block as never)).rejects.toMatchObject({ status: 500 });
    await expect(harness.projectionWorker.onListBlockCreated(listBlock as never)).rejects.toMatchObject({ status: 500 });
    expect(harness.shard.commitCount).toBe(0);

    // Applied again (a retried putRecord, a redelivery): the records do not exist yet, so they are created.
    await harness.projectionWorker.onBlockCreated({ ...block, emittedAt: '2026-12-10T10:00:05.000Z' } as never);
    await harness.projectionWorker.onListBlockCreated({ ...listBlock, emittedAt: '2026-12-10T10:00:05.000Z' } as never);
    expect(harness.shard.commitCount).toBe(2);
    expect((await harness.podRepo.getRecord(TEST_DID, 'app.bsky.graph.block', '3kretriedblk2')).value)
      .toMatchObject({ subject: 'did:plc:subjectbobaaaaaaaaaaaaaa' });
    expect((await harness.podRepo.getRecord(TEST_DID, 'app.bsky.graph.listblock', '3kretriedlst2')).value)
      .toMatchObject({ subject: listBlock.listBlock.listUri });

    // Once the records exist, the same block again updates them in place.
    await harness.projectionWorker.onBlockCreated({ ...block, emittedAt: '2026-12-10T10:00:09.000Z' } as never);
    expect(harness.shard.commitCount).toBe(3);
    expect(harness.shard.recordCount(TEST_DID)).toBe(2);
  });

  it('a redelivered event commits once', async () => {
    const event = {
      canonicalPost: {
        id: 'https://pods.test/users/alice/notes/redelivered',
        authorId: TEST_CANONICAL_ID,
        kind: 'note' as const,
        bodyPlaintext: 'delivered twice',
        visibility: 'public' as const,
        publishedAt: '2026-12-10T10:00:00.000Z',
      },
      author: { id: TEST_CANONICAL_ID },
      emittedAt: '2026-12-10T10:00:01.000Z',
    };
    await harness.projectionWorker.onPostCreated(event as never);
    await harness.projectionWorker.onPostCreated(event as never);
    expect(harness.shard.commitCount).toBe(1);
    expect(harness.shard.recordCount(TEST_DID)).toBe(1);
  });
});
