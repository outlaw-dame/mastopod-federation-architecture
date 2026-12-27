/**
 * com.atproto.repo.applyWrites
 *
 * The Bluesky app sends a new post, and a whole thread, as one applyWrites of creates. It plans the record keys
 * and works out each post's CID itself, and a reply in the thread points at the post before it by that URI and
 * CID. So each create keeps the client's record key and record, exactly as createRecord does (the write gateway
 * passes both to the projection), and goes through the same canonical write path, so the fediverse side gets the
 * same posts.
 *
 * The lexicon says the batch is atomic, and the app relies on it: a 4xx answer means nothing was written. Here:
 *   - every write is checked before any is made (shape, collection, record key, no record key twice), so a bad
 *     batch writes nothing;
 *   - creates are made one after another; if one fails, the ones already made are deleted again, newest first,
 *     before the error goes back;
 *   - an update or a delete can't be undone that way, so it is taken only as the batch's one write (the app sends
 *     edits through putRecord and deletes through deleteRecord, one at a time).
 *
 * A reply in a thread names the post before it by the CID the app worked out. Should the record this server wrote
 * have another CID, the reply's root and parent are pointed at the CID actually written before the reply goes out,
 * so the thread holds together either way (when the two agree, nothing changes).
 *
 * Ref: https://atproto.com/lexicon/com-atproto-repo#comatprotorepoapplywrites
 */

import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';
import { isValidCollection } from '../../writes/UnprojectedRecordWriteGateway.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import type {
  AtCreateRecordInput,
  AtDeleteRecordInput,
  AtPutRecordInput,
  AtWriteGateway,
  AtWriteResult,
} from '../../writes/AtWriteTypes.js';
import type { AtSessionContext } from '../../auth/AtSessionTypes.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';
import { assertOAuthRepoWrite } from '../../oauth/OAuthScopePolicy.js';

/**
 * The record with its reply root and parent pointed at the CIDs this batch actually wrote, where they name a record
 * the batch made. Returns the same object when nothing changes.
 */
export function pointRepliesAtWrittenCids(
  record: Record<string, unknown>,
  written: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const reply = record['reply'];
  if (written.size === 0 || !reply || typeof reply !== 'object' || Array.isArray(reply)) return record;
  let changed = false;
  const next: Record<string, unknown> = { ...(reply as Record<string, unknown>) };
  for (const field of ['root', 'parent'] as const) {
    const ref = next[field];
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) continue;
    const { uri, cid } = ref as { uri?: unknown; cid?: unknown };
    const actual = typeof uri === 'string' ? written.get(uri) : undefined;
    if (actual && actual !== cid) {
      next[field] = { ...(ref as Record<string, unknown>), cid: actual };
      changed = true;
    }
  }
  return changed ? { ...record, reply: next } : record;
}

/** The reference PDS's limit. */
export const MAX_APPLY_WRITES = 200;

const CREATE = 'com.atproto.repo.applyWrites#create';
const UPDATE = 'com.atproto.repo.applyWrites#update';
const DELETE = 'com.atproto.repo.applyWrites#delete';

/** A record key as the atproto spec allows it. */
const RECORD_KEY = /^[A-Za-z0-9._:~-]{1,512}$/;

type Write =
  | { kind: 'create'; input: AtCreateRecordInput }
  | { kind: 'update'; input: AtPutRecordInput }
  | { kind: 'delete'; input: AtDeleteRecordInput };

type WriteResult =
  | { $type: 'com.atproto.repo.applyWrites#createResult'; uri: string; cid: string; validationStatus?: string }
  | { $type: 'com.atproto.repo.applyWrites#updateResult'; uri: string; cid: string; validationStatus?: string }
  | { $type: 'com.atproto.repo.applyWrites#deleteResult' };

export class RepoApplyWritesRoute {
  constructor(
    private readonly writeGateway: AtWriteGateway,
    private readonly identityRepo?: IdentityBindingRepository,
    private readonly logger?: { warn(message: string, meta?: Record<string, unknown>): void },
  ) {}

  async handle(
    body: Record<string, unknown> | undefined,
    auth: AtSessionContext,
  ): Promise<{ headers: Record<string, string>; body: unknown }> {
    const { repo, writes } = this.parse(body);
    const normalizedRepo = repo.toLowerCase();
    if (normalizedRepo !== auth.did.toLowerCase() && normalizedRepo !== auth.handle.toLowerCase()) {
      throw XrpcErrors.forbidden(`Cannot write to repo ${repo}: not the authenticated account`);
    }
    // Every write is checked before any is made.
    for (const write of writes) assertOAuthRepoWrite(auth, write.input.collection, [write.kind]);
    const binding = this.identityRepo
      ? await this.identityRepo.getByCanonicalAccountId(auth.canonicalAccountId)
      : null;
    if (isExternalAtprotoBinding(binding)) {
      throw XrpcErrors.linkedAccountUnsupported();
    }

    const results: WriteResult[] = [];
    const made: AtWriteResult[] = [];
    const writtenCids = new Map<string, string>();
    let commit: AtWriteResult['commit'];
    try {
      for (const write of writes) {
        if (write.kind === 'create') {
          const input = { ...write.input, record: pointRepliesAtWrittenCids(write.input.record, writtenCids) };
          const result = await this.writeGateway.createRecord(input, auth);
          made.push(result);
          writtenCids.set(result.uri, result.cid);
          commit = result.commit ?? commit;
          results.push({
            $type: 'com.atproto.repo.applyWrites#createResult',
            uri: result.uri,
            cid: result.cid,
            ...(result.validationStatus ? { validationStatus: result.validationStatus } : {}),
          });
        } else if (write.kind === 'update') {
          const result = await this.writeGateway.putRecord(write.input, auth);
          commit = result.commit ?? commit;
          results.push({
            $type: 'com.atproto.repo.applyWrites#updateResult',
            uri: result.uri,
            cid: result.cid,
            ...(result.validationStatus ? { validationStatus: result.validationStatus } : {}),
          });
        } else {
          const result = await this.writeGateway.deleteRecord(write.input, auth);
          commit = result.commit ?? commit;
          results.push({ $type: 'com.atproto.repo.applyWrites#deleteResult' });
        }
      }
    } catch (error) {
      await this.undo(made, repo, auth);
      throw error;
    }

    return {
      headers: { 'Content-Type': 'application/json' },
      body: { ...(commit ? { commit } : {}), results },
    };
  }

  /** Deletes the records this batch already made, newest first, so a failed batch leaves nothing behind. */
  private async undo(made: AtWriteResult[], repo: string, auth: AtSessionContext): Promise<void> {
    for (const result of [...made].reverse()) {
      const parts = /^at:\/\/[^/]+\/([^/]+)\/([^/]+)$/.exec(result.uri);
      if (!parts) continue;
      try {
        await this.writeGateway.deleteRecord({ repo, collection: parts[1]!, rkey: parts[2]! }, auth);
      } catch (error) {
        this.logger?.warn('applyWrites: could not undo a create after the batch failed', {
          uri: result.uri,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private parse(body: Record<string, unknown> | undefined): { repo: string; writes: Write[] } {
    if (!body || typeof body !== 'object') throw XrpcErrors.invalidRequest('Request body is required');
    const { repo, validate, writes, swapCommit } = body as Record<string, unknown>;
    if (!repo || typeof repo !== 'string') throw XrpcErrors.invalidRequest('repo is required');
    if (!Array.isArray(writes) || writes.length === 0) throw XrpcErrors.invalidRequest('writes must be a non-empty array');
    if (writes.length > MAX_APPLY_WRITES) {
      throw XrpcErrors.invalidRequest(`Too many writes: at most ${MAX_APPLY_WRITES}`);
    }
    if (validate !== undefined && typeof validate !== 'boolean') throw XrpcErrors.invalidRequest('validate must be a boolean');
    if (swapCommit !== undefined && typeof swapCommit !== 'string') throw XrpcErrors.invalidRequest('swapCommit must be a string');
    const trimmedRepo = repo.trim();
    const keys = new Set<string>();
    const parsed = writes.map((raw, index): Write => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw XrpcErrors.invalidRequest(`writes[${index}] must be an object`);
      const write = raw as Record<string, unknown>;
      const type = write['$type'];
      const collection = write['collection'];
      const rkey = write['rkey'];
      if (typeof collection !== 'string' || !collection) throw XrpcErrors.invalidRequest(`writes[${index}].collection is required`);
      // Any app's collection may be written (writes/UnprojectedRecordWriteGateway); a malformed one fails the batch first.
      if (!isValidCollection(collection)) throw XrpcErrors.invalidCollection(collection);
      if (rkey !== undefined && (typeof rkey !== 'string' || !RECORD_KEY.test(rkey) || rkey === '.' || rkey === '..')) {
        throw XrpcErrors.invalidRkey(String(rkey));
      }
      if (typeof rkey === 'string') {
        const key = `${collection}/${rkey}`;
        if (keys.has(key)) throw XrpcErrors.invalidRequest(`writes[${index}] names ${key} a second time`);
        keys.add(key);
      }
      const record = write['value'];
      if (type === CREATE) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw XrpcErrors.invalidRequest(`writes[${index}].value must be an object`);
        return {
          kind: 'create',
          input: {
            repo: trimmedRepo,
            collection,
            ...(typeof rkey === 'string' ? { rkey } : {}),
            ...(validate !== undefined ? { validate } : {}),
            record: record as Record<string, unknown>,
          },
        };
      }
      if (type === UPDATE) {
        if (typeof rkey !== 'string') throw XrpcErrors.invalidRequest(`writes[${index}].rkey is required for an update`);
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw XrpcErrors.invalidRequest(`writes[${index}].value must be an object`);
        return {
          kind: 'update',
          input: {
            repo: trimmedRepo,
            collection,
            rkey,
            // An update needs the record there: only the update grant was checked.
            mustExist: true,
            ...(validate !== undefined ? { validate } : {}),
            record: record as Record<string, unknown>,
          },
        };
      }
      if (type === DELETE) {
        if (typeof rkey !== 'string') throw XrpcErrors.invalidRequest(`writes[${index}].rkey is required for a delete`);
        return { kind: 'delete', input: { repo: trimmedRepo, collection, rkey } };
      }
      throw XrpcErrors.invalidRequest(`writes[${index}] has an unknown $type`);
    });
    // An update or a delete can't be undone if a later write fails, so it comes alone.
    if (parsed.length > 1 && parsed.some((write) => write.kind !== 'create')) {
      throw XrpcErrors.invalidRequest('An update or a delete must be the only write in an applyWrites here');
    }
    return { repo: trimmedRepo, writes: parsed };
  }
}
