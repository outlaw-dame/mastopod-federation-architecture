/**
 * ATProto blocks between our accounts and anyone else, both ways.
 *
 * An app.bsky.graph.block record is public and lives in the blocker's repo
 * (atproto.com/blog/block-implementation). This service learns of them from
 *
 *   - our own write path (a block written to a local repo, by an ATProto app or
 *     by ActivityPods Settings), and
 *   - verified commits from the network firehose (someone blocks one of our
 *     accounts, or one of our accounts hosted on another PDS blocks someone),
 *
 * keeps the pairs that involve one of our accounts, tells ActivityPods about
 * every change (so the owner's Settings list follows their repo and cached
 * answers are dropped), and answers "does A block B, or B block A" for write-
 * time refusal here and inbound enforcement at the Pod.
 *
 * Enforcement is mutual, as on Bluesky: it applies whichever side blocked.
 * New follows are refused; existing follow records are never touched.
 *
 * Recording is always on. AT_BLOCK_ENFORCEMENT=false only stops the sidecar
 * refusing writes (the Pod has its own switch, POD_BLOCK_ENFORCEMENT).
 */

import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { AtAliasRecord } from '../repo/AtAliasStore.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import type { AtBlockRelationStore } from './AtBlockRelationStore.js';

export const AT_BLOCK_COLLECTION = 'app.bsky.graph.block';
export const AT_BLOCK_ENFORCEMENT_ENV = 'AT_BLOCK_ENFORCEMENT';

export function isAtBlockEnforcementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AT_BLOCK_ENFORCEMENT_ENV] !== 'false';
}

export interface AtBlockRecordObservation {
  repoDid: string;
  operation: 'create' | 'update' | 'delete';
  collection: string;
  rkey: string;
  record?: Record<string, unknown> | null;
  /** local-repo: written through this PDS. network: a verified firehose commit. */
  source: 'local-repo' | 'network';
}

export interface AtBlockRecordObserver {
  /** Never throws: failures are logged, the write or ingest goes on. */
  observe(observation: AtBlockRecordObservation): Promise<void>;
}

export interface AtBlockChangeEvent {
  event: 'block.created' | 'block.deleted';
  blockerDid: string;
  subjectDid: string;
  rkey: string;
  uri: string;
  /** Set when the blocker is one of our accounts. */
  blockerCanonicalAccountId: string | null;
  /** Set when the blocked account is one of ours. */
  subjectCanonicalAccountId: string | null;
  source: AtBlockRecordObservation['source'];
  occurredAt: string;
}

export interface AtBlockChangeNotifier {
  notify(event: AtBlockChangeEvent): Promise<void>;
}

export interface AtBlockRelationship {
  /** The first account blocks the second. */
  blocking: boolean;
  /** The second account blocks the first. */
  blockedBy: boolean;
}

export interface AtBlockLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface AtBlockRelationServiceDeps {
  store: AtBlockRelationStore;
  identityRepo: { getByAtprotoDid(did: string): Promise<IdentityBinding | null> };
  notifier?: AtBlockChangeNotifier;
  logger?: AtBlockLogger;
  now?: () => Date;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Our own repo, written through this PDS (not an account hosted on another PDS). */
export function isLocallyHostedBinding(binding: IdentityBinding | null | undefined): boolean {
  return Boolean(binding && binding.atprotoSource !== 'external' && binding.atprotoManaged !== false);
}

export class AtBlockRelationService implements AtBlockRecordObserver {
  private readonly now: () => Date;

  public constructor(private readonly deps: AtBlockRelationServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async observe(observation: AtBlockRecordObservation): Promise<void> {
    if (observation.collection !== AT_BLOCK_COLLECTION) return;
    try {
      await this.apply(observation);
    } catch (error) {
      this.deps.logger?.warn('[at-blocks] could not record a block record', {
        repoDid: observation.repoDid,
        rkey: observation.rkey,
        operation: observation.operation,
        source: observation.source,
        error: errorMessage(error),
      });
    }
  }

  async relationship(firstDid: string, secondDid: string): Promise<AtBlockRelationship> {
    if (!isValidDid(firstDid) || !isValidDid(secondDid) || firstDid === secondDid) {
      return { blocking: false, blockedBy: false };
    }
    const [blocking, blockedBy] = await Promise.all([
      this.deps.store.isBlocking(firstDid, secondDid),
      this.deps.store.isBlocking(secondDid, firstDid),
    ]);
    return { blocking, blockedBy };
  }

  /**
   * Record the block records our write path already holds (alias store), so a
   * relation store that starts empty (new deployment, lost keys) agrees with
   * the repos again. Idempotent; meant to run once in the background at start.
   */
  async backfillFromAliases(aliases: Iterable<AtAliasRecord>): Promise<{ recorded: number }> {
    let recorded = 0;
    for (const alias of aliases) {
      if (alias.collection !== AT_BLOCK_COLLECTION || alias.deletedAt) continue;
      if (!alias.subjectDid || !isValidDid(alias.subjectDid) || !isValidDid(alias.did)) continue;
      if (await this.deps.store.put(alias.did, alias.rkey, alias.subjectDid)) recorded += 1;
    }
    return { recorded };
  }

  private async apply(observation: AtBlockRecordObservation): Promise<void> {
    const { repoDid, rkey, source } = observation;
    if (!isValidDid(repoDid) || typeof rkey !== 'string' || rkey.length === 0) return;

    const blocker = await this.deps.identityRepo.getByAtprotoDid(repoDid);
    // Our own repos are written through this PDS, which records them as they are written. A network copy of
    // the same commit (a relay that carries this PDS) can arrive late, after a delete, and must not undo it.
    if (source === 'network' && isLocallyHostedBinding(blocker)) return;

    if (observation.operation === 'delete') {
      const subjectDid = await this.deps.store.remove(repoDid, rkey);
      if (subjectDid) await this.notify('block.deleted', repoDid, subjectDid, rkey, blocker, source);
      return;
    }

    const subjectDid = typeof observation.record?.['subject'] === 'string'
      ? (observation.record['subject'] as string).trim()
      : '';
    if (!isValidDid(subjectDid) || subjectDid === repoDid) {
      // An update that now names no valid subject ends what the record blocked before.
      if (observation.operation === 'update') {
        const previous = await this.deps.store.remove(repoDid, rkey);
        if (previous) await this.notify('block.deleted', repoDid, previous, rkey, blocker, source);
      }
      return;
    }

    const subject = blocker ? null : await this.deps.identityRepo.getByAtprotoDid(subjectDid);
    if (!blocker && !subject) {
      // Neither side is one of our accounts: nothing to keep (an update may end a block that involved one).
      if (observation.operation === 'update') {
        const previous = await this.deps.store.remove(repoDid, rkey);
        if (previous) await this.notify('block.deleted', repoDid, previous, rkey, blocker, source);
      }
      return;
    }

    if (observation.operation === 'update') {
      const previous = await this.deps.store.remove(repoDid, rkey);
      await this.deps.store.put(repoDid, rkey, subjectDid);
      if (previous === subjectDid) return;
      if (previous) await this.notify('block.deleted', repoDid, previous, rkey, blocker, source);
      await this.notify('block.created', repoDid, subjectDid, rkey, blocker, source, subject);
      return;
    }

    if (await this.deps.store.put(repoDid, rkey, subjectDid)) {
      await this.notify('block.created', repoDid, subjectDid, rkey, blocker, source, subject);
    }
  }

  private async notify(
    event: AtBlockChangeEvent['event'],
    blockerDid: string,
    subjectDid: string,
    rkey: string,
    blocker: IdentityBinding | null,
    source: AtBlockRecordObservation['source'],
    knownSubject?: IdentityBinding | null,
  ): Promise<void> {
    if (!this.deps.notifier) return;
    try {
      const subject = knownSubject !== undefined && knownSubject !== null
        ? knownSubject
        : await this.deps.identityRepo.getByAtprotoDid(subjectDid);
      await this.deps.notifier.notify({
        event,
        blockerDid,
        subjectDid,
        rkey,
        uri: `at://${blockerDid}/${AT_BLOCK_COLLECTION}/${rkey}`,
        blockerCanonicalAccountId: blocker?.canonicalAccountId ?? null,
        subjectCanonicalAccountId: subject?.canonicalAccountId ?? null,
        source,
        occurredAt: this.now().toISOString(),
      });
    } catch (error) {
      // The Pod reconciles Settings from the repo and its cached answers expire; a lost notice is not lost data.
      this.deps.logger?.warn('[at-blocks] could not tell ActivityPods about a block change', {
        event,
        blockerDid,
        subjectDid,
        error: errorMessage(error),
      });
    }
  }
}
