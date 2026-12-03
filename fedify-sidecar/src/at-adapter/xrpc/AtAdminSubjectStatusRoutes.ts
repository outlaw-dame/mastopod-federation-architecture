import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';

/**
 * com.atproto.admin.updateSubjectStatus / getSubjectStatus for this PDS.
 *
 * The moderation bridge already calls updateSubjectStatus on a configured
 * admin endpoint for account suspensions; these routes let it point at this
 * PDS. Supported subjects:
 *   - com.atproto.admin.defs#repoRef      account takedown or deactivation
 *   - com.atproto.admin.defs#repoBlobRef  blob takedown: stops getBlob, refuses
 *     re-upload and moves the bytes out of the public bucket (CDN included)
 *
 * Account takedowns are stored as status "suspended": the identity binding has
 * no separate taken-down state, and both stop serving the repo and its blobs.
 * Disabled unless an admin bearer token is configured.
 */
export interface AtAdminSubjectStatusOptions {
  adminToken: string;
  blobLifecycle?: AtBlobLifecycle | null;
  identityRepo?: Pick<IdentityBindingRepository, 'getByAtprotoDid' | 'update'> | null;
}

type StatusAttr = { applied: boolean; ref?: string };

const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2048}$/;
const CID_PATTERN = /^b[a-z2-7]{20,200}$/;

export function registerAtAdminSubjectStatusRoutes(app: FastifyInstance, options: AtAdminSubjectStatusOptions): void {
  if (!options.adminToken) return;
  const expected = Buffer.from(`Bearer ${options.adminToken}`);
  const authorized = (req: FastifyRequest): boolean => {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const provided = Buffer.from(header);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  };
  const refuse = (reply: FastifyReply) =>
    reply.status(401).send({ error: 'AuthenticationRequired', message: 'Admin authentication required' });
  const invalid = (reply: FastifyReply, message: string) =>
    reply.status(400).send({ error: 'InvalidRequest', message });

  app.post('/xrpc/com.atproto.admin.updateSubjectStatus', async (req, reply) => {
    if (!authorized(req)) return refuse(reply);
    const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const subject = parseSubject(body['subject']);
    if (!subject) return invalid(reply, 'subject must be a repoRef or repoBlobRef');
    const takedown = parseAttr(body['takedown']);
    const deactivated = parseAttr(body['deactivated']);

    if (subject.kind === 'blob') {
      if (!options.blobLifecycle) return reply.status(501).send({ error: 'MethodNotImplemented', message: 'Blob lifecycle not configured' });
      if (takedown) {
        await options.blobLifecycle.setTakedown(subject.did, subject.cid, takedown.applied ? (takedown.ref || 'takedown') : null);
      }
      return reply.send({ subject: body['subject'], ...(takedown ? { takedown } : {}) });
    }

    if (!options.identityRepo) return reply.status(501).send({ error: 'MethodNotImplemented', message: 'Account store not configured' });
    const binding = await options.identityRepo.getByAtprotoDid(subject.did);
    if (!binding) return reply.status(400).send({ error: 'RepoNotFound', message: 'Unknown account' });
    const next = nextAccountStatus(binding, takedown, deactivated);
    if (next.status !== binding.status || next.statusBeforeTakedown !== binding.statusBeforeTakedown) {
      const { statusBeforeTakedown: _previous, ...rest } = binding;
      await options.identityRepo.update({
        ...rest,
        status: next.status,
        ...(next.statusBeforeTakedown ? { statusBeforeTakedown: next.statusBeforeTakedown } : {}),
        updatedAt: new Date().toISOString(),
      });
    }
    // The account's blobs follow its takedown: no links are made to them and
    // their public copies leave the bucket and CDN until it is lifted.
    if (takedown && options.blobLifecycle) await options.blobLifecycle.setAccountTakedown(subject.did, takedown.applied);
    return reply.send({ subject: body['subject'], ...(takedown ? { takedown } : {}), ...(deactivated ? { deactivated } : {}) });
  });

  app.get('/xrpc/com.atproto.admin.getSubjectStatus', async (req, reply) => {
    if (!authorized(req)) return refuse(reply);
    const query = req.query as Record<string, unknown>;
    const did = typeof query['did'] === 'string' ? query['did'] : '';
    const blob = typeof query['blob'] === 'string' ? query['blob'] : '';
    if (!DID_PATTERN.test(did)) return invalid(reply, 'did is required');
    if (blob) {
      if (!CID_PATTERN.test(blob)) return invalid(reply, 'blob must be a CID');
      if (!options.blobLifecycle) return reply.status(501).send({ error: 'MethodNotImplemented', message: 'Blob lifecycle not configured' });
      const access = await options.blobLifecycle.access(did, blob);
      return reply.send({
        subject: { $type: 'com.atproto.admin.defs#repoBlobRef', did, cid: blob },
        takedown: { applied: access === 'takendown' },
      });
    }
    const binding = await options.identityRepo?.getByAtprotoDid(did);
    if (!binding) return reply.status(400).send({ error: 'RepoNotFound', message: 'Unknown account' });
    return reply.send({
      subject: { $type: 'com.atproto.admin.defs#repoRef', did },
      takedown: { applied: binding.status === 'suspended' },
      deactivated: {
        applied: binding.status === 'deactivated'
          || (binding.status === 'suspended' && binding.statusBeforeTakedown === 'deactivated'),
      },
    });
  });
}

type AccountStatus = 'active' | 'suspended' | 'deactivated';

/**
 * A takedown sits on top of the account's own status: applying one keeps the
 * status it had (active, or deactivated by its owner) and lifting it restores
 * that status. A deactivation change while taken down changes the status to
 * restore, not the takedown. Deactivation sent with a takedown (as the
 * moderation bridge does for a suspension) is part of that takedown.
 */
export function nextAccountStatus(
  binding: { status: AccountStatus; statusBeforeTakedown?: 'active' | 'deactivated' },
  takedown: StatusAttr | null,
  deactivated: StatusAttr | null,
): { status: AccountStatus; statusBeforeTakedown?: 'active' | 'deactivated' } {
  const suspended = binding.status === 'suspended';
  const own: 'active' | 'deactivated' = suspended ? (binding.statusBeforeTakedown ?? 'active') : binding.status === 'deactivated' ? 'deactivated' : 'active';
  if (takedown?.applied) return { status: 'suspended', statusBeforeTakedown: own };
  if (takedown) {
    if (deactivated) return { status: deactivated.applied ? 'deactivated' : 'active' };
    return { status: own };
  }
  if (deactivated) {
    const changed = deactivated.applied ? 'deactivated' : 'active';
    return suspended ? { status: 'suspended', statusBeforeTakedown: changed } : { status: changed };
  }
  return binding.statusBeforeTakedown
    ? { status: binding.status, statusBeforeTakedown: binding.statusBeforeTakedown }
    : { status: binding.status };
}

function parseSubject(value: unknown): { kind: 'repo'; did: string } | { kind: 'blob'; did: string; cid: string } | null {
  if (!value || typeof value !== 'object') return null;
  const subject = value as Record<string, unknown>;
  const did = typeof subject['did'] === 'string' ? subject['did'] : '';
  if (!DID_PATTERN.test(did)) return null;
  if (subject['$type'] === 'com.atproto.admin.defs#repoRef') return { kind: 'repo', did };
  if (subject['$type'] === 'com.atproto.admin.defs#repoBlobRef') {
    const cid = typeof subject['cid'] === 'string' ? subject['cid'] : '';
    return CID_PATTERN.test(cid) ? { kind: 'blob', did, cid } : null;
  }
  return null;
}

function parseAttr(value: unknown): StatusAttr | null {
  if (!value || typeof value !== 'object') return null;
  const attr = value as Record<string, unknown>;
  if (typeof attr['applied'] !== 'boolean') return null;
  return typeof attr['ref'] === 'string' ? { applied: attr['applied'], ref: attr['ref'].slice(0, 256) } : { applied: attr['applied'] };
}
