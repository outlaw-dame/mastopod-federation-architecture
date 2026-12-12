/**
 * V6.5 Phase 7: com.atproto.repo.describeRepo
 *
 * Returns basic information about a repository: DID, handle, collections
 * present, and account status.  Unauthenticated.
 *
 * Collections are those the repository actually holds, read from its Pod
 * repository shard. Read-only.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-repo#comatprotorepoDescribeRepo
 */

import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';
import type { PodRepoClient } from '../../repo/PodRepoClient.js';
import type { HandleResolutionReader } from '../../identity/HandleResolutionReader.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';

/**
 * The account's DID document as resolved from its authority (PLC directory or did:web), or null when it cannot be
 * resolved right now. describeRepo copies the `#atproto` verification method from it, so clients see the key the
 * repository is signed with.
 */
export type DidDocumentLookup = (did: string) => Promise<Record<string, unknown> | null>;

export interface RepoDescribeRepoResponse {
  /** DID of the repository */
  handle: string;
  /** DID of the account */
  did: string;
  /** DID document inline */
  didDoc: Record<string, unknown>;
  /** Collections present in this repo */
  collections: string[];
  /** false when account is deactivated/suspended */
  handleIsCorrect: boolean;
}

export class RepoDescribeRepoRoute {
  constructor(
    private readonly podRepo: PodRepoClient,
    private readonly handleResolver: HandleResolutionReader,
    private readonly identityRepo?: IdentityBindingRepository,
    private readonly didDocumentLookup?: DidDocumentLookup
  ) {}

  async handle(
    repo: string | undefined
  ): Promise<{ headers: Record<string, string>; body: RepoDescribeRepoResponse }> {
    if (!repo?.trim()) {
      throw XrpcErrors.invalidRequest('repo parameter is required');
    }

    // Resolve DID from either a DID string or a handle
    const resolved = await this.handleResolver.resolveRepoInput(repo.trim());
    if (!resolved) {
      throw XrpcErrors.repoNotFound(repo.trim());
    }

    // Optionally enrich with identity binding data when repository wiring provides it.
    const binding = this.identityRepo
      ? await this.identityRepo.getByAtprotoDid(resolved.did)
      : null;

    // A binding that still points at an outside PDS (a retired "linked"
    // account not yet detached) is not hosted here: answer exactly as for any
    // repo this server does not host.
    if (isExternalAtprotoBinding(binding)) {
      throw XrpcErrors.repoNotFound(resolved.did);
    }

    // The repository itself (RepoNotFound from the shard when there is none).
    const description = await this.podRepo.describeRepo(resolved.did);

    const resolvedHandle = resolved.handle ?? binding?.atprotoHandle ?? '';
    const handleIsCorrect = resolvedHandle
      ? (await this.handleResolver.resolveHandle(resolvedHandle)) === resolved.did
      : false;

    const collections = [...new Set(description.collections)];

    // The resolved DID document gives the signing key (#atproto Multikey) and, when the binding has none, the PDS
    // service. Resolution is best effort: without it the answer keeps the minimal document below.
    const resolvedDoc = this.didDocumentLookup
      ? await this.didDocumentLookup(resolved.did).catch(() => null)
      : null;
    const resolvedDocMatches = resolvedDoc !== null && resolvedDoc['id'] === resolved.did;
    const verificationMethod = resolvedDocMatches ? atprotoVerificationMethods(resolvedDoc, resolved.did) : [];
    const resolvedService = resolvedDocMatches ? atprotoPdsServices(resolvedDoc) : [];

    // Build a compatibility DID document with optional PDS endpoint and handle alias.
    const didDoc: Record<string, unknown> = {
      '@context': [
        'https://www.w3.org/ns/did/v1',
        ...(verificationMethod.length > 0
          ? ['https://w3id.org/security/multikey/v1', 'https://w3id.org/security/suites/secp256k1-2019/v1']
          : []),
      ],
      id: resolved.did,
      ...(resolvedHandle ? { alsoKnownAs: [`at://${resolvedHandle}`] } : {}),
      ...(verificationMethod.length > 0 ? { verificationMethod } : {}),
      ...(binding?.atprotoPdsEndpoint
        ? {
            service: [
              {
                id: '#atproto_pds',
                type: 'AtprotoPersonalDataServer',
                serviceEndpoint: binding.atprotoPdsEndpoint,
              },
            ],
          }
        : resolvedService.length > 0
          ? { service: resolvedService }
          : {}),
    };

    return {
      headers: { 'Content-Type': 'application/json' },
      body: {
        handle: resolvedHandle,
        did: resolved.did,
        didDoc,
        collections,
        // true only when handle->did round-trips to this repository DID.
        handleIsCorrect,
      },
    };
  }
}

/** The `#atproto` Multikey verification method(s) of a DID document, with their ids in absolute form. */
function atprotoVerificationMethods(doc: Record<string, unknown>, did: string): Array<Record<string, string>> {
  const methods = Array.isArray(doc['verificationMethod']) ? doc['verificationMethod'] : [];
  const out: Array<Record<string, string>> = [];
  for (const method of methods) {
    if (!method || typeof method !== 'object') continue;
    const entry = method as Record<string, unknown>;
    const id = typeof entry['id'] === 'string' ? entry['id'] : '';
    const isAtproto = id === '#atproto' || id === `${did}#atproto`;
    const key = entry['publicKeyMultibase'];
    if (!isAtproto || entry['type'] !== 'Multikey' || typeof key !== 'string' || !/^z[1-9A-HJ-NP-Za-km-z]{20,200}$/.test(key)) {
      continue;
    }
    out.push({
      id: `${did}#atproto`,
      type: 'Multikey',
      controller: typeof entry['controller'] === 'string' ? entry['controller'] : did,
      publicKeyMultibase: key,
    });
  }
  return out.slice(0, 1);
}

/** The `#atproto_pds` service entry of a DID document, if it has a well-formed one. */
function atprotoPdsServices(doc: Record<string, unknown>): Array<Record<string, string>> {
  const services = Array.isArray(doc['service']) ? doc['service'] : [];
  for (const service of services) {
    if (!service || typeof service !== 'object') continue;
    const entry = service as Record<string, unknown>;
    const id = typeof entry['id'] === 'string' ? entry['id'] : '';
    if (!id.endsWith('#atproto_pds') || entry['type'] !== 'AtprotoPersonalDataServer') continue;
    if (typeof entry['serviceEndpoint'] !== 'string' || !/^https?:\/\//.test(entry['serviceEndpoint'])) continue;
    return [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: entry['serviceEndpoint'] }];
  }
  return [];
}
