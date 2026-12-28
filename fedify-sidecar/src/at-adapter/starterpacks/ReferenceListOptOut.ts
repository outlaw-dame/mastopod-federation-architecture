/**
 * Leaving a Bluesky starter pack, both ways (app.bsky.graph.referencelistoptout: a public record in the leaving
 * account's own repo, naming the pack's list; Bluesky then stops showing them in it).
 *
 *  - An account here leaves a pack made elsewhere: the record is written to its repo, or taken out again.
 *  - Someone on Bluesky leaves a pack made here: their record comes in from the relays, and the Pod is told, which
 *    takes them out of the pack on both networks.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import { bearerAuthorized } from '../../discovery/routes.js';
import { isSecureOrTrustedInternalUrl } from '../../utils/internalAuthority.js';
import type { AtRepoCommitWriter } from '../repo/AtRepoCommitService.js';
import { tidFromHash } from '../repo/AtRkeyService.js';
import type { PodRepoClient } from '../repo/PodRepoClient.js';
import type { StarterPackAtSync } from './StarterPackAtSync.js';

export const OPT_OUT_COLLECTION = 'app.bsky.graph.referencelistoptout' as const;
const STARTERPACK_URI = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))\/app\.bsky\.graph\.starterpack\/([A-Za-z0-9._~:-]{1,512})$/;
const LIST_URI = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))\/app\.bsky\.graph\.list\/[A-Za-z0-9._~:-]{1,512}$/;
/** 20,000 opt-outs: past any real account, and a stop for a server that never ends its list. */
const PAGES = 200;
const WRITES_PER_COMMIT = 200;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export type OptOutResult = { state: 'left' | 'back' } | { state: 'skipped'; reason: string } | { state: 'absent' };

export class ReferenceListOptOut {
  constructor(private readonly deps: {
    identityRepo: Pick<IdentityBindingRepository, 'getByWebId' | 'getByActivityPubActorUri'>;
    commitWriter: Pick<AtRepoCommitWriter, 'commit'>;
    podRepo: Pick<PodRepoClient, 'listRecords'>;
    /** A record from its author's PDS, proven. */
    fetchProvenRecord: (did: string, collection: string, rkey: string) => Promise<
      { status: 'found'; record: Record<string, unknown> } | { status: 'absent' } | { status: 'failed'; reason: string }>;
    /** Told once it is written, so packs are shown without the account at once. */
    noted?: (pack: { uri: string; listUri: string }, did: string, left: boolean) => Promise<void>;
    now?: () => Date;
  }) {}

  /** `left` false takes the account's opt-outs from that pack away again. */
  async set(webId: string, packUri: string, left: boolean): Promise<OptOutResult> {
    const pack = STARTERPACK_URI.exec(packUri);
    if (!pack) return { state: 'absent' };
    const account = (await this.deps.identityRepo.getByWebId(webId)) ?? (await this.deps.identityRepo.getByActivityPubActorUri(webId));
    const did = account?.atprotoDid;
    if (!account || !did || account.atprotoManaged === false || account.atprotoSource === 'external') return { state: 'skipped', reason: 'no ATProto identity' };
    if (account.status !== 'active') return { state: 'skipped', reason: 'account not active' };

    const read = await this.deps.fetchProvenRecord(pack[1]!, 'app.bsky.graph.starterpack', pack[2]!);
    if (read.status === 'failed') throw new Error(`the starter pack could not be read: ${read.reason}`);
    const listUri = read.status === 'found' ? read.record['list'] : null;
    if (typeof listUri !== 'string' || LIST_URI.exec(listUri)?.[1] !== pack[1]) return { state: 'absent' };

    const mine = await this.recordsFor(did, listUri);
    if (left && mine.length === 0) await this.commit(account, did, listUri, [{ opType: 'create', rkey: tidFromHash(sha256(`optout:${did}:${listUri}`)) }]);
    if (!left) {
      for (let start = 0; start < mine.length; start += WRITES_PER_COMMIT) {
        await this.commit(account, did, listUri, mine.slice(start, start + WRITES_PER_COMMIT).map((rkey) => ({ opType: 'delete' as const, rkey })));
      }
    }
    await this.deps.noted?.({ uri: packUri, listUri }, did, left);
    return { state: left ? 'left' : 'back' };
  }

  /** Every opt-out from the list, the ones made in Bluesky's own app included. */
  private async recordsFor(did: string, listUri: string): Promise<string[]> {
    const rkeys: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGES; page += 1) {
      const answer = await this.deps.podRepo.listRecords({ did, collection: OPT_OUT_COLLECTION, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const record of answer.records) {
        if (record.value['subject'] === listUri) rkeys.push(record.uri.split('/').pop()!);
      }
      if (!answer.cursor || answer.records.length === 0) return rkeys;
      cursor = answer.cursor;
    }
    throw new Error('the opt-outs could not all be read');
  }

  private async commit(account: IdentityBinding, did: string, listUri: string, writes: Array<{ opType: 'create' | 'delete'; rkey: string }>): Promise<void> {
    const at = (this.deps.now ?? (() => new Date()))().toISOString();
    const idempotencyKey = sha256(JSON.stringify(['optout', did, listUri, writes, at]));
    await this.deps.commitWriter.commit(writes.map(({ opType, rkey }, index) => ({
      did,
      canonicalAccountId: account.canonicalAccountId,
      opId: `${idempotencyKey}:${index}`,
      opType,
      collection: OPT_OUT_COLLECTION,
      rkey,
      canonicalRefId: sha256(`optout:${did}:${rkey}`),
      record: opType === 'create' ? { $type: OPT_OUT_COLLECTION, subject: listUri, createdAt: at } : null,
      emittedAt: at,
    })), { idempotencyKey });
  }
}

/**
 * Watches verified commits for people leaving a list one of our packs was written to, and tells the Pod. A few tries;
 * Bluesky itself hides them whatever happens here.
 */
export class PackOptOutObserver {
  constructor(private readonly deps: {
    getSync: () => Pick<StarterPackAtSync, 'packOfList'> | null;
    tellPod: (notice: { curatorWebId: string; packUri: string; memberDid: string }) => Promise<void>;
    retryDelayMs?: number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  async observe(commit: { did: string; operation: string; collection: string; record?: unknown }): Promise<void> {
    if (commit.collection !== OPT_OUT_COLLECTION || commit.operation === 'delete') return;
    const listUri = (commit.record as { subject?: unknown } | null | undefined)?.subject;
    if (typeof listUri !== 'string' || !LIST_URI.test(listUri)) return;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const pack = await this.deps.getSync()?.packOfList(listUri);
        if (pack) await this.deps.tellPod({ ...pack, memberDid: commit.did });
        return;
      } catch (error) {
        this.deps.logger?.warn('Someone left a starter pack on Bluesky and the Pod could not be told', {
          attempt, error: error instanceof Error ? error.message : String(error),
        });
        if (attempt >= 4) return;
        await new Promise((resolve) => setTimeout(resolve, (this.deps.retryDelayMs ?? 5_000) * 4 ** attempt).unref?.());
      }
    }
  }
}

/** POST {ACTIVITYPODS_URL}/api/internal/starter-packs/left, with the internal token. */
export function packLeftNotifier(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch) {
  const base = new URL(baseUrl);
  if (!isSecureOrTrustedInternalUrl(base)) throw new Error('ActivityPods must be https or a trusted internal host');
  return async (notice: { curatorWebId: string; packUri: string; memberDid: string }): Promise<void> => {
    const response = await fetchImpl(new URL('/api/internal/starter-packs/left', base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(notice),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`ActivityPods answered ${response.status}`);
  };
}

/**
 * PUT /internal/starter-packs/atproto/membership (sidecar token) { webId, packUri, left }: an account here leaves a
 * Bluesky starter pack, or comes back.
 *   200 {state: "left" | "back" | "absent"} | {state: "skipped", reason}, 400, 401, 503 (try again)
 */
export function registerReferenceListOptOutRoute(app: FastifyInstance, deps: {
  sidecarToken: string;
  getOptOut: () => Pick<ReferenceListOptOut, 'set'> | null;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}): void {
  app.put('/internal/starter-packs/atproto/membership', { bodyLimit: 8 * 1024 }, async (req, reply) => {
    if (!bearerAuthorized(req, deps.sidecarToken)) return reply.code(401).send({ error: 'unauthorized' });
    reply.header('cache-control', 'no-store');
    const { webId, packUri, left } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof webId !== 'string' || !URL.canParse(webId) || typeof packUri !== 'string' || !STARTERPACK_URI.test(packUri) || typeof left !== 'boolean') {
      return reply.code(400).send({ error: 'invalid_request', message: 'send webId, packUri (an at:// starter pack) and left (true or false)' });
    }
    const optOut = deps.getOptOut();
    if (!optOut) return reply.code(503).send({ error: 'unavailable', retryable: true });
    try {
      return await optOut.set(webId, packUri, left);
    } catch (error) {
      deps.logger?.warn('Leaving a Bluesky starter pack failed', { packUri, error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: 'unavailable', retryable: true });
    }
  });
}
