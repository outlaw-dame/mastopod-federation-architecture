import type { IdentityBinding } from "../../core-domain/identity/IdentityBinding.js";
import type { IdentityBindingRepository } from "../../core-domain/identity/IdentityBindingRepository.js";
import type { AtAliasRecord, AtAliasStore } from "../../at-adapter/repo/AtAliasStore.js";
import { buildCanonicalIntentId } from "../idempotency/CanonicalIntentIdBuilder.js";
import { isExternalAtprotoBinding } from "../../at-adapter/identity/ExternalAccountMode.js";
import type {
  ActivityObjectResolutionOptions,
  ProjectionContext,
  TranslationContext,
} from "../ports/ProtocolBridgePorts.js";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { OwnActionStore } from "./OwnActionStore.js";
import { httpId, type PostLinkStore } from "./PostLinkStore.js";

export interface ProtocolBridgeContexts {
  translationContext: TranslationContext;
  projectionContext: ProjectionContext;
}

export interface ProtocolBridgeContextOptions {
  activityResolver?: {
    resolveActivityObject(
      activityId: string,
      options?: ActivityObjectResolutionOptions,
    ): Promise<Record<string, unknown> | null>;
  };
  localPdsOrigin?: string;
  /**
   * Public CDN address of a blob this PDS holds, or null. Used for media of
   * accounts hosted here so ActivityPub readers fetch the same bytes from the
   * media bucket rather than from getBlob. Must return null for blobs that
   * are not referenced or are taken down.
   */
  localBlobPublicUrl?: (did: string, cid: string) => Promise<string | null>;
  /** Keeps our own copy of card images this server builds (CardImagePins). */
  cardImages?: {
    keep(imageUrl: string, holder: string, accounts?: readonly string[]): Promise<string | null>;
    release(holder: string): Promise<void>;
  };
  /**
   * Projection only: points an interaction at the bridge's copy of a post on
   * the network it wasn't written on (BridgedTargetResolver).
   */
  bridgedTargets?: (ref: CanonicalObjectRef) => Promise<CanonicalObjectRef>;
  /** The ActivityPub ids of posts our accounts wrote in ATProto apps (OwnPostPublisher). */
  postLinks?: PostLinkStore;
  /** The keys of our accounts' own likes, reposts and follows (OwnActionPublisher). */
  ownActions?: Pick<OwnActionStore, "recordKey">;
}

export function createProtocolBridgeContexts(
  identityRepo: IdentityBindingRepository,
  aliasStore: AtAliasStore,
  options: ProtocolBridgeContextOptions = {},
): ProtocolBridgeContexts {
  const translationContext: TranslationContext = {
    now: () => new Date(),
    resolveActorRef: async (ref: CanonicalActorRef) => {
      const binding = await resolveBinding(identityRepo, ref);
      return mergeActorRef(ref, binding);
    },
    resolveObjectRef: async (ref: CanonicalObjectRef) => {
      const links = options.postLinks;
      const givenApId = httpId(ref.activityPubObjectId) ?? httpId(ref.canonicalObjectId);
      const link = links
        ? (givenApId ? await links.byActivityPubId(givenApId) : null) ?? (ref.atUri ? await links.byAtUri(ref.atUri) : null)
        : null;
      const alias = link ? await aliasStore.getByCanonicalRefId(link.canonicalRefId) : await resolveAlias(aliasStore, ref);
      if (link) {
        return {
          canonicalObjectId: link.canonicalRefId,
          atUri: link.atUri,
          cid: ref.cid ?? alias?.cid ?? null,
          activityPubObjectId: link.activityPubObjectId,
          canonicalUrl: ref.canonicalUrl ?? alias?.canonicalUrl ?? null,
        };
      }
      return {
        canonicalObjectId: alias?.canonicalRefId ?? ref.canonicalObjectId,
        atUri: ref.atUri ?? alias?.atUri ?? null,
        cid: ref.cid ?? alias?.cid ?? null,
        activityPubObjectId: ref.activityPubObjectId ?? alias?.activityPubObjectId
          // A post written to the Pod is filed under its ActivityPub id.
          ?? (links ? httpId(alias?.canonicalRefId) : null),
        canonicalUrl: ref.canonicalUrl ?? alias?.canonicalUrl ?? null,
      };
    },
    resolveBlobUrl: async (did, cid) => resolveBlobUrl(identityRepo, did, cid, options.localPdsOrigin, options.localBlobPublicUrl),
    ...(options.cardImages
      ? {
          keepCardImage: (imageUrl: string, holder: string, accounts?: readonly string[]) =>
            options.cardImages!.keep(imageUrl, holder, accounts),
          releaseCardImages: (holder: string) => options.cardImages!.release(holder),
        }
      : {}),
    resolveActivityObject: options.activityResolver
      ? async (activityId, resolutionOptions) =>
          options.activityResolver!.resolveActivityObject(activityId, resolutionOptions)
      : undefined,
  };

  return {
    translationContext,
    projectionContext: {
      ...translationContext,
      ...(options.bridgedTargets
        ? {
            resolveObjectRef: async (ref: CanonicalObjectRef) =>
              options.bridgedTargets!(await translationContext.resolveObjectRef(ref)),
            resolveBridgedObjectRef: options.bridgedTargets,
          }
        : {}),
      ...(options.ownActions
        ? { ownRecordKey: (did: string, collection: string, subject: string) => options.ownActions!.recordKey(did, collection, subject) }
        : {}),
      buildIntentId: buildCanonicalIntentId,
    },
  };
}

async function resolveBinding(
  identityRepo: IdentityBindingRepository,
  ref: CanonicalActorRef,
): Promise<IdentityBinding | null> {
  if (ref.canonicalAccountId) {
    const binding = await identityRepo.getByCanonicalAccountId(ref.canonicalAccountId);
    if (binding) {
      return binding;
    }
  }
  if (ref.did) {
    const binding = await identityRepo.getByAtprotoDid(ref.did);
    if (binding) {
      return binding;
    }
  }
  if (ref.activityPubActorUri) {
    const binding = await identityRepo.getByActivityPubActorUri(ref.activityPubActorUri);
    if (binding) {
      return binding;
    }
  }
  if (ref.webId) {
    const binding = await identityRepo.getByWebId(ref.webId);
    if (binding) {
      return binding;
    }
  }
  if (ref.handle) {
    const binding = await identityRepo.getByAtprotoHandle(ref.handle);
    if (binding) {
      return binding;
    }
  }
  return null;
}

function mergeActorRef(ref: CanonicalActorRef, binding: IdentityBinding | null): CanonicalActorRef {
  return {
    canonicalAccountId: ref.canonicalAccountId ?? binding?.canonicalAccountId ?? null,
    did: ref.did ?? binding?.atprotoDid ?? null,
    webId: ref.webId ?? binding?.webId ?? null,
    activityPubActorUri: ref.activityPubActorUri ?? binding?.activityPubActorUri ?? null,
    handle: ref.handle ?? binding?.atprotoHandle ?? null,
  };
}

async function resolveAlias(
  aliasStore: AtAliasStore,
  ref: CanonicalObjectRef,
): Promise<AtAliasRecord | null> {
  if (ref.canonicalObjectId) {
    const alias = await aliasStore.getByCanonicalRefId(ref.canonicalObjectId);
    if (alias && !alias.deletedAt) {
      return alias;
    }
  }

  if (!ref.atUri) {
    return null;
  }

  const parsed = parseAtUri(ref.atUri);
  if (!parsed) {
    return null;
  }

  return aliasStore.getByRecord(parsed.did, parsed.collection, parsed.rkey);
}

function parseAtUri(atUri: string): { did: string; collection: string; rkey: string } | null {
  const match = atUri.match(/^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/);
  if (!match) {
    return null;
  }
  return {
    did: match[1]!,
    collection: match[2]!,
    rkey: match[3]!,
  };
}

async function resolveBlobUrl(
  identityRepo: IdentityBindingRepository,
  did: string,
  cid: string,
  localPdsOrigin?: string,
  localBlobPublicUrl?: (did: string, cid: string) => Promise<string | null>,
): Promise<string | null> {
  if (!did?.trim() || !cid?.trim()) {
    return null;
  }

  const binding = await identityRepo.getByAtprotoDid(did.trim());
  if (binding && !isExternalAtprotoBinding(binding) && localBlobPublicUrl) {
    const cdnUrl = await localBlobPublicUrl(did.trim(), cid.trim()).catch(() => null);
    if (cdnUrl && normalizePublicOrigin(cdnUrl)) {
      return cdnUrl;
    }
  }
  const baseOrigin = binding && isExternalAtprotoBinding(binding)
    ? normalizePublicOrigin(binding.atprotoPdsEndpoint)
    // The address the account's DID document names, which others can reach; ours by configuration may be a local one.
    : normalizePublicOrigin(binding?.atprotoPdsEndpoint) ?? normalizePublicOrigin(localPdsOrigin);
  if (!baseOrigin) {
    return null;
  }

  const url = new URL("/xrpc/com.atproto.sync.getBlob", baseOrigin);
  url.searchParams.set("did", did.trim());
  url.searchParams.set("cid", cid.trim());
  return url.toString();
}

function normalizePublicOrigin(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  const isLocalHttp = parsed.protocol === "http:" && new Set(["localhost", "127.0.0.1", "::1"]).has(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLocalHttp) {
    return null;
  }

  return parsed.toString();
}
